import { isExecutionId } from '../shared/types/execution-id.js';
/** Gateway-compatible ingress validation, independent of all runtime/session persistence. */
import type { CommandBody } from './server-contracts.js';
import { ServerHttpError } from './server-errors.js';
import { webSettingValue } from '../config/settings/web-settings-policy.js';
import {
  isAssistantInstructions,
  isAssistantInstructionsPreviewRequest,
  type AssistantInstructions,
  type AssistantInstructionsPreviewRequest,
} from '../shared/contracts/assistant-instructions.js';
import { isToolToggleKey, isToolToggles, type ToolToggleKey } from '../config/tool-toggles.js';
export function hasDeferredModelSelectionField(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body as Record<string, unknown>).some((key) => ['model', 'reasoningEffort', 'mode'].includes(key));
}

export function isSessionCreateBody(
  body: unknown,
  workspaceId: string | undefined,
): body is {
  workspaceId: string;
  freshDesk?: true;
  assistantInstructions?: AssistantInstructions;
  initialToolToggles?: Partial<Record<ToolToggleKey, boolean>>;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) => !['workspaceId', 'assistantInstructions', 'initialToolToggles', 'freshDesk'].includes(key),
    )
  )
    return false;
  return (
    typeof value.workspaceId === 'string' &&
    value.workspaceId === workspaceId &&
    (value.freshDesk === undefined || (workspaceId === 'desk' && value.freshDesk === true)) &&
    (value.assistantInstructions === undefined || isAssistantInstructions(value.assistantInstructions)) &&
    (value.initialToolToggles === undefined || isToolToggles(value.initialToolToggles))
  );
}

export function isAssistantInstructionsPreviewBody(body: unknown): body is AssistantInstructionsPreviewRequest {
  return isAssistantInstructionsPreviewRequest(body) && Object.keys(body.toolToggles ?? {}).every(isToolToggleKey);
}

export function isWorkspaceCandidateValidateBody(body: unknown): body is { absolutePath: string } {
  return (
    !!body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body as Record<string, unknown>).length === 1 &&
    typeof (body as Record<string, unknown>).absolutePath === 'string'
  );
}

export function isWorkspaceCandidateBrowseBody(body: unknown): body is { candidateId: string; child?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => key === 'candidateId' || key === 'child') &&
    isOpaqueId(value.candidateId) &&
    (value.child === undefined || isOpaqueId(value.child))
  );
}

export function isWorkspaceCandidateSelectBody(body: unknown): body is {
  candidateId: string;
  access: 'read' | 'read_write';
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return (
    Object.keys(value).length === 2 &&
    Object.keys(value).every((key) => key === 'candidateId' || key === 'access') &&
    isOpaqueId(value.candidateId) &&
    (value.access === 'read' || value.access === 'read_write')
  );
}

export function isWorkspaceAccessBody(body: unknown): body is { access: 'read' | 'read_write' } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return Object.keys(value).length === 1 && (value.access === 'read' || value.access === 'read_write');
}

export function isWorkspaceSshAddBody(body: unknown): body is {
  target: string;
  port?: number;
  directory?: string;
  access: 'read' | 'read_write';
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  if (!Object.keys(v).every((k) => ['target', 'port', 'directory', 'access'].includes(k))) return false;
  if (typeof v.target !== 'string' || !v.target.trim() || v.target.length > 256 || /[\0\s]/.test(v.target.trim()))
    return false;
  if (v.port !== undefined && (typeof v.port !== 'number' || !Number.isInteger(v.port) || v.port < 1 || v.port > 65535))
    return false;
  if (
    v.directory !== undefined &&
    (typeof v.directory !== 'string' || v.directory.length > 1024 || v.directory.includes('\0'))
  )
    return false;
  return v.access === 'read' || v.access === 'read_write';
}

export function isSettingsWriteBody(
  body: unknown,
): body is { expectedRevision: string; changes: Array<{ key: string; value: unknown }> } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  if (typeof value.expectedRevision !== 'string' || !Array.isArray(value.changes) || value.changes.length > 100)
    return false;
  return value.changes.every((change) => {
    if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
    const item = change as Record<string, unknown>;
    return (
      Object.keys(item).length === 2 &&
      typeof item.key === 'string' &&
      Object.prototype.hasOwnProperty.call(item, 'value') &&
      isSafeSettingsValue(item.value)
    );
  });
}

