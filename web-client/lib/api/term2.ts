import { parseAgentConfigureResultV2, type AgentConfigureResultV2 } from '@qduc/agent-wire';
import { httpClient, HttpError, type HttpResponse } from '../http';
import { Term2ApiError, object, only, text, optionalText, OPAQUE_ID, id, oauthAccountId } from './term2-response';
import {
  validateAssistantInstructionsPreview,
  validateProviderExportResponse,
  validateProviderImportResponse,
  validateSettings,
  validateSettingsWrite,
  validateSessionConfigResponse,
} from './term2-settings-responses';
export { Term2ApiError } from './term2-response';
export { validateSettings } from './term2-settings-responses';
import type { EditRetryRequest } from '../term2/pending-edits';
import {
  isAssistantInstructions,
  isAssistantInstructionsPreviewRequest,
  type AssistantInstructions,
  type AssistantInstructionsPreviewRequest,
} from '../term2/assistant-instructions';
import { parseSessionFileContent, type SessionFileContent } from '../term2/file-links';
import type { SessionToolToggles } from '../term2/session-config';
import {
  parsePendingInteraction,
  Term2ProtocolError,
  parseProjection,
  type AbortResult,
  type BrowseResult,
  type CandidateValidation,
  type InteractionResult,
  type InteractionResolveRequest,
  type MessageAdmission,
  type PendingInteraction,
  type SessionPage,
  type SessionProjection,
  type SessionConfigUpdate,
  type SettingsProjection,
  type ModelPrices,
  type ModelSummary,
  type MessageSubmitOptions,
  type ProviderPresetEntry,
  type ProviderWriteInput,
  type QueueManageAction,
  type RewindTargetSummary,
  type SkillSummary,
  type TaskControlAction,
  type Term2CommandId,
  type Term2CommandResult,
  type SessionQuota,
  type SubscriptionQuotaWindow,
  type WorkspaceFileEntry,
  TERM2_COMMAND_IDS,
  TERM2_WIRE_PROTOCOL,
  TERM2_COMMAND_OUTCOMES_BY_COMMAND,
  type WorkspacePage,
} from '../term2/types';

export class SettingsConflictError extends Term2ApiError {
  constructor(
    status: number,
    message: string,
    public readonly currentRevision: string,
    public readonly projection: SettingsProjection,
  ) {
    super(status, message, 'settings_conflict', { currentRevision, projection });
    this.name = 'SettingsConflictError';
  }
}

function apiError(error: unknown): Term2ApiError {
  if (error instanceof Term2ApiError) return error;
  if (error instanceof HttpError) {
    const data =
      error.data && typeof error.data === 'object' && !Array.isArray(error.data)
        ? (error.data as Record<string, unknown>)
        : undefined;
    const nested =
      data?.error && typeof data.error === 'object' && !Array.isArray(data.error)
        ? (data.error as Record<string, unknown>)
        : undefined;
    const flatCode = typeof data?.code === 'string' ? data.code : undefined;
    return new Term2ApiError(
      error.status,
      (typeof nested?.message === 'string' && nested.message) ||
        (typeof data?.message === 'string' && data.message) ||
        'Agent request failed',
      typeof nested?.code === 'string' ? nested.code : flatCode,
      nested?.details ?? (nested?.code ? nested : flatCode ? data : undefined),
    );
  }
  return new Term2ApiError(0, error instanceof Error ? error.message : 'Agent request failed');
}

