import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ISettingsService } from '../../../shared/service-interfaces.js';
import {
  decodeStoredCustomProviderConfigs,
  normalizeProviderIdentifier,
  resolveProviderId,
  type StoredCustomProviderConfig,
} from '../../../config/settings/custom-provider-normalization.js';
import { isKnownCustomProviderType } from '../../../config/settings/settings-schema.js';
import { getProviderCredentialSettingKey } from '../../provider-credentials.js';
import { upsertProvider } from '../index.js';
import { createOpenAICompatibleProviderDefinition } from '../openai-compatible-lazy.js';
import { isProviderBuiltIn, PROVIDER_NAME_REGEX } from '../provider-service.js';

const PROVIDER_BUNDLE_PREFIX = 'term2-providers-v1:';
const BUNDLE_VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;
const MAX_DECOMPRESSED_BYTES = 1024 * 1024;
const MAX_BUNDLE_CHARS = 256 * 1024;

const EXPORTABLE_BUILTIN_PROVIDERS = ['openai', 'openrouter'] as const;
type ExportableBuiltinProvider = (typeof EXPORTABLE_BUILTIN_PROVIDERS)[number];

export interface ProviderBundlePayload {
  readonly version: 1;
  readonly builtinKeys: Partial<Record<ExportableBuiltinProvider, string>>;
  readonly customProviders: readonly StoredCustomProviderConfig[];
}

export type ProviderExportResult =
  | { readonly ok: true; readonly bundle: string; readonly providerIds: readonly string[] }
  | { readonly ok: false; readonly error: string };