export function isPairingRegisterBody(body: unknown): body is { publicKeyPem: string; otp: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return (
    Object.keys(value).length === 2 &&
    typeof value.publicKeyPem === 'string' &&
    value.publicKeyPem.length > 0 &&
    value.publicKeyPem.length <= 16_384 &&
    typeof value.otp === 'string' &&
    /^\d{6}$/.test(value.otp)
  );
}

/** The settings policy owns which value shapes a web write may carry. */
function isSafeSettingsValue(value: unknown): boolean {
  return webSettingValue(value) !== undefined;
}

export function isCredentialWriteBody(body: unknown): body is { value: string } {
  return (
    !!body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body as Record<string, unknown>).length === 1 &&
    typeof (body as Record<string, unknown>).value === 'string' &&
    ((body as Record<string, unknown>).value as string).length > 0
  );
}

export function isOAuthSelectBody(body: unknown): body is { accountId: string } {
  return (
    !!body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body as Record<string, unknown>).length === 1 &&
    isOAuthAccountId((body as Record<string, unknown>).accountId)
  );
}

export function isOAuthLoginBody(
  body: unknown,
): body is Record<string, never> | import('./server-contracts.js').OAuthLoginRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length === 0) return true;
  if (value.action === 'start') return keys.length === 1;
  if (value.action === 'status') return keys.length === 2 && isOpaqueId(value.loginId);
  if (value.action === 'cancel') {
    if (keys.length === 1) return true;
    return keys.length === 2 && isOpaqueId(value.loginId);
  }
  if (value.action === 'complete') {
    return (
      keys.length === 3 &&
      isOpaqueId(value.loginId) &&
      typeof value.callbackInput === 'string' &&
      value.callbackInput.length > 0 &&
      value.callbackInput.length <= 4096
    );
  }
  return false;
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

/** OAuth account ids are stored provider claim values (for example `google-oauth2|123`), not term2 opaque ids. */
export function isOAuthAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isTurnBody(body: unknown): body is { turnId: string; discardQueue?: boolean; returnSteers?: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  if (!Object.keys(v).every((k) => k === 'turnId' || k === 'discardQueue' || k === 'returnSteers')) return false;
  if (!isOpaqueId(v.turnId)) return false;
  if (v.discardQueue !== undefined && typeof v.discardQueue !== 'boolean') return false;
  if (v.returnSteers !== undefined && typeof v.returnSteers !== 'boolean') return false;
  if (v.returnSteers === true && v.discardQueue !== false) return false;
  return true;
}

export function isCommandBody(body: unknown): body is CommandBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  if (
    !Object.keys(value).every((key) =>
      ['commandId', 'clientRequestId', 'admission', 'expectedRevision', 'executionId'].includes(key),
    )
  )
    return false;
  if (value.executionId !== undefined && (value.commandId !== 'retry-tool' || !isExecutionId(value.executionId)))
    return false;
  return (
    (value.admission === undefined || value.admission === 'idle') &&
    (value.expectedRevision === undefined ||
      (typeof value.expectedRevision === 'string' && value.expectedRevision.length > 0)) &&
    typeof value.commandId === 'string' &&
    value.commandId.length > 0 &&
    value.commandId.length <= 256 &&
    isOpaqueId(value.clientRequestId)
  );
}

type InteractionResolveRequest = {
  revision: number;
  answer: string;
  rejectionReason?: string;
  approvalAnswer?: string;
};

export function isInteractionResolveRequest(body: unknown): body is InteractionResolveRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => ['revision', 'answer', 'rejectionReason', 'approvalAnswer'].includes(key)) &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 1 &&
    typeof value.answer === 'string' &&
    value.answer.length <= 16_384 &&
    (value.rejectionReason === undefined || typeof value.rejectionReason === 'string') &&
    (value.approvalAnswer === undefined || typeof value.approvalAnswer === 'string')
  );
}