async function getJson<T>(path: string, validator: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  try {
    const response = await httpClient.get<unknown>(path, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

async function postJson<T>(
  path: string,
  body: unknown,
  validator: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  try {
    const response = await httpClient.post<unknown>(path, body, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

async function putJson<T>(
  path: string,
  body: unknown,
  validator: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  try {
    const response = await httpClient.put<unknown>(path, body, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

async function deleteJson<T>(path: string, validator: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  try {
    const response = await httpClient.delete<unknown>(path, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

export function validateCandidate(value: unknown): CandidateValidation {
  const input = object(value);
  only(input, ['candidateId', 'displayName', 'expiresAt', 'checks', 'valid', 'selectable', 'reasonCode', 'reason']);
  if (
    !Array.isArray(input.checks) ||
    typeof input.valid !== 'boolean' ||
    (input.selectable !== undefined && typeof input.selectable !== 'boolean') ||
    (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || Number(input.expiresAt) < 0))
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  const candidateId = input.candidateId === undefined ? undefined : id(input.candidateId);
  return {
    ...(candidateId === undefined ? {} : { candidateId }),
    ...(input.displayName === undefined ? {} : { displayName: text(input.displayName, 200) }),
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt as number }),
    checks: input.checks.map((check) => {
      const item = object(check);
      only(item, ['name', 'status']);
      if (!['ok', 'error', 'pending', 'warning'].includes(String(item.status)))
        throw new Term2ApiError(503, 'Invalid agent response');
      return {
        name: text(item.name, 128),
        status: item.status as CandidateValidation['checks'][number]['status'],
      };
    }),
    valid: input.valid,
    // The gateway's validation contract predates the redundant `selectable`
    // field. A valid response with an opaque candidate id is selectable.
    selectable: input.selectable === undefined ? input.valid && candidateId !== undefined : input.selectable,
    ...(input.reasonCode === undefined ? {} : { reasonCode: text(input.reasonCode, 128) }),
    ...(input.reason === undefined ? {} : { reason: text(input.reason, 2_048) }),
  };
}

export function validateSelectedCandidate(value: unknown): {
  workspaceId: string;
  displayName: string;
  access: 'read' | 'read_write';
} {
  const input = object(value);
  only(input, ['workspaceId', 'displayName', 'access', 'binding']);
  const binding = input.binding === undefined ? undefined : object(input.binding);
  if (binding) only(binding, ['sessionId', 'ownerUserId', 'workspaceId', 'grantVersion', 'canonicalRoot', 'access']);
  const access = input.access ?? binding?.access;
  if (!['read', 'read_write'].includes(String(access))) throw new Term2ApiError(503, 'Invalid agent response');
  if (binding?.workspaceId !== undefined && binding.workspaceId !== input.workspaceId)
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    workspaceId: id(input.workspaceId),
    displayName: text(input.displayName, 200),
    access: access as 'read' | 'read_write',
  };
}
function validateBrowse(value: unknown): BrowseResult {
  const input = object(value);
  only(input, ['candidateId', 'entries', 'truncated']);
  if (!Array.isArray(input.entries) || typeof input.truncated !== 'boolean')
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    candidateId: id(input.candidateId),
    truncated: input.truncated,
    entries: input.entries.map((entry) => {
      const item = object(entry);
      only(item, ['name', 'type', 'selectable', 'rejectionReason', 'targetDisplay', 'childToken']);
      if (
        !['directory', 'file', 'symlink', 'other'].includes(String(item.type)) ||
        typeof item.selectable !== 'boolean'
      )
        throw new Term2ApiError(503, 'Invalid agent response');
      return {
        name: text(item.name, 256),
        type: item.type as BrowseResult['entries'][number]['type'],
        selectable: item.selectable,
        ...(optionalText(item.rejectionReason, 512) === undefined
          ? {}
          : { rejectionReason: optionalText(item.rejectionReason, 512) }),
        ...(optionalText(item.targetDisplay, 2_048) === undefined
          ? {}
          : { targetDisplay: optionalText(item.targetDisplay, 2_048) }),
        ...(item.childToken === undefined ? {} : { childToken: id(item.childToken) }),
      };
    }),
  };
}
function validateCredential(value: unknown): {
  status: 'saved' | 'deleted' | 'unchanged';
  configured: boolean;
  source?: string;
} {
  const input = object(value);
  only(input, ['status', 'configured', 'source']);
  if (!['saved', 'deleted', 'unchanged'].includes(String(input.status)) || typeof input.configured !== 'boolean')
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    status: input.status as 'saved' | 'deleted' | 'unchanged',
    configured: input.configured,
    ...(input.source === undefined ? {} : { source: text(input.source, 64) }),
  };
}
export type OAuthLoginRequest =
  | { action: 'start' }
  | { action: 'status'; loginId: string }
  | { action: 'complete'; loginId: string; callbackInput: string }
  | { action: 'cancel'; loginId?: string };

function validateOAuthAuthUrl(value: unknown): string {
  const raw = text(value, 4096);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Term2ApiError(503, 'Invalid agent response');
  }
  if (parsed.protocol !== 'https:') throw new Term2ApiError(503, 'Invalid agent response');
  return parsed.toString();
}

function validateOAuthResult(value: unknown): {
  status?: 'pending' | 'completed' | 'not_completed';
  loginId?: string;
  authUrl?: string;
  invalidCallback?: boolean;
  configured?: boolean;
  ok?: boolean;
  isSelected?: boolean;
  isInUse?: boolean;
} {
  const input = object(value);
  only(input, ['status', 'loginId', 'authUrl', 'invalidCallback', 'configured', 'ok', 'isSelected', 'isInUse']);
  if (input.status !== undefined && !['pending', 'completed', 'not_completed'].includes(String(input.status)))
    throw new Term2ApiError(503, 'Invalid agent response');
  for (const key of ['invalidCallback', 'configured', 'ok', 'isSelected', 'isInUse'])
    if (input[key] !== undefined && typeof input[key] !== 'boolean')
      throw new Term2ApiError(503, 'Invalid agent response');
  return {
    ...(input.status === undefined ? {} : { status: input.status as 'pending' | 'completed' | 'not_completed' }),
    ...(input.loginId === undefined ? {} : { loginId: id(input.loginId) }),
    ...(input.authUrl === undefined ? {} : { authUrl: validateOAuthAuthUrl(input.authUrl) }),
    ...(input.invalidCallback === undefined ? {} : { invalidCallback: input.invalidCallback as boolean }),
    ...(input.configured === undefined ? {} : { configured: input.configured as boolean }),
    ...(input.ok === undefined ? {} : { ok: input.ok as boolean }),
    ...(input.isSelected === undefined ? {} : { isSelected: input.isSelected as boolean }),
    ...(input.isInUse === undefined ? {} : { isInUse: input.isInUse as boolean }),
  };
}
function validateModels(value: unknown): { models: ModelSummary[]; failedProviders?: string[] } {
  const input = object(value);
  only(input, ['models', 'failedProviders']);
  if (!Array.isArray(input.models)) throw new Term2ApiError(503, 'Invalid agent response');
  const failedProviders =
    input.failedProviders === undefined
      ? []
      : Array.isArray(input.failedProviders)
        ? input.failedProviders.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256)
        : (() => {
            throw new Term2ApiError(503, 'Invalid agent response');
          })();
  // One provider's odd entry (a custom server's multi-paragraph `name`) must not blank every provider's list:
  // a bad name is dropped (the id shows instead) and any other malformed entry is skipped on its own.
  return {
    ...(failedProviders.length > 0 ? { failedProviders } : {}),
    models: input.models.flatMap((model) => {
      try {
        const item = object(model);
        only(item, ['provider', 'id', 'name', 'default_reasoning_level', 'imageInput', 'contextWindow', 'maxOutputTokens', 'pricing']);
        for (const key of ['contextWindow', 'maxOutputTokens'] as const)
          if (item[key] !== undefined && (!Number.isSafeInteger(item[key]) || (item[key] as number) < 0))
            throw new Term2ApiError(503, 'Invalid agent response');
        const name = typeof item.name === 'string' && item.name.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(item.name);
        return {
          provider: text(item.provider, 256),
          id: text(item.id, 512),
          ...(name ? { name: item.name as string } : {}),
          ...(item.default_reasoning_level === undefined
            ? {}
            : { default_reasoning_level: text(item.default_reasoning_level, 128) }),
          ...(typeof item.imageInput === 'boolean' ? { imageInput: item.imageInput } : {}),
          ...(item.contextWindow === undefined ? {} : { contextWindow: item.contextWindow as number }),
          ...(item.maxOutputTokens === undefined ? {} : { maxOutputTokens: item.maxOutputTokens as number }),
          ...(item.pricing === undefined ? {} : { pricing: validatePricing(item.pricing) }),
        };
      } catch (error) {
        if (error instanceof Term2ApiError) return [];
        throw error;
      }
    }),
  };
}
const PRICE_KEYS = ['inputPerMTok', 'outputPerMTok', 'cacheReadPerMTok', 'cacheWritePerMTok'] as const;
function validatePrices(input: Record<string, unknown>): ModelPrices {
  const prices: ModelPrices = {};
  for (const key of PRICE_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      throw new Term2ApiError(503, 'Invalid agent response');
    prices[key] = value;
  }
  return prices;
}
function validatePricing(value: unknown): NonNullable<ModelSummary['pricing']> {
  const input = object(value);
  only(input, [...PRICE_KEYS, 'tiers']);
  if (input.tiers !== undefined && (!Array.isArray(input.tiers) || input.tiers.length > 8))
    throw new Term2ApiError(503, 'Invalid agent response');
  const tiers = (input.tiers as unknown[] | undefined)?.map((tier) => {
    const item = object(tier);
    only(item, [...PRICE_KEYS, 'inputTokensAbove']);
    if (!Number.isSafeInteger(item.inputTokensAbove) || (item.inputTokensAbove as number) <= 0)
      throw new Term2ApiError(503, 'Invalid agent response');
    return { inputTokensAbove: item.inputTokensAbove as number, ...validatePrices(item) };
  });
  return { ...validatePrices(input), ...(tiers && tiers.length > 0 ? { tiers } : {}) };
}
function jsonValue(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === undefined) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 256 && value.every((item) => jsonValue(item, depth + 1));
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length <= 256 && entries.every(([key, item]) => key.length <= 256 && jsonValue(item, depth + 1));
  }
  return false;
}
function validateCredentialOperation(value: unknown): {
  status: 'saved' | 'deleted' | 'unchanged';
  configured: boolean;
  source?: string;
} {
  return validateCredential(value);
}
function validateAbsolutePath(value: string): string {
  const windowsDrivePath = typeof value === 'string' && /^[a-z]:[\\/]/iu.test(value);
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.includes('\u0000') ||
    (!value.startsWith('/') && !windowsDrivePath) ||
    value.split(windowsDrivePath ? /[\\/]/u : '/').includes('..')
  )
    throw new Term2ApiError(400, 'Workspace path must be absolute and traversal-free');
  return value;
}
// Contract 13 §8: the bounded failure code a compaction reports when it did not compact.
const COMMAND_FAILURE_REASON = /^[a-z_]{1,64}$/u;
function page<T>(
  value: unknown,
  field: string,
  validate: (item: unknown) => T,
): { items: T[]; nextCursor: string | null } {
  const input = object(value);
  const items = input[field];
  if (!Array.isArray(items) || (input.nextCursor !== null && typeof input.nextCursor !== 'string'))
    throw new Term2ApiError(503, 'Invalid agent response');
  return { items: items.map(validate), nextCursor: input.nextCursor as string | null };
}
function validateWorkspace(value: unknown): WorkspacePage['workspaces'][number] {
  const input = object(value);
  if (
    Object.keys(input).some((key) => !['workspaceId', 'label', 'access', 'kind'].includes(key)) ||
    !['read', 'read_write'].includes(String(input.access)) ||
    (input.kind !== undefined && !['directory', 'host', 'ssh'].includes(String(input.kind)))
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    workspaceId: id(input.workspaceId),
    label:
      typeof input.label === 'string'
        ? input.label.slice(0, 200)
        : (() => {
            throw new Term2ApiError(503, 'Invalid agent response');
          })(),
    access: input.access as 'read' | 'read_write',
    ...(input.kind ? { kind: input.kind as 'directory' | 'host' | 'ssh' } : {}),
  };
}
export function validateSessionItem(value: unknown): SessionPage['sessions'][number] {
  const input = object(value);
  if (
    Object.keys(input).some(
      (key) =>
        ![
          'id',
          'workspaceId',
          'status',
          'awaitingKind',
          'createdAt',
          'updatedAt',
          'lastUserMessageAt',
          'latestSequence',
          'title',
          'model',
          'pendingInteractionCount',
          'activeBackgroundTaskCount',
        ].includes(key),
    )
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  if (
    !['idle', 'running', 'awaiting_interaction', 'interrupted', 'closed'].includes(String(input.status)) ||
    typeof input.createdAt !== 'string' ||
    typeof input.updatedAt !== 'string' ||
    !Number.isSafeInteger(input.latestSequence) ||
    (input.latestSequence as number) < 0
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  const title = typeof input.title === 'string' && input.title.trim() ? input.title.slice(0, 200) : undefined;
  let model: { provider: string; model: string } | undefined;
  if (input.model && typeof input.model === 'object' && !Array.isArray(input.model)) {
    const m = input.model as Record<string, unknown>;
    if (typeof m.provider === 'string' && typeof m.model === 'string') {
      model = { provider: m.provider.slice(0, 256), model: m.model.slice(0, 512) };
    }
  }
  return {
    id: id(input.id),
    workspaceId: id(input.workspaceId),
    status: input.status as SessionPage['sessions'][number]['status'],
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    ...(typeof input.lastUserMessageAt === 'string' ? { lastUserMessageAt: input.lastUserMessageAt } : {}),
    latestSequence: input.latestSequence as number,
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
  };
}
function validateWorkspacePage(value: unknown): WorkspacePage {
  const result = page<WorkspacePage['workspaces'][number]>(value, 'workspaces', validateWorkspace);
  return { workspaces: result.items, nextCursor: result.nextCursor };
}
function validateSessionPage(value: unknown): SessionPage {
  const result = page<SessionPage['sessions'][number]>(value, 'sessions', validateSessionItem);
  return { sessions: result.items, nextCursor: result.nextCursor };
}
function validateSession(value: unknown): SessionProjection {
  return parseProjection(object(value).session);
}
function validateMessage(value: unknown): MessageAdmission {
  const input = object(value);
  if (
    Object.keys(input).some(
      (key) => !['sessionId', 'clientRequestId', 'turnId', 'accepted', 'replayed'].includes(key),
    ) ||
    input.accepted !== true ||
    typeof input.replayed !== 'boolean'
  )
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    sessionId: id(input.sessionId),
    clientRequestId: id(input.clientRequestId),
    turnId: id(input.turnId),
    accepted: true,
    replayed: input.replayed,
  };
}
function validateAbort(value: unknown): AbortResult {
  const input = object(value);
  only(input, ['sessionId', 'turnId', 'accepted', 'alreadySettled', 'abortStatus']);
  if (input.accepted === true && Object.keys(input).length === 3 && input.alreadySettled === undefined)
    return { sessionId: id(input.sessionId), turnId: id(input.turnId), accepted: true };
  if (input.accepted === false && input.alreadySettled === true && input.abortStatus === 'terminal_accepted')
    return {
      sessionId: id(input.sessionId),
      turnId: id(input.turnId),
      accepted: false,
      alreadySettled: true,
      abortStatus: 'terminal_accepted',
    };
  throw new Term2ApiError(503, 'Invalid agent response');
}
function validateCommand(value: unknown): Term2CommandResult {
  const input = object(value);
  only(input, ['commandId', 'outcome', 'reason', 'turnId', 'tokensBefore', 'tokensAfter', 'replayed']);
  if (!(TERM2_COMMAND_IDS as readonly string[]).includes(String(input.commandId)))
    throw new Term2ApiError(503, 'Invalid agent response');
  // Contract 13 §8 pairs outcomes with commands, so the allowlist is per command.
  const allowedOutcomes = TERM2_COMMAND_OUTCOMES_BY_COMMAND[input.commandId as Term2CommandId] as readonly string[];
  if (!allowedOutcomes.includes(String(input.outcome))) throw new Term2ApiError(503, 'Invalid agent response');
  // Only an accepted retry names a turn; its content arrives on the event stream.
  if (input.outcome === 'accepted' ? input.turnId === undefined : input.turnId !== undefined)
    throw new Term2ApiError(503, 'Invalid agent response');
  // A failed compaction carries its bounded reason code; nothing else does.
  if (input.outcome === 'failed') {
    if (typeof input.reason !== 'string' || !COMMAND_FAILURE_REASON.test(input.reason))
      throw new Term2ApiError(503, 'Invalid agent response');
  } else if (input.reason !== undefined) throw new Term2ApiError(503, 'Invalid agent response');
  for (const field of ['tokensBefore', 'tokensAfter'])
    if (input[field] !== undefined && (!Number.isSafeInteger(input[field]) || (input[field] as number) < 0))
      throw new Term2ApiError(503, 'Invalid agent response');
  if (input.replayed !== undefined && typeof input.replayed !== 'boolean')
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    commandId: input.commandId as Term2CommandId,
    outcome: input.outcome as Term2CommandResult['outcome'],
    ...(input.reason === undefined ? {} : { reason: input.reason as string }),
    ...(input.turnId === undefined ? {} : { turnId: id(input.turnId) }),
    ...(input.tokensBefore === undefined ? {} : { tokensBefore: input.tokensBefore as number }),
    ...(input.tokensAfter === undefined ? {} : { tokensAfter: input.tokensAfter as number }),
    ...(input.replayed === undefined ? {} : { replayed: input.replayed as boolean }),
  };
}

function validateInteraction(value: unknown): InteractionResult {
  const input = object(value);
  if (input.accepted === false && Object.keys(input).length === 2)
    return { accepted: false, interaction: parsePendingInteraction(input.interaction) };
  if (input.accepted === true && Object.keys(input).length === 4)
    return {
      accepted: true,
      sessionId: id(input.sessionId),
      turnId: id(input.turnId),
      interactionId: interactionId(input.interactionId),
    };
  throw new Term2ApiError(503, 'Invalid agent response');
}

function interactionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_:-]{1,256}$/u.test(value))
    throw new Term2ApiError(503, 'Invalid interaction identity');
  return value;
}

