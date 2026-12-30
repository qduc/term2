import { NextResponse } from 'next/server';
import { Term2GatewayError, OPAQUE_ID, type Term2GatewayClient } from './term2-gateway-client.js';
import { LOCAL_OWNER_USER_ID } from './gateway-config.js';
import { rememberSessionBindings } from './session-bindings.js';
import { assertLocalStateChangingRequest } from './request-guards';
import { RequestValidationError } from './request-validation';

export const rpc = {
  workspaces: '/private/agent/v1/workspaces',
  workspaceFiles: (workspaceId: string) => `/private/agent/v1/workspaces/${workspaceId}/files`,
  assistantInstructionsPreview: (workspaceId: string) =>
    `/private/agent/v1/workspaces/${workspaceId}/assistant-instructions/preview`,
  workspace: (workspaceId: string) => `/private/agent/v1/workspaces/${workspaceId}`,
  workspaceAccess: (workspaceId: string) => `/private/agent/v1/workspaces/${workspaceId}/access`,
  candidatesValidate: '/private/agent/v1/workspace/candidates/validate',
  candidatesBrowse: '/private/agent/v1/workspace/candidates/browse',
  candidatesSelect: '/private/agent/v1/workspace/candidates/select',
  workspaceSshHosts: '/private/agent/v1/workspaces/ssh-hosts',
  workspaceSshAdd: '/private/agent/v1/workspaces/ssh',
  models: '/private/agent/v1/models',
  settings: '/private/agent/v1/settings',
  providerPresets: '/private/agent/v1/providers/presets',
  providerExport: '/private/agent/v1/providers/export',
  providerImport: '/private/agent/v1/providers/import',
  providers: '/private/agent/v1/providers',
  mcp: '/private/agent/v1/mcp',
  mcpServer: (serverName: string) => `/private/agent/v1/mcp/servers/${encodeURIComponent(serverName)}`,
  mcpLogin: (serverName: string) => `/private/agent/v1/mcp/servers/${encodeURIComponent(serverName)}/login`,
  providerDelete: (providerId: string) => `/private/agent/v1/providers/${providerId}`,
  skills: '/private/agent/v1/skills',
  sessions: '/private/agent/v1/sessions',
  sessionListEvents: '/private/agent/v1/sessions/events',
  session: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}`,
  deleteSession: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/delete`,
  messages: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/messages`,
  commands: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/commands`,
  abort: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/abort`,
  rewindTargets: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/rewind-targets`,
  rewind: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/rewind`,
  editRetry: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/edit-retry`,
  conversationEditor: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/conversation-editor`,
  queue: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/queue`,
  tasks: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/tasks`,
  files: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/files`,
  file: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/file`,
  image: (sessionId: string, ref: string) => `/private/agent/v1/sessions/${sessionId}/images/${ref}`,
  quota: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/quota`,
  history: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/history`,
  branch: (sessionId: string, taskId: string) => `/private/agent/v1/sessions/${sessionId}/branches/${taskId}`,
  goal: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/goal`,
  interactions: (sessionId: string, interactionId: string) =>
    `/private/agent/v1/sessions/${sessionId}/interactions/${interactionId}`,
  sessionConfig: (sessionId: string) => `/private/agent/v1/sessions/${sessionId}/config`,
  credential: (credentialId: string) => `/private/agent/v1/credentials/${credentialId}`,
  oauthLogin: (provider: string) => `/private/agent/v1/oauth/${provider}/login`,
  oauthSelect: (provider: string) => `/private/agent/v1/oauth/${provider}/select`,
  oauthAccount: (provider: string, accountId: string) =>
    `/private/agent/v1/oauth/${provider}/accounts/${encodeAccountId(accountId)}`,
};

export class LocalValidationError extends RequestValidationError {
  code = 'validation_error';
  status = 400;
}

export function validateOpaqueId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !OPAQUE_ID.test(value)) {
    throw new LocalValidationError(`Invalid ${name}`);
  }
  return value;
}
/** OAuth account ids are provider claim values (for example `google-oauth2|123`), kept bounded and printable. */
export function validateOAuthAccountId(value: unknown, name = 'account ID'): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new LocalValidationError(`Invalid ${name}`);
  }
  return value;
}
function encodeAccountId(accountId: string): string {
  // Encode dots too so the gateway's `..` path guard never rejects an account id.
  return encodeURIComponent(accountId).replaceAll('.', '%2E');
}

export function validateEventCursor(value: string | null): string | null {
  if (value === null || value === '') return null;
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new LocalValidationError('Invalid cursor');
  return value;
}