export function parseQueryLimit(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^[0-9]{1,3}$/.test(value)) throw new ServerHttpError(400, 'invalid_cursor', 'limit is invalid');
  return Number(value);
}

export function parseEventCursor(value: string | null): { value: number | null; error?: 'cursor_invalid' } {
  if (value === null) return { value: null };
  if (!/^(?:0|[1-9][0-9]{0,14})$/.test(value)) return { value: null, error: 'cursor_invalid' };
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? { value: parsed } : { value: null, error: 'cursor_invalid' };
}

export function isMcpLoginBody(body: unknown): body is { handoffUrl?: true; joinHandoff?: boolean } {
  if (body === undefined) return true;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.some((key) => !['handoffUrl', 'joinHandoff'].includes(key))) return false;
  if (value.handoffUrl !== undefined && value.handoffUrl !== true) return false;
  if (value.joinHandoff !== undefined && typeof value.joinHandoff !== 'boolean') return false;
  return true;
}

export function isMcpWriteBody(
  body: unknown,
): body is import('../shared/contracts/mcp-server-contracts.js').McpServerWrite {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  const allowed = new Set([
    'name',
    'create',
    'type',
    'command',
    'args',
    'cwd',
    'url',
    'clientId',
    'clientMetadataUrl',
    'redirectPorts',
    'env',
    'headers',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  if (typeof value.name !== 'string' || !/^[A-Za-z0-9_.-]{1,256}$/u.test(value.name)) return false;
  if (value.create !== undefined && typeof value.create !== 'boolean') return false;
  if (value.type !== undefined && !['stdio', 'http', 'sse'].includes(String(value.type))) return false;
  for (const key of ['command', 'cwd', 'url', 'clientId', 'clientMetadataUrl']) {
    if (
      value[key] !== undefined &&
      value[key] !== null &&
      (typeof value[key] !== 'string' || value[key].length > 16_384)
    )
      return false;
  }
  if (
    value.args !== undefined &&
    value.args !== null &&
    (!Array.isArray(value.args) || value.args.length > 256 || value.args.some((arg) => typeof arg !== 'string'))
  )
    return false;
  if (
    value.redirectPorts !== undefined &&
    value.redirectPorts !== null &&
    (!Array.isArray(value.redirectPorts) ||
      value.redirectPorts.length > 32 ||
      value.redirectPorts.some(
        (port) => typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535,
      ))
  )
    return false;
  for (const key of ['env', 'headers']) {
    const map = value[key];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length > 128) return false;
    for (const [name, entry] of Object.entries(map)) {
      if (name.length === 0 || name.length > 256 || (key === 'env' && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)))
        return false;
      if (entry !== null && (typeof entry !== 'string' || entry.length > 16_384)) return false;
    }
  }
  return true;
}

export function isProviderWriteBody(body: unknown): body is import('./server-contracts.js').ProviderWriteInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  if (v.action === 'toggle') {
    return (
      Object.keys(v).every((k) => ['action', 'id', 'disabled'].includes(k)) &&
      typeof v.id === 'string' &&
      v.id.length > 0 &&
      v.id.length <= 256 &&
      typeof v.disabled === 'boolean'
    );
  }
  if (v.action === 'save') {
    const validTypes = ['openai', 'openai-compatible', 'llama.cpp', 'anthropic', 'google', 'opencode'];
    return (
      Object.keys(v).every((k) =>
        ['action', 'originalId', 'name', 'type', 'baseUrl', 'apiKey', 'keepApiKey', 'keepBaseUrl'].includes(k),
      ) &&
      typeof v.name === 'string' &&
      v.name.trim().length > 0 &&
      v.name.length <= 256 &&
      typeof v.type === 'string' &&
      validTypes.includes(v.type) &&
      (v.originalId === undefined ||
        v.originalId === null ||
        (typeof v.originalId === 'string' && v.originalId.length <= 256)) &&
      (v.baseUrl === undefined || (typeof v.baseUrl === 'string' && v.baseUrl.length <= 2048)) &&
      (v.apiKey === undefined || (typeof v.apiKey === 'string' && v.apiKey.length <= 16_384)) &&
      (v.keepApiKey === undefined || typeof v.keepApiKey === 'boolean') &&
      (v.keepBaseUrl === undefined || typeof v.keepBaseUrl === 'boolean')
    );
  }
  return false;
}