function validateInteractionRequest(
  body: Omit<InteractionResolveRequest, 'interactionId'>,
): Omit<InteractionResolveRequest, 'interactionId'> {
  const input = body as unknown as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => !['revision', 'answer', 'rejectionReason', 'approvalAnswer'].includes(key)) ||
    !Number.isSafeInteger(input.revision) ||
    (input.revision as number) < 1 ||
    typeof input.answer !== 'string' ||
    input.answer.length > 16_384 ||
    /[\u0000-\u001f\u007f]/u.test(input.answer)
  )
    throw new Term2ApiError(400, 'Invalid interaction request');
  if (
    input.rejectionReason !== undefined &&
    (typeof input.rejectionReason !== 'string' ||
      input.rejectionReason.length > 2_048 ||
      /[\u0000-\u001f\u007f]/u.test(input.rejectionReason))
  )
    throw new Term2ApiError(400, 'Invalid interaction request');
  if (
    input.approvalAnswer !== undefined &&
    (typeof input.approvalAnswer !== 'string' ||
      input.approvalAnswer.length > 16_384 ||
      /[\u0000-\u001f\u007f]/u.test(input.approvalAnswer))
  )
    throw new Term2ApiError(400, 'Invalid interaction request');
  return {
    revision: input.revision as number,
    answer: input.answer,
    ...(input.rejectionReason === undefined ? {} : { rejectionReason: input.rejectionReason as string }),
    ...(input.approvalAnswer === undefined ? {} : { approvalAnswer: input.approvalAnswer as string }),
  };
}

