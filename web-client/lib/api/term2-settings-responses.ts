import { isAssistantInstructions, type AssistantInstructionsPreviewResult } from '../term2/assistant-instructions';
import {
  SESSION_TOOL_TOGGLE_KEYS,
  type SessionConfigRecord,
  type SessionToolToggleKey,
  type SettingsProjection,
  type SettingsWriteResult,
  type ShellSandboxNotice,
} from '../term2/types';
import { Term2ApiError, object, only, text, id } from './term2-response';

/** Mirrors the gateway's web settings policy: scalars, string lists, model pools, string maps. */
function safeValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value))
    return (
      value.length <= 256 &&
      (value.every((item) => typeof item === 'string' && item.length <= 2_048) || value.every(poolEntryValue))
    );
  if (!value || typeof value !== 'object') return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length <= 256 &&
    entries.every(([key, item]) => key.length <= 256 && typeof item === 'string' && item.length <= 1_024)
  );
}
function poolEntryValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { model, provider, reasoningEffort, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    typeof model === 'string' && model.trim().length > 0 &&
    typeof provider === 'string' && provider.trim().length > 0 &&
    (reasoningEffort === undefined || typeof reasoningEffort === 'string')
  );
}
function modelSelectionValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const selection = value as Record<string, unknown>;
  return Object.keys(selection).length === 2 &&
    typeof selection.model === 'string' && selection.model.trim().length > 0 &&
    typeof selection.provider === 'string' && selection.provider.trim().length > 0;
}
function validateShellSandboxNotice(value: unknown): ShellSandboxNotice | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const notice = value as Record<string, unknown>;
  if (Object.keys(notice).some((key) => key !== 'code' && key !== 'detail')) return undefined;
  const { code, detail } = notice;
  if (typeof code !== 'string' || typeof detail !== 'string') return undefined;
  if (code.length === 0 || code.length > 64 || detail.length > 300) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(code) || /[\u0000-\u001f\u007f]/u.test(detail)) return undefined;
  return { code, detail };
}
const VALID_TASK_ACTIONS = new Set(['cancel', 'background', 'check_in', 'foreground']);
function validateServerCapabilities(value: unknown): SettingsProjection['capabilities'] {
  if (value === undefined) return undefined;
  const item = object(value);
  only(item, ['sessionBrowser', 'rollover', 'backgroundShell', 'goalsWrite', 'approvalReviewTakeover', 'taskActions']);
  if (
    typeof item.sessionBrowser !== 'boolean' ||
    typeof item.rollover !== 'boolean' ||
    typeof item.backgroundShell !== 'boolean' ||
    typeof item.goalsWrite !== 'boolean' ||
    typeof item.approvalReviewTakeover !== 'boolean' ||
    !Array.isArray(item.taskActions) ||
    !item.taskActions.every((action) => typeof action === 'string' && VALID_TASK_ACTIONS.has(action))
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    sessionBrowser: item.sessionBrowser,
    rollover: item.rollover,
    backgroundShell: item.backgroundShell,
    goalsWrite: item.goalsWrite,
    approvalReviewTakeover: item.approvalReviewTakeover,
    taskActions: item.taskActions as NonNullable<SettingsProjection['capabilities']>['taskActions'],
  };
}
export function validateSettings(value: unknown): SettingsProjection {
  const input = object(value);
  only(input, [
    'schemaVersion',
    'revision',
    'defaultsRevision',
    'settings',
    'session',
    'shellSandboxNotice',
    'capabilities',
  ]);
  const shellSandboxNotice = validateShellSandboxNotice(input.shellSandboxNotice);
  const capabilities = validateServerCapabilities(input.capabilities);
  if (input.schemaVersion !== 1 || typeof input.revision !== 'string' || typeof input.defaultsRevision !== 'string')
    throw new Term2ApiError(503, 'Invalid agent response');
  const settings = object(input.settings);
  only(settings, ['safeDefaults', 'credentials', 'providers', 'oauthAccounts', 'safety']);
  if (
    !settings.safeDefaults ||
    typeof settings.safeDefaults !== 'object' ||
    Array.isArray(settings.safeDefaults) ||
    !settings.credentials ||
    typeof settings.credentials !== 'object' ||
    Array.isArray(settings.credentials) ||
    !Array.isArray(settings.providers) ||
    !settings.oauthAccounts ||
    typeof settings.oauthAccounts !== 'object' ||
    Array.isArray(settings.oauthAccounts)
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  const safeDefaults: SettingsProjection['settings']['safeDefaults'] = {};
  for (const [key, raw] of Object.entries(settings.safeDefaults)) {
    const item = object(raw);
    only(item, ['value', 'defaultValue', 'source', 'scope', 'confirmRequired', 'persistable']);
    const normalizedSource = item.source === 'env' ? 'environment' : item.source;
    const validValue = key === 'agent.modelSelection' ? modelSelectionValue : safeValue;
    if (
      !['default', 'config', 'cli', 'environment', 'computed'].includes(String(normalizedSource)) ||
      !['global', 'session'].includes(String(item.scope)) ||
      typeof item.confirmRequired !== 'boolean' ||
      typeof item.persistable !== 'boolean' ||
      (item.value !== undefined && !validValue(item.value)) ||
      (item.defaultValue !== undefined && item.defaultValue !== null && !validValue(item.defaultValue))
    )
      throw new Term2ApiError(503, 'Invalid agent response');
    safeDefaults[key] = {
      ...(item.value === undefined ? {} : { value: item.value as never }),
      ...(item.defaultValue === undefined ? {} : { defaultValue: item.defaultValue as never }),
      source: normalizedSource as never,
      scope: item.scope as never,
      confirmRequired: item.confirmRequired,
      persistable: item.persistable,
    };
  }
  const credentials: SettingsProjection['settings']['credentials'] = {};
  for (const [key, raw] of Object.entries(settings.credentials)) {
    const item = object(raw);
    only(item, ['configured', 'required', 'source', 'writable']);
    if (
      typeof item.configured !== 'boolean' ||
      typeof item.required !== 'boolean' ||
      typeof item.writable !== 'boolean' ||
      !['setting', 'stored', 'environment', 'token-file', 'local', 'external', 'missing'].includes(String(item.source))
    )
      throw new Term2ApiError(503, 'Invalid agent response');
    credentials[key] = {
      configured: item.configured,
      required: item.required,
      writable: item.writable,
      source: item.source as never,
    };
  }
  const providers = settings.providers.map((raw) => {
    const item = object(raw);
    only(item, [
      'id',
      'label',
      'isCustom',
      'active',
      'disabled',
      'credential',
      'endpoint',
      'type',
      'hasBaseUrl',
      'baseUrl',
    ]);
    if (
      typeof item.active !== 'boolean' ||
      (item.isCustom !== undefined && typeof item.isCustom !== 'boolean') ||
      (item.disabled !== undefined && typeof item.disabled !== 'boolean') ||
      (item.hasBaseUrl !== undefined && typeof item.hasBaseUrl !== 'boolean')
    )
      throw new Term2ApiError(503, 'Invalid agent response');
    const credential = validateCredentialProjection(item.credential);
    return {
      id: text(item.id, 256),
      label: text(item.label, 256),
      active: item.active,
      credential,
      ...(item.isCustom === undefined ? {} : { isCustom: item.isCustom as boolean }),
      ...(item.disabled === undefined ? {} : { disabled: item.disabled as boolean }),
      ...(item.endpoint === undefined ? {} : { endpoint: validateEndpoint(item.endpoint) }),
      ...(item.type === undefined ? {} : { type: text(item.type, 256) }),
      ...(item.hasBaseUrl === undefined ? {} : { hasBaseUrl: item.hasBaseUrl as boolean }),
      ...(item.baseUrl === undefined ? {} : { baseUrl: text(item.baseUrl, 2048) }),
    };
  });
  const oauthAccounts: SettingsProjection['settings']['oauthAccounts'] = {};
  for (const [provider, raw] of Object.entries(settings.oauthAccounts)) {
    if (!Array.isArray(raw)) throw new Term2ApiError(503, 'Invalid agent response');
    oauthAccounts[provider] = raw.map((account) => {
      const item = object(account);
      only(item, ['id', 'label', 'isSelected', 'isInUse']);
      if (typeof item.isSelected !== 'boolean' || typeof item.isInUse !== 'boolean')
        throw new Term2ApiError(503, 'Invalid agent response');
      return {
        id: text(item.id, 256),
        label: text(item.label, 256),
        isSelected: item.isSelected,
        isInUse: item.isInUse,
      };
    });
  }
  const safety = object(settings.safety);
  only(safety, ['sandbox', 'approval', 'backgroundShell', 'workspaceAccess', 'network', 'showReview']);
  if (
    !['enabled', 'disabled', 'unavailable'].includes(String(safety.sandbox)) ||
    !['off', 'advisory', 'auto', 'unattended', 'unsafe-active', 'hidden'].includes(String(safety.approval)) ||
    !['enabled', 'disabled-by-gateway'].includes(String(safety.backgroundShell)) ||
    !['read', 'read_write'].includes(String(safety.workspaceAccess)) ||
    !['denied', 'configured', 'confirmation-required'].includes(String(safety.network)) ||
    (safety.showReview !== undefined && typeof safety.showReview !== 'boolean')
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    schemaVersion: input.schemaVersion as number,
    revision: text(input.revision, 256),
    defaultsRevision: text(input.defaultsRevision, 256),
    settings: {
      safeDefaults,
      credentials,
      providers,
      oauthAccounts,
      safety: safety as SettingsProjection['settings']['safety'],
    },
    ...(input.session === undefined ? {} : { session: validateSessionConfig(input.session) }),
    ...(shellSandboxNotice ? { shellSandboxNotice } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}
function validateCredentialProjection(value: unknown): SettingsProjection['settings']['credentials'][string] {
  const item = object(value);
  only(item, ['configured', 'required', 'source', 'writable']);
  if (
    typeof item.configured !== 'boolean' ||
    typeof item.required !== 'boolean' ||
    typeof item.writable !== 'boolean' ||
    !['setting', 'stored', 'environment', 'token-file', 'local', 'external', 'missing'].includes(String(item.source))
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    configured: item.configured,
    required: item.required,
    writable: item.writable,
    source: item.source as never,
  };
}
function validateEndpoint(value: unknown): { host: string; path?: string } {
  const item = object(value);
  only(item, ['host', 'path']);
  return {
    host: text(item.host, 256),
    ...(item.path === undefined ? {} : { path: text(item.path, 512) }),
  };
}
function validateSessionConfig(value: unknown): SessionConfigRecord {
  const input = object(value);
  only(input, [
    'configRevision',
    'editedFrom',
    'providerId',
    'modelId',
    'reasoningEffort',
    'mode',
    'approvalMode',
    'toolToggles',
    'assistantInstructions',
    'defaultInstructionText',
    'systemPrompt',
    'defaultsRevision',
    'toolPolicy',
    'sessionId',
  ]);
  if (!['standard', 'bare', 'pair', 'lite', 'plan', 'mentor', 'orchestrator'].includes(String(input.mode)))
    throw new Term2ApiError(503, 'Invalid agent response');
  if (
    input.approvalMode !== undefined &&
    !['off', 'auto', 'unattended', 'always'].includes(String(input.approvalMode))
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  let toolToggles: Record<SessionToolToggleKey, boolean> | undefined;
  if (input.toolToggles !== undefined) {
    const raw = object(input.toolToggles);
    only(raw, [...SESSION_TOOL_TOGGLE_KEYS]);
    const parsed = {} as Record<SessionToolToggleKey, boolean>;
    for (const key of SESSION_TOOL_TOGGLE_KEYS) {
      if (typeof raw[key] !== 'boolean') throw new Term2ApiError(503, 'Invalid agent response');
      parsed[key] = raw[key];
    }
    toolToggles = parsed;
  }
  if (
    (input.assistantInstructions !== undefined && !isAssistantInstructions(input.assistantInstructions)) ||
    (input.defaultInstructionText !== undefined && typeof input.defaultInstructionText !== 'string') ||
    (input.systemPrompt !== undefined && typeof input.systemPrompt !== 'string')
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    ...(input.assistantInstructions === undefined ? {} : { assistantInstructions: input.assistantInstructions }),
    ...(input.defaultInstructionText === undefined ? {} : { defaultInstructionText: input.defaultInstructionText }),
    ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt as string }),
    configRevision: text(input.configRevision, 256),
    providerId: text(input.providerId, 256),
    modelId: text(input.modelId, 512),
    reasoningEffort: text(input.reasoningEffort, 128),
    mode: input.mode as SessionConfigRecord['mode'],
    ...(input.approvalMode === undefined ? {} : { approvalMode: input.approvalMode as SessionConfigRecord['approvalMode'] }),
    ...(toolToggles === undefined ? {} : { toolToggles }),
    defaultsRevision: typeof input.defaultsRevision === 'number' && Number.isSafeInteger(input.defaultsRevision) && input.defaultsRevision >= 0 ? input.defaultsRevision : text(input.defaultsRevision, 256),
    ...(input.sessionId === undefined ? {} : { sessionId: id(input.sessionId) }),
    ...(input.editedFrom === undefined ? {} : { editedFrom: id(input.editedFrom) }),
    ...(input.toolPolicy === undefined ? {} : { toolPolicy: input.toolPolicy as SessionConfigRecord['toolPolicy'] }),
  };
}
export function validateSessionConfigResponse(value: unknown): SessionConfigRecord {
  return validateSessionConfig(object(value).config ?? value);
}
export function validateSettingsWrite(value: unknown): SettingsWriteResult {
  const input = object(value);
  only(input, ['committed', 'revision', 'projection']);
  if (input.committed !== true || typeof input.revision !== 'string')
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    committed: true,
    revision: text(input.revision, 256),
    projection: validateSettings(input.projection),
  };
}

export function validateAssistantInstructionsPreview(value: unknown): AssistantInstructionsPreviewResult {
  const result = object(value);
  if (typeof result.instructions === 'string' && typeof result.defaultText === 'string') {
    const count = result.tokenCount as AssistantInstructionsPreviewResult['tokenCount'];
    const tokenCount =
      count && Number.isSafeInteger(count.total) && count.total >= 0 && typeof count.estimated === 'boolean'
        ? { total: count.total, estimated: count.estimated }
        : undefined;
    return {
      instructions: result.instructions,
      defaultText: result.defaultText,
      tokenCount,
      readOnlyShellUnavailable: result.readOnlyShellUnavailable === true,
      unavailableProfileTools: Array.isArray(result.unavailableProfileTools)
        ? result.unavailableProfileTools.filter((key): key is string => typeof key === 'string')
        : undefined,
    };
  }
  throw new Term2ApiError(503, 'Invalid assistant-instructions preview response');
}

export type ProviderExportResponse = { ok: true; bundle: string; providerIds: string[] } | { ok: false; error: string };
export type ProviderImportResponse =
  | { ok: true; imported: string[]; overwritten: string[]; skipped: string[] }
  | { ok: false; error: string };

export function validateProviderExportResponse(value: unknown): ProviderExportResponse {
  const record = object(value);
  if (record.ok === true && typeof record.bundle === 'string' && Array.isArray(record.providerIds)) {
    return {
      ok: true,
      bundle: record.bundle,
      providerIds: record.providerIds.filter((item): item is string => typeof item === 'string'),
    };
  }
  return {
    ok: false,
    error: typeof record.error === 'string' ? record.error : 'Failed to export providers.',
  };
}

export function validateProviderImportResponse(value: unknown): ProviderImportResponse {
  const record = object(value);
  if (
    record.ok === true &&
    Array.isArray(record.imported) &&
    Array.isArray(record.overwritten) &&
    Array.isArray(record.skipped)
  ) {
    return {
      ok: true,
      imported: record.imported.filter((item): item is string => typeof item === 'string'),
      overwritten: record.overwritten.filter((item): item is string => typeof item === 'string'),
      skipped: record.skipped.filter((item): item is string => typeof item === 'string'),
    };
  }
  return {
    ok: false,
    error: typeof record.error === 'string' ? record.error : 'Failed to import providers.',
  };
}