export function isRewindBody(
  body: unknown,
): body is { targetId: string; clientRequestId: string; expectedRevision?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  return (
    Object.keys(v).every((k) => ['targetId', 'clientRequestId', 'expectedRevision'].includes(k)) &&
    typeof v.targetId === 'string' &&
    v.targetId.length > 0 &&
    v.targetId.length <= 256 &&
    isOpaqueId(v.clientRequestId) &&
    (v.expectedRevision === undefined || (typeof v.expectedRevision === 'string' && v.expectedRevision.length > 0))
  );
}

/** A keyed edit uses the same bounded web image shape as message submission. */
export function editRetryBody(body: unknown): {
  targetId: string;
  clientRequestId: string;
  expectedRevision?: string;
  text: string;
  attachments?: Array<{ type: 'image'; mediaType: string; data: string }>;
} | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const v = body as Record<string, unknown>;
  if (
    !Object.keys(v).every((k) => ['targetId', 'clientRequestId', 'expectedRevision', 'text', 'attachments'].includes(k))
  )
    return null;
  if (
    typeof v.targetId !== 'string' ||
    !v.targetId.length ||
    v.targetId.length > 256 ||
    !isOpaqueId(v.clientRequestId) ||
    typeof v.text !== 'string' ||
    v.text.length > 128_000 ||
    (v.expectedRevision !== undefined && (typeof v.expectedRevision !== 'string' || !v.expectedRevision.length)) ||
    (v.attachments !== undefined && !isImageAttachments(v.attachments)) ||
    (!v.text.trim().length && v.attachments === undefined)
  )
    return null;
  return {
    targetId: v.targetId,
    clientRequestId: v.clientRequestId,
    text: v.text,
    ...(typeof v.expectedRevision === 'string' ? { expectedRevision: v.expectedRevision } : {}),
    ...(Array.isArray(v.attachments)
      ? { attachments: v.attachments as Array<{ type: 'image'; mediaType: string; data: string }> }
      : {}),
  };
}

export function isQueueBody(body: unknown): body is { expectedQueueRevision?: number } & (
  | {
      action: 'edit';
      messageId: string;
      text: string;
      attachments?: Array<{ type: 'image'; mediaType: string; data: string }>;
    }
  | { action: 'retract'; messageId: string }
  | { action: 'resume' }
  | { action: 'discard' }
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  const revision = v.expectedQueueRevision;
  if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0))
    return false;
  const keys = Object.keys(v).filter((key) => key !== 'expectedQueueRevision');
  if (v.action === 'resume' || v.action === 'discard') return keys.length === 1;
  if (v.action === 'retract') {
    return keys.every((k) => k === 'action' || k === 'messageId') && isOpaqueId(v.messageId);
  }
  if (v.action === 'edit') {
    const hasAttachments = v.attachments !== undefined;
    if (hasAttachments && !isImageAttachments(v.attachments)) return false;
    return (
      keys.every((k) => ['action', 'messageId', 'text', 'attachments'].includes(k)) &&
      isOpaqueId(v.messageId) &&
      typeof v.text === 'string' &&
      (v.text.trim().length > 0 || hasAttachments) &&
      v.text.length <= 128_000
    );
  }
  return false;
}

export function isTaskControlBody(
  body: unknown,
): body is
  | { action: 'cancel' | 'check_in' | 'foreground' | 'background'; taskId: string }
  | { action: 'drain_notifications'; clientRequestId: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  if (v.action === 'drain_notifications') {
    return Object.keys(v).every((k) => k === 'action' || k === 'clientRequestId') && isOpaqueId(v.clientRequestId);
  }
  return (
    Object.keys(v).every((k) => k === 'action' || k === 'taskId') &&
    ['cancel', 'check_in', 'foreground', 'background'].includes(String(v.action)) &&
    typeof v.taskId === 'string' &&
    v.taskId.length > 0 &&
    v.taskId.length <= 256
  );
}