export type ProviderImportResult =
  | {
      readonly ok: true;
      readonly imported: readonly string[];
      readonly overwritten: readonly string[];
      readonly skipped: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Strip whitespace/line wraps introduced when copy-pasting from a terminal or chat. */
function normalizeProviderBundleInput(raw: string): string {
  return raw.replace(/\s+/g, '');
}

function isStoredInSettings(settingsService: ISettingsService, settingKey: string): boolean {
  const source = settingsService.getSource?.(settingKey);
  if (source === 'env' || String(source) === 'environment') return false;
  const value = settingsService.getDynamic(settingKey);
  return typeof value === 'string' && value.trim().length > 0;
}

async function encryptProviderPayload(payload: ProviderBundlePayload, password: string): Promise<string> {
  if (!password) throw new Error('Password is required.');
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKey(password, salt);
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(PROVIDER_BUNDLE_PREFIX, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const packed = Buffer.concat([Buffer.from([BUNDLE_VERSION]), salt, iv, authTag, ciphertext]);
  return `${PROVIDER_BUNDLE_PREFIX}${packed.toString('base64url')}`;
}

async function decryptProviderPayload(rawBundle: string, password: string): Promise<ProviderBundlePayload> {
  if (!password) throw new Error('Password is required.');
  const normalized = normalizeProviderBundleInput(rawBundle);
  if (!normalized.startsWith(PROVIDER_BUNDLE_PREFIX) || normalized.length > MAX_BUNDLE_CHARS) {
    throw new Error('Invalid provider bundle format.');
  }
  const encoded = normalized.slice(PROVIDER_BUNDLE_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('Invalid provider bundle format.');
  }
  const packed = Buffer.from(encoded, 'base64url');
  const minLength = 1 + SALT_BYTES + IV_BYTES + AUTH_TAG_BYTES + 1;
  if (packed.length < minLength) {
    throw new Error('Invalid provider bundle format.');
  }
  const version = packed[0];
  if (version !== BUNDLE_VERSION) {
    throw new Error(`Unsupported provider bundle version (${version}).`);
  }

  let offset = 1;
  const salt = packed.subarray(offset, offset + SALT_BYTES);
  offset += SALT_BYTES;
  const iv = packed.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const authTag = packed.subarray(offset, offset + AUTH_TAG_BYTES);
  offset += AUTH_TAG_BYTES;
  const ciphertext = packed.subarray(offset);

  const key = await deriveKey(password, salt);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(PROVIDER_BUNDLE_PREFIX, 'utf8'));
    decipher.setAuthTag(authTag);
    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    plaintext = inflateRawSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch {
    throw new Error('Incorrect password or corrupted provider bundle.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new Error('Corrupted provider bundle payload.');
  }
  return validateBundlePayload(parsed);
}

function validateBundlePayload(raw: unknown): ProviderBundlePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Corrupted provider bundle payload.');
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== BUNDLE_VERSION) {
    throw new Error('Unsupported provider bundle version.');
  }

  const builtinKeys: Partial<Record<ExportableBuiltinProvider, string>> = {};
  if (record.builtinKeys !== undefined) {
    if (!record.builtinKeys || typeof record.builtinKeys !== 'object' || Array.isArray(record.builtinKeys)) {
      throw new Error('Corrupted provider bundle payload.');
    }
    for (const [id, value] of Object.entries(record.builtinKeys as Record<string, unknown>)) {
      if (!(EXPORTABLE_BUILTIN_PROVIDERS as readonly string[]).includes(id)) {
        throw new Error(`Unsupported built-in provider '${id}' in bundle.`);
      }
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`Invalid API key for '${id}' in bundle.`);
      }
      builtinKeys[id as ExportableBuiltinProvider] = value.trim();
    }
  }

  const customProviders: StoredCustomProviderConfig[] = [];
  if (record.customProviders !== undefined) {
    if (!Array.isArray(record.customProviders)) {
      throw new Error('Corrupted provider bundle payload.');
    }
    const seenIds = new Set<string>();
    for (const item of record.customProviders) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('Corrupted custom provider entry in bundle.');
      }
      const entry = item as Record<string, unknown>;
      const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
      const rawId =
        typeof entry.id === 'string' ? normalizeProviderIdentifier(entry.id) : normalizeProviderIdentifier(rawName);
      if (!rawId || !PROVIDER_NAME_REGEX.test(rawId) || isProviderBuiltIn(rawId)) {
        throw new Error(`Invalid custom provider id '${String(entry.id ?? entry.name ?? '')}' in bundle.`);
      }
      if (seenIds.has(rawId)) continue;
      seenIds.add(rawId);

      if (typeof entry.type !== 'string' || !isKnownCustomProviderType(entry.type)) {
        throw new Error(`Unsupported provider type '${String(entry.type ?? '')}' in bundle.`);
      }
      const baseUrl =
        typeof entry.baseUrl === 'string' && entry.baseUrl.trim().length > 0 ? entry.baseUrl.trim() : undefined;
      const apiKey =
        typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0 ? entry.apiKey.trim() : undefined;

      let contextWindows: Record<string, number> | undefined;
      if (entry.contextWindows !== undefined) {
        if (!entry.contextWindows || typeof entry.contextWindows !== 'object' || Array.isArray(entry.contextWindows)) {
          throw new Error(`Invalid contextWindows for '${rawId}' in bundle.`);
        }
        const parsedWindows: Record<string, number> = {};
        for (const [model, tokens] of Object.entries(entry.contextWindows as Record<string, unknown>)) {
          if (model.length > 0 && typeof tokens === 'number' && Number.isInteger(tokens) && tokens > 0) {
            parsedWindows[model] = tokens;
          }
        }
        if (Object.keys(parsedWindows).length > 0) contextWindows = parsedWindows;
      }

      customProviders.push({
        id: rawId,
        name: rawName || rawId,
        type: entry.type,
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(contextWindows ? { contextWindows } : {}),
      });
    }
  }

  return { version: BUNDLE_VERSION, builtinKeys, customProviders };
}