export function validatePageCursor(value: string | null): string | null {
  if (value === null || value === '') return null;
  // Session-index cursors are opaque base64url tokens. Keep validation local
  // and bounded without assuming anything about their decoded representation.
  if (!/^[A-Za-z0-9_-]{1,2048}$/.test(value)) throw new LocalValidationError('Invalid cursor');
  return value;
}

export function parsePage(
  request: Request,
  options?: { workspaceId?: boolean },
): { limit: number; cursor: string | null; workspaceId?: string | null } {
  const url = new URL(request.url);
  const limitRaw = url.searchParams.get('limit');
  const limit = limitRaw === null ? 50 : Number.parseInt(limitRaw, 10);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new LocalValidationError('Invalid page size');
  }
  const workspaceRaw = options?.workspaceId ? url.searchParams.get('workspaceId') : null;
  return {
    limit,
    cursor: validatePageCursor(url.searchParams.get('cursor')),
    ...(options?.workspaceId
      ? { workspaceId: workspaceRaw === null ? null : validateOpaqueId(workspaceRaw, 'workspace ID') }
      : {}),
  };
}

export function buildQuery(page: { limit: number; cursor: string | null; workspaceId?: string | null }): string {
  return `?limit=${page.limit}${page.cursor ? `&cursor=${page.cursor}` : ''}${
    page.workspaceId ? `&workspaceId=${page.workspaceId}` : ''
  }`;
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    assertLocalStateChangingRequest(request);
    const parsed = await request.json();
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LocalValidationError('Invalid request body');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof RequestValidationError) throw error;
    throw new LocalValidationError('Invalid JSON body');
  }
}

export function assertPackagedHost(request: Request): void {
  // Keep this packaged Host check equivalent to web-client/proxy.ts, which this
  // route bypasses. The ordinary content-type and Origin checks still apply.
  if (process.env.TERM2_PACKAGED_WEB === 'true') {
    const host = request.headers.get('host');
    if (!host || !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) {
      const error = new RequestValidationError('Invalid host');
      error.status = 403;
      throw error;
    }
  }
}

/** Read the message upload without letting Next's proxy clone or truncate it. */
export async function readMessageJsonBody(request: Request): Promise<Record<string, unknown>> {
  return readLimitedJsonBody(request, 32 * 1024 * 1024);
}

export async function readLimitedJsonBody(request: Request, limit: number): Promise<Record<string, unknown>> {
  assertPackagedHost(request);
  assertLocalStateChangingRequest(request);
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let disposing = false;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          // Keep consuming without retaining bytes until the 413's Connection:
          // close shuts down the transport. Cancelling the Node-backed stream
          // here can destroy its socket before the response is written.
          disposing = true;
          void (async () => {
            try {
              while (!(await reader.read()).done) { /* discard */ }
            } catch {
              // Closing an unfinished upload can reject its pending read.
            } finally {
              reader.releaseLock();
            }
          })();
          const error = new RequestValidationError('Request body too large');
          error.status = 413;
          throw error;
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LocalValidationError('Invalid request body');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof RequestValidationError) throw error;
    throw new LocalValidationError('Invalid JSON body');
  } finally {
    if (!disposing) reader?.releaseLock();
  }
}

/** Pass the gateway's JSON response through with its status code. */
export async function forward(
  client: Term2GatewayClient,
  args: {
    purpose: string;
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    rpcPath: string;
    workspaceId?: string;
    sessionId?: string;
    body?: Record<string, unknown>;
    query?: string;
    timeoutMs?: number;
  },
): Promise<NextResponse> {
  const response = await client.request({
    userId: LOCAL_OWNER_USER_ID,
    ...args,
  });
  rememberSessionBindings(response.body);
  return NextResponse.json(response.body ?? {}, { status: response.statusCode });
}

export function errorResponse(error: unknown): NextResponse {
  if (error instanceof RequestValidationError) {
    return NextResponse.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status, ...(error.status === 413 ? { headers: { Connection: 'close' } } : {}) },
    );
  }
  if (error instanceof Term2GatewayError) {
    const details = error.code === 'settings_conflict' && isPlainObject(error.details) ? { details: error.details } : {};
    return NextResponse.json(
      {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          requestId: error.requestId,
          ...details,
        },
      },
      { status: error.statusCode },
    );
  }
  return NextResponse.json(
    { error: { code: 'gateway_unavailable', message: 'Agent gateway unavailable', retryable: true } },
    { status: 503 },
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