/**
 * A submitted message the route may turn into a `submit` command. Unknown keys,
 * an oversized body, a non-opaque id, a bad delivery or skill, or text with no
 * attachment are refused here so the route does not re-decide them. Non-direct
 * clients may attach only the images `isImageAttachments` already accepts.
 */
export function directMessage(
  body: unknown,
  direct: boolean,
): {
  text: string;
  clientRequestId: string;
  attachments?: unknown;
  delivery?: unknown;
  expectedSteerTurnId?: string;
  skill?: string;
} | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  const allowed = ['text', 'clientRequestId', 'attachments', 'delivery', 'expectedSteerTurnId', 'skill'];
  if (
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    typeof value.text !== 'string' ||
    value.text.length > 128_000 ||
    !isOpaqueId(value.clientRequestId)
  )
    return null;
  if (!direct && value.attachments !== undefined && !isImageAttachments(value.attachments)) return null;
  if (
    value.delivery !== undefined &&
    (typeof value.delivery !== 'string' || !['auto', 'steer', 'follow_up', 'reject_if_busy'].includes(value.delivery))
  )
    return null;
  if (value.expectedSteerTurnId !== undefined && !isOpaqueId(value.expectedSteerTurnId)) return null;
  if (value.skill !== undefined && (typeof value.skill !== 'string' || !value.skill.trim() || value.skill.length > 128))
    return null;
  if (!value.text.length && (!Array.isArray(value.attachments) || !value.attachments.length)) return null;
  return {
    text: value.text,
    clientRequestId: value.clientRequestId,
    ...(value.attachments !== undefined ? { attachments: value.attachments } : {}),
    ...(value.delivery !== undefined ? { delivery: value.delivery } : {}),
    ...(typeof value.expectedSteerTurnId === 'string' ? { expectedSteerTurnId: value.expectedSteerTurnId } : {}),
    ...(typeof value.skill === 'string' ? { skill: value.skill.trim() } : {}),
  };
}

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
function isImageAttachments(value: unknown): value is Array<{ type: 'image'; mediaType: string; data: string }> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return false;
  return value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const v = item as Record<string, unknown>;
    return (
      Object.keys(v).every((k) => k === 'type' || k === 'mediaType' || k === 'data') &&
      v.type === 'image' &&
      typeof v.mediaType === 'string' &&
      IMAGE_MEDIA_TYPES.has(v.mediaType) &&
      typeof v.data === 'string' &&
      v.data.length > 0 &&
      v.data.length <= 7_000_000 &&
      /^[A-Za-z0-9+/=]+$/.test(v.data)
    );
  });
}

export function parseGoalBody(body: unknown): import('./server-contracts.js').ServerGoalAction | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const v = body as Record<string, unknown>;
  if (v.action === 'set') {
    if (
      typeof v.text !== 'string' ||
      !v.text.trim() ||
      v.text.length > 4_000 ||
      (v.successCriteria !== undefined && (typeof v.successCriteria !== 'string' || v.successCriteria.length > 4_000))
    )
      return null;
    return {
      action: 'set',
      text: v.text.trim(),
      ...(typeof v.successCriteria === 'string' && v.successCriteria.trim()
        ? { successCriteria: v.successCriteria.trim() }
        : {}),
    };
  }
  if (v.action === 'achieved' || v.action === 'abandon' || v.action === 'clear' || v.action === 'accept_proposal') {
    return { action: v.action };
  }
  return null;
}

export function isProviderExportBody(body: unknown): body is { password: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  return (
    Object.keys(v).length === 1 && typeof v.password === 'string' && v.password.length > 0 && v.password.length <= 1024
  );
}

export function isProviderImportBody(body: unknown): body is { bundle: string; password: string; overwrite?: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const v = body as Record<string, unknown>;
  if (!Object.keys(v).every((k) => k === 'bundle' || k === 'password' || k === 'overwrite')) return false;
  if (typeof v.bundle !== 'string' || v.bundle.trim().length === 0 || v.bundle.length > 262_144) return false;
  if (typeof v.password !== 'string' || v.password.length === 0 || v.password.length > 1024) return false;
  if (v.overwrite !== undefined && typeof v.overwrite !== 'boolean') return false;
  return true;
}