export async function exportProviderBundle(
  settingsService: ISettingsService,
  password: string,
): Promise<ProviderExportResult> {
  if (!password) {
    return { ok: false, error: 'Password is required.' };
  }

  const builtinKeys: Partial<Record<ExportableBuiltinProvider, string>> = {};
  const providerIds: string[] = [];

  for (const id of EXPORTABLE_BUILTIN_PROVIDERS) {
    const settingKey = getProviderCredentialSettingKey(id);
    if (!settingKey || !isStoredInSettings(settingsService, settingKey)) continue;
    const rawValue = settingsService.getDynamic(settingKey);
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) {
      builtinKeys[id] = rawValue.trim();
      providerIds.push(id);
    }
  }

  const customProviders = decodeStoredCustomProviderConfigs(settingsService.getDynamic('providers')).filter(
    (entry) => !isProviderBuiltIn(entry.id),
  );
  for (const custom of customProviders) {
    providerIds.push(custom.id);
  }

  if (providerIds.length === 0) {
    return { ok: false, error: 'No saved API-key providers found to export.' };
  }

  const bundle = await encryptProviderPayload({ version: BUNDLE_VERSION, builtinKeys, customProviders }, password);
  return { ok: true, bundle, providerIds };
}

export async function importProviderBundle(
  settingsService: ISettingsService,
  rawBundle: string,
  password: string,
  options?: { readonly overwrite?: boolean },
): Promise<ProviderImportResult> {
  if (!rawBundle.trim()) {
    return { ok: false, error: 'Encrypted provider string is required.' };
  }
  if (!password) {
    return { ok: false, error: 'Password is required.' };
  }

  let payload: ProviderBundlePayload;
  try {
    payload = await decryptProviderPayload(rawBundle, password);
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const overwrite = options?.overwrite === true;
  const imported: string[] = [];
  const overwritten: string[] = [];
  const skipped: string[] = [];

  for (const id of EXPORTABLE_BUILTIN_PROVIDERS) {
    const apiKey = payload.builtinKeys[id];
    if (!apiKey) continue;
    const settingKey = getProviderCredentialSettingKey(id);
    if (!settingKey) continue;
    const hasExisting = isStoredInSettings(settingsService, settingKey);
    if (hasExisting && !overwrite) {
      skipped.push(id);
      continue;
    }
    const writeResult: unknown = settingsService.setPersistentDynamic(settingKey, apiKey);
    if (
      typeof writeResult === 'object' &&
      writeResult !== null &&
      'status' in writeResult &&
      (writeResult as { status?: unknown }).status !== 'saved'
    ) {
      return { ok: false, error: `Failed to save API key for '${id}'.` };
    }
    if (hasExisting) overwritten.push(id);
    else imported.push(id);
  }

  if (payload.customProviders.length > 0) {
    const rawList: unknown = settingsService.getDynamic('providers');
    const existingList = Array.isArray(rawList) ? [...rawList] : [];
    const existingIndexById = new Map<string, number>();
    existingList.forEach((entry, index) => {
      const id = resolveProviderId(entry);
      if (id) existingIndexById.set(id, index);
    });

    const toRegister: StoredCustomProviderConfig[] = [];
    for (const provider of payload.customProviders) {
      const existingIndex = existingIndexById.get(provider.id);
      if (existingIndex !== undefined && !overwrite) {
        skipped.push(provider.id);
        continue;
      }
      const persistedEntry: Record<string, unknown> = {
        id: provider.id,
        name: provider.name,
        type: provider.type,
      };
      if (provider.baseUrl) persistedEntry.baseUrl = provider.baseUrl;
      if (provider.apiKey) persistedEntry.apiKey = provider.apiKey;
      if (provider.contextWindows) persistedEntry.contextWindows = provider.contextWindows;

      if (existingIndex !== undefined) {
        existingList[existingIndex] = persistedEntry;
        overwritten.push(provider.id);
      } else {
        existingIndexById.set(provider.id, existingList.length);
        existingList.push(persistedEntry);
        imported.push(provider.id);
      }
      toRegister.push(provider);
    }

    if (toRegister.length > 0) {
      const writeResult: unknown = settingsService.setPersistentDynamic('providers', existingList);
      if (
        typeof writeResult === 'object' &&
        writeResult !== null &&
        'status' in writeResult &&
        (writeResult as { status?: unknown }).status !== 'saved'
      ) {
        return { ok: false, error: 'Failed to save imported custom providers.' };
      }
      for (const provider of toRegister) {
        upsertProvider(
          createOpenAICompatibleProviderDefinition({
            name: provider.id,
            label: provider.name,
            type: provider.type,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
          }),
        );
      }
    }
  }

  return { ok: true, imported, overwritten, skipped };
}
