import { isKnownCustomProviderType, type KnownCustomProviderType } from './settings-schema.js';

export interface StoredCustomProviderConfig {
  id: string;
  name: string;
  type: KnownCustomProviderType;
  baseUrl?: string;
  apiKey?: string;
  /** Declared context window in tokens, keyed by model id. */
  contextWindows?: Record<string, number>;
}

export const normalizeProviderIdentifier = (value: string): string => value.trim().replace(/\s+/g, '_');

export const resolveProviderId = (entry: unknown): string | undefined => {
  if (!entry || typeof entry !== 'object' || entry === null) return undefined;

  const record = entry as Record<string, unknown>;
  const raw =
    (typeof record.id === 'string' && record.id) ||
    (typeof record.identifier === 'string' && record.identifier) ||
    (typeof record.name === 'string' && record.name) ||
    (typeof record.displayName === 'string' && record.displayName) ||
    undefined;

  if (!raw) return undefined;
  const normalized = normalizeProviderIdentifier(raw);
  return normalized.length > 0 ? normalized : undefined;
};

export const resolveProviderName = (entry: unknown, fallbackId: string): string => {
  if (!entry || typeof entry !== 'object' || entry === null) return fallbackId;

  const record = entry as Record<string, unknown>;
  const raw =
    (typeof record.name === 'string' && record.name) ||
    (typeof record.displayName === 'string' && record.displayName) ||
    fallbackId;

  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallbackId;
};

const decodeContextWindows = (value: unknown): Record<string, number> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const windows: Record<string, number> = {};
  for (const [model, tokens] of Object.entries(value)) {
    if (model.length > 0 && typeof tokens === 'number' && Number.isInteger(tokens) && tokens > 0) {
      windows[model] = tokens;
    }
  }
  return Object.keys(windows).length > 0 ? windows : undefined;
};

const decodeStoredCustomProviderConfig = (entry: unknown): StoredCustomProviderConfig | null => {
  if (!entry || typeof entry !== 'object' || entry === null) return null;

  const id = resolveProviderId(entry);
  if (!id) return null;

  const record = entry as Record<string, unknown>;
  const name = resolveProviderName(entry, id);

  const rawType = typeof record.type === 'string' ? record.type : 'openai-compatible';
  const type: KnownCustomProviderType = isKnownCustomProviderType(rawType) ? rawType : 'openai-compatible';

  const baseUrl =
    typeof record.baseUrl === 'string' && record.baseUrl.trim().length > 0 ? record.baseUrl.trim() : undefined;
  const apiKey =
    typeof record.apiKey === 'string' && record.apiKey.trim().length > 0 ? record.apiKey.trim() : undefined;

  const contextWindows = decodeContextWindows(record.contextWindows);

  return {
    id,
    name,
    type,
    baseUrl,
    apiKey,
    ...(contextWindows ? { contextWindows } : {}),
  };
};

export const decodeStoredCustomProviderConfigs = (raw: unknown): StoredCustomProviderConfig[] => {
  if (!Array.isArray(raw)) return [];

  const results: StoredCustomProviderConfig[] = [];
  for (const item of raw) {
    const decoded = decodeStoredCustomProviderConfig(item);
    if (decoded) {
      results.push(decoded);
    }
  }

  return results;
};