const query = (limit: number, cursor?: string | null, workspaceId?: string | null) =>
  `?limit=${encodeURIComponent(String(limit))}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}${
    workspaceId ? `&workspaceId=${encodeURIComponent(id(workspaceId))}` : ''
  }`;

export const term2Client = {
  validateCandidate(absolutePath: string, signal?: AbortSignal) {
    return postJson(
      '/term2/workspace/candidates/validate',
      { absolutePath: validateAbsolutePath(absolutePath) },
      validateCandidate,
      signal,
    );
  },
  browseCandidate(candidateId: string, child?: string, signal?: AbortSignal) {
    const body = {
      candidateId: id(candidateId),
      ...(child === undefined ? {} : { child: id(child) }),
    };
    return postJson('/term2/workspace/candidates/browse', body, validateBrowse, signal);
  },
  selectCandidate(candidateId: string, access: 'read' | 'read_write', signal?: AbortSignal) {
    if (!['read', 'read_write'].includes(access)) throw new Term2ApiError(400, 'Invalid workspace access');
    return postJson(
      '/term2/workspace/candidates/select',
      { candidateId: id(candidateId), access },
      validateSelectedCandidate,
      signal,
    );
  },
  listModels(options?: { refresh?: boolean; provider?: string; signal?: AbortSignal }) {
    const query = [
      options?.refresh ? 'refresh=1' : '',
      options?.provider === undefined ? '' : `provider=${encodeURIComponent(options.provider)}`,
    ]
      .filter(Boolean)
      .join('&');
    return getJson(`/term2/models${query ? `?${query}` : ''}`, validateModels, options?.signal);
  },
  readSettings(signal?: AbortSignal) {
    return getJson('/term2/settings?includeDefaults=1', validateSettings, signal);
  },
  async writeSettings(
    input: { expectedRevision: string; changes: Array<{ key: string; value: unknown }> },
    signal?: AbortSignal,
  ) {
    if (
      typeof input.expectedRevision !== 'string' ||
      input.expectedRevision.length === 0 ||
      !Array.isArray(input.changes)
    )
      throw new Term2ApiError(400, 'Invalid settings change');
    const changes = input.changes.map((change) => {
      if (!change || typeof change.key !== 'string' || change.key.length === 0 || !jsonValue(change.value))
        throw new Term2ApiError(400, 'Invalid settings change');
      return { key: change.key, value: change.value };
    });
    try {
      return await putJson(
        '/term2/settings?includeDefaults=1',
        { expectedRevision: input.expectedRevision, changes },
        validateSettingsWrite,
        signal,
      );
    } catch (error) {
      if (error instanceof Term2ApiError && error.status === 409 && error.code === 'settings_conflict') {
        const details = (error.details && typeof error.details === 'object' ? error.details : {}) as Record<
          string,
          unknown
        >;
        const projection = details.projection;
        if (typeof details.currentRevision !== 'string' || projection === undefined)
          throw new Term2ApiError(503, 'Invalid settings conflict response');
        throw new SettingsConflictError(
          409,
          'Settings changed externally',
          details.currentRevision,
          validateSettings(projection),
        );
      }
      throw error;
    }
  },
  setCredential(credentialId: string, value: string, signal?: AbortSignal) {
    if (typeof value !== 'string' || value.length > 16_384 || /[\u0000\u007f]/u.test(value))
      throw new Term2ApiError(400, 'Invalid credential value');
    return postJson(
      `/term2/credentials/${encodeURIComponent(id(credentialId))}`,
      { value },
      validateCredentialOperation,
      signal,
    );
  },
  deleteCredential(credentialId: string, signal?: AbortSignal) {
    return deleteJson(
      `/term2/credentials/${encodeURIComponent(id(credentialId))}`,
      validateCredentialOperation,
      signal,
    );
  },
  oauthLogin(provider: string, request?: OAuthLoginRequest, signal?: AbortSignal) {
    return postJson(
      `/term2/oauth/${encodeURIComponent(id(provider))}/login`,
      request ?? {},
      validateOAuthResult,
      signal,
    );
  },
  oauthSelect(provider: string, accountId: string, signal?: AbortSignal) {
    return postJson(
      `/term2/oauth/${encodeURIComponent(id(provider))}/select`,
      { accountId: oauthAccountId(accountId) },
      validateOAuthResult,
      signal,
    );
  },
  oauthDelete(provider: string, accountId: string, signal?: AbortSignal) {
    return deleteJson(
      `/term2/oauth/${encodeURIComponent(id(provider))}/accounts/${encodeURIComponent(oauthAccountId(accountId))}`,
      validateOAuthResult,
      signal,
    );
  },
  /** Discovery is current state, never an interpretation of a command receipt. */
  readSessionConfig(sessionId: string, signal?: AbortSignal) {
    return postJson(`/term2/sessions/${encodeURIComponent(id(sessionId))}/config?format=${TERM2_WIRE_PROTOCOL}&include=defaultInstructionText`, {}, value => {
      const config = validateSessionConfigResponse(value);
      if (config.sessionId !== sessionId) throw new Term2ApiError(503, 'Configuration discovery session mismatch');
      return config;
    }, signal);
  },
  /** No automatic retry/re-key/rebase. Callers retain the original request until settled. */
  async updateSessionConfig(sessionId: string, update: SessionConfigUpdate, signal?: AbortSignal): Promise<AgentConfigureResultV2> {
    const path = `/term2/sessions/${encodeURIComponent(id(sessionId))}/config?format=${TERM2_WIRE_PROTOCOL}`;
    let value: unknown;
    try {
      const response = await httpClient.post<unknown>(path, update, { signal, skipAuth: true, skipRetry: true });
      value = response.data;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      // Native failures may carry the original receipt even on non-2xx HTTP.
      if (error instanceof HttpError && error.data?.schemaVersion === 2) value = error.data;
      else throw apiError(error);
    }
    try { return parseAgentConfigureResultV2(value, sessionId); }
    catch { throw new Term2ApiError(503, 'Invalid agent-wire-v2 configure response'); }
  },
  listWorkspaces(limit = 20, cursor?: string | null, signal?: AbortSignal) {
    return getJson(`/agent/workspaces${query(limit, cursor)}`, validateWorkspacePage, signal);
  },
  /** Removes a saved folder grant. Its chats no longer open. */
  removeWorkspace(workspaceId: string, signal?: AbortSignal) {
    return deleteJson(
      `/agent/workspaces/${encodeURIComponent(id(workspaceId))}`,
      (value) => {
        const input = object(value);
        if (input.removed !== true || input.workspaceId !== workspaceId)
          throw new Term2ApiError(503, 'Invalid agent response');
        return { workspaceId, closedSessions: Number(input.closedSessions) || 0 };
      },
      signal,
    );
  },
  /** Changes a saved folder's access. Chats started with the other access stop opening until it is changed back. */
  changeWorkspaceAccess(workspaceId: string, access: 'read' | 'read_write', signal?: AbortSignal) {
    if (!['read', 'read_write'].includes(access)) throw new Term2ApiError(400, 'Invalid workspace access');
    return putJson(
      `/agent/workspaces/${encodeURIComponent(id(workspaceId))}/access`,
      { access },
      (value) => {
        const workspace = validateWorkspace(object(value).workspace);
        if (workspace.workspaceId !== workspaceId) throw new Term2ApiError(503, 'Invalid agent response');
        return workspace;
      },
      signal,
    );
  },
  listSessions(limit = 20, cursor?: string | null, workspaceId?: string | null, signal?: AbortSignal) {
    return getJson(`/agent/sessions${query(limit, cursor, workspaceId)}`, validateSessionPage, signal);
  },
  previewAssistantInstructions(
    workspaceId: string,
    request: AssistantInstructionsPreviewRequest,
    signal?: AbortSignal,
  ) {
    if (!isAssistantInstructionsPreviewRequest(request))
      throw new Term2ApiError(400, 'Invalid assistant-instructions preview request');
    return postJson(
      `/agent/workspaces/${encodeURIComponent(id(workspaceId))}/assistant-instructions/preview`,
      request,
      validateAssistantInstructionsPreview,
      signal,
    );
  },
  createSession(
    workspaceId: string,
    options: { assistantInstructions?: AssistantInstructions; initialToolToggles?: SessionToolToggles } = {},
    signal?: AbortSignal,
  ) {
    if (options.assistantInstructions !== undefined && !isAssistantInstructions(options.assistantInstructions))
      throw new Term2ApiError(400, 'Invalid assistant instructions');
    return postJson('/agent/sessions', { workspaceId, ...options }, validateSession, signal);
  },
  submitMessage(
    sessionId: string,
    text: string,
    clientRequestId: string,
    signalOrOptions?: AbortSignal | MessageSubmitOptions,
    maybeSignal?: AbortSignal,
  ) {
    const isSignal = signalOrOptions instanceof AbortSignal;
    const options = isSignal ? undefined : signalOrOptions;
    const signal = isSignal ? signalOrOptions : maybeSignal;
    const payload: Record<string, unknown> = { text, clientRequestId };
    if (options?.delivery) payload.delivery = options.delivery;
    if (options?.expectedSteerTurnId) payload.expectedSteerTurnId = options.expectedSteerTurnId;
    if (options?.skill) payload.skill = options.skill;
    if (options?.attachments && options.attachments.length > 0) payload.attachments = options.attachments;
    return postJson(
      `/agent/sessions/${encodeURIComponent(sessionId)}/messages`,
      payload,
      validateMessage,
      signal,
    );
  },
  listProviderPresets(signal?: AbortSignal) {
    return getJson(
      '/term2/providers/presets',
      (value): { presets: ProviderPresetEntry[]; types: string[] } => {
        const input = object(value);
        const presets = Array.isArray(input.presets) ? (input.presets as ProviderPresetEntry[]) : [];
        const types = Array.isArray(input.types) ? (input.types as string[]) : [];
        return { presets, types };
      },
      signal,
    );
  },
  writeProvider(input: ProviderWriteInput, signal?: AbortSignal) {
    return postJson(
      '/term2/providers',
      input,
      (value): { ok: boolean; error?: string; fieldErrors?: Record<string, string> } => {
        const record = object(value);
        return {
          ok: record.ok === true,
          ...(typeof record.error === 'string' ? { error: record.error } : {}),
          ...(record.fieldErrors && typeof record.fieldErrors === 'object'
            ? { fieldErrors: record.fieldErrors as Record<string, string> }
            : {}),
        };
      },
      signal,
    );
  },
  deleteProvider(providerId: string, signal?: AbortSignal) {
    return deleteJson(
      `/term2/providers/${encodeURIComponent(providerId)}`,
      (value): { ok: boolean } => ({ ok: object(value).ok === true }),
      signal,
    );
  },
  exportProviders(password: string, signal?: AbortSignal) {
    return postJson('/term2/providers/export', { password }, validateProviderExportResponse, signal);
  },
  importProviders(input: { bundle: string; password: string; overwrite?: boolean }, signal?: AbortSignal) {
    return postJson('/term2/providers/import', input, validateProviderImportResponse, signal);
  },
  listSkills(workspaceId?: string, signal?: AbortSignal) {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(id(workspaceId))}` : '';
    return getJson(
      `/term2/skills${query}`,
      (value): { skills: SkillSummary[] } => {
        const input = object(value);
        return { skills: Array.isArray(input.skills) ? (input.skills as SkillSummary[]) : [] };
      },
      signal,
    );
  },
  listRewindTargets(sessionId: string, signal?: AbortSignal) {
    return getJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/rewind-targets`,
      (value): { targets: RewindTargetSummary[] } => {
        const input = object(value);
        const raw = Array.isArray(input.targets) ? input.targets : [];
        const targets: RewindTargetSummary[] = [];
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const targetId = typeof r.targetId === 'string' ? r.targetId : typeof r.id === 'string' ? r.id : '';
          if (!targetId) continue;
          targets.push({
            targetId,
            messageId: typeof r.messageId === 'string' ? r.messageId : targetId,
            ...(typeof r.turnId === 'string' ? { turnId: r.turnId } : {}),
            text:
              typeof r.label === 'string'
                ? r.label
                : typeof r.text === 'string'
                  ? r.text
                  : typeof r.prompt === 'string'
                    ? r.prompt
                    : '',
            discardedTurns: typeof r.discardedTurns === 'number' ? r.discardedTurns : 0,
            discardedMessages: typeof r.discardedMessages === 'number' ? r.discardedMessages : 0,
            ...(typeof r.imageCount === 'number' ? { imageCount: r.imageCount } : {}),
            ...(Array.isArray(r.editedFiles) ? { editedFiles: r.editedFiles.filter((f): f is string => typeof f === 'string') } : {}),
            ...(Array.isArray(r.affectedFiles) ? { affectedFiles: r.affectedFiles.filter((f): f is string => typeof f === 'string') } : {}),
          });
        }
        return { targets };
      },
      signal,
    );
  },
  rewindSession(
    sessionId: string,
    body: { targetId: string; clientRequestId: string; expectedRevision?: string },
    signal?: AbortSignal,
  ) {
    return postJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/rewind`,
      body,
      (value) => object(value),
      signal,
    );
  },
  async editRetry(sessionId: string, body: EditRetryRequest): Promise<
    { kind: 'retried' } | { kind: 'pending' } | { kind: 'failed'; message: string }
  > {
    let value: unknown;
    try {
      value = (await httpClient.post<unknown>(`/agent/sessions/${encodeURIComponent(id(sessionId))}/edit-retry`, body,
        { skipAuth: true, skipRetry: true })).data;
    } catch (error) {
      if (!(error instanceof HttpError)) throw apiError(error);
      value = error.data;
    }
    const result = object(value);
    const receipt = object(result.receipt);
    const request = object(receipt.request);
    if (request.commandId !== body.clientRequestId || object(request.operation).kind !== 'edit_retry')
      throw new Term2ApiError(503, 'Invalid edit receipt');
    if (receipt.outcome === undefined && result.kind === 'command_pending') return { kind: 'pending' };
    const outcome = object(receipt.outcome);
    if (outcome.kind === 'retried' && typeof outcome.turnId === 'string' && result.ok === true) return { kind: 'retried' };
    if (outcome.kind === 'rejected' && typeof outcome.message === 'string') return { kind: 'failed', message: outcome.message };
    if (outcome.kind === 'interrupted') return { kind: 'failed', message: 'The edit was interrupted. Review the retained history and saved edit before dismissing it; it will not be replayed automatically.' };
    throw new Term2ApiError(503, 'Invalid edit receipt');
  },
  manageQueue(sessionId: string, body: QueueManageAction, signal?: AbortSignal) {
    return postJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/queue`,
      body,
      (value): { ok: boolean } => ({ ok: object(value).ok === true }),
      signal,
    );
  },
  controlTask(sessionId: string, body: TaskControlAction, signal?: AbortSignal) {
    return postJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/tasks`,
      body,
      (value): { ok: boolean; drain?: string } => {
        const input = object(value);
        // drain_notifications answers with the Session's typed outcome: started, duplicate, empty or busy.
        const result = input.result && typeof input.result === 'object' ? (input.result as Record<string, unknown>) : {};
        const drain = result.result && typeof result.result === 'object' ? (result.result as Record<string, unknown>).kind : undefined;
        return { ok: input.ok === true, ...(typeof drain === 'string' ? { drain } : {}) };
      },
      signal,
    );
  },
  listSessionFiles(sessionId: string, signal?: AbortSignal) {
    return getJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/files`,
      (value): { entries: WorkspaceFileEntry[]; truncated: boolean } => {
        const input = object(value);
        return {
          entries: Array.isArray(input.entries) ? (input.entries as WorkspaceFileEntry[]) : [],
          truncated: input.truncated === true,
        };
      },
      signal,
    );
  },
  readSessionFile(sessionId: string, filePath: string, signal?: AbortSignal): Promise<SessionFileContent> {
    return getJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/file?path=${encodeURIComponent(filePath)}`,
      (value) => parseSessionFileContent(value, filePath),
      signal,
    );
  },
  listWorkspaceFiles(workspaceId: string, signal?: AbortSignal) {
    return getJson(
      `/agent/workspaces/${encodeURIComponent(id(workspaceId))}/files`,
      (value): { entries: WorkspaceFileEntry[]; truncated: boolean } => {
        const input = object(value);
        return {
          entries: Array.isArray(input.entries) ? (input.entries as WorkspaceFileEntry[]) : [],
          truncated: input.truncated === true,
        };
      },
      signal,
    );
  },
  readSessionQuota(sessionId: string, signal?: AbortSignal) {
    return getJson(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/quota`,
      (value): SessionQuota => {
        const input = object(value);
        const windows = input.windows && typeof input.windows === 'object' ? (input.windows as Record<string, unknown>) : {};
        const window = (entry: unknown): SubscriptionQuotaWindow | null => {
          if (!entry || typeof entry !== 'object') return null;
          const { usedPercent, resetAt } = entry as Record<string, unknown>;
          return typeof usedPercent === 'number' && Number.isFinite(usedPercent) && typeof resetAt === 'number' && Number.isFinite(resetAt)
            ? { usedPercent, resetAt }
            : null;
        };
        return {
          provider: typeof input.provider === 'string' ? input.provider : '',
          subscription: input.subscription === true,
          windows: { fiveHour: window(windows.fiveHour), weekly: window(windows.weekly) },
        };
      },
      signal,
    );
  },
  commands(sessionId: string, commandId: Term2CommandId, clientRequestId: string, signal?: AbortSignal, executionId?: string, expectedRevision?: string) {
    if (!(TERM2_COMMAND_IDS as readonly string[]).includes(commandId)) throw new Term2ApiError(400, 'Invalid command');
    if (typeof clientRequestId !== 'string' || !OPAQUE_ID.test(clientRequestId))
      throw new Term2ApiError(400, 'Invalid command request');
    return postJson(
      `/agent/sessions/${encodeURIComponent(sessionId)}/commands`,
      { commandId, clientRequestId, executionId, expectedRevision },
      validateCommand,
      signal,
    );
  },
  abort(
    sessionId: string,
    turnId: string,
    signal?: AbortSignal,
    options?: { discardQueue?: boolean; returnSteers?: boolean },
  ) {
    return postJson(
      `/agent/sessions/${encodeURIComponent(sessionId)}/abort`,
      { turnId, ...options },
      validateAbort,
      signal,
    );
  },
  async resolveInteraction(
    sessionId: string,
    interactionId: string,
    body: Omit<InteractionResolveRequest, 'interactionId'>,
    signal?: AbortSignal,
  ) {
    return postJson(
      `/agent/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(interactionId)}`,
      validateInteractionRequest(body),
      validateInteraction,
      signal,
    );
  },
  /**
   * The session's direct-wire-v2 stream (native events, one frame per publication). With no cursor the first
   * frame is the current snapshot, which is how a page loads; with `after` it is the accepted tail after it.
   */
  async openDirectEvents(sessionId: string, after: number | null, signal?: AbortSignal): Promise<HttpResponse<Response>> {
    try {
      const cursor = after !== null && after > 0 ? String(after) : null;
      return await httpClient.get<Response>(
        `/agent/sessions/${encodeURIComponent(id(sessionId))}/events?format=direct-wire-v2&taskText=delta&images=ref&history=deferred${cursor ? `&after=${cursor}` : ''}`,
        {
          signal,
          skipAuth: true,
          skipRetry: true,
          headers: { Accept: 'text/event-stream', ...(cursor ? { 'Last-Event-ID': cursor } : {}) },
        },
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      throw apiError(error);
    }
  },
  /** Fetch deferred rolled-over transcript segments when the user expands "Show earlier context". */
  async getSessionHistory(sessionId: string, signal?: AbortSignal): Promise<{ previousSegments: readonly unknown[] }> {
    const response = await httpClient.get<{ previousSegments: readonly unknown[] }>(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/history`,
      { signal, skipAuth: true },
    );
    return response.data;
  },
  /** Fetch one deferred subagent branch transcript when the user opens that task. */
  async getSessionBranch(sessionId: string, taskId: string, signal?: AbortSignal): Promise<{ branch: unknown | null }> {
    const response = await httpClient.get<{ branch: unknown | null }>(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/branches/${encodeURIComponent(id(taskId))}`,
      { signal, skipAuth: true },
    );
    return response.data;
  },
  /** Live session-list stream (snapshot + incremental upsert/remove) for the sidebar. */
  async openSessionListEvents(
    options?: { workspaceId?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<HttpResponse<Response>> {
    try {
      const params = new URLSearchParams();
      if (options?.workspaceId) params.set('workspaceId', id(options.workspaceId));
      if (options?.limit !== undefined) params.set('limit', String(options.limit));
      const query = params.size > 0 ? `?${params.toString()}` : '';
      return await httpClient.get<Response>(`/agent/sessions/events${query}`, {
        signal,
        skipAuth: true,
        skipRetry: true,
        headers: { Accept: 'text/event-stream' },
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      throw apiError(error);
    }
  },
  setGoal(
    sessionId: string,
    body: { action: 'set'; text: string; successCriteria?: string } | { action: 'achieved' | 'abandon' | 'clear' | 'accept_proposal' },
  ): Promise<{ ok: true }> {
    return postJson(`/agent/sessions/${encodeURIComponent(id(sessionId))}/goal`, body, () => ({ ok: true as const }));
  },
  listSshHosts(signal?: AbortSignal) {
    return getJson(
      '/agent/workspaces/ssh-hosts',
      (value): { hosts: import('../term2/types').SshHostAlias[] } => {
        const input = object(value);
        return { hosts: Array.isArray(input.hosts) ? (input.hosts as import('../term2/types').SshHostAlias[]) : [] };
      },
      signal,
    );
  },
  addSshWorkspace(
    body: { target: string; port?: number; directory?: string; access: 'read' | 'read_write' },
    signal?: AbortSignal,
  ): Promise<WorkspacePage['workspaces'][number]> {
    return postJson('/agent/workspaces/ssh', body, (value) => validateWorkspace(object(value).workspace), signal);
  },
};

export { apiError };
