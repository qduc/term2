import { httpClient } from '../http';
import { Term2ApiError, apiError, object, only, text, id } from './term2-response';
import type { McpLoginResult, McpServerList, McpServerView, McpServerWrite } from '../../../src/shared/contracts/mcp-server-contracts';

async function getJson<T>(path: string, validator: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  try {
    const response = await httpClient.get<unknown>(path, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

async function postJson<T>(path: string, body: unknown, validator: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  try {
    const response = await httpClient.post<unknown>(path, body, { signal, skipAuth: true, skipRetry: true });
    return validator(response.data);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw apiError(error);
  }
}

async function putJson<T>(path: string, body: unknown, validator: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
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

function validateMcpServer(value: unknown): McpServerView {
  const input = object(value);
  only(input, [
    'name', 'provenance', 'transport', 'editable', 'command', 'args', 'cwd', 'url', 'clientId',
    'clientMetadataUrl', 'redirectPorts', 'envKeys', 'headerKeys', 'state', 'toolCount', 'error',
  ]);
  if (
    typeof input.name !== 'string' ||
    !['user', 'project'].includes(String(input.provenance)) ||
    !['stdio', 'http', 'sse'].includes(String(input.transport)) ||
    typeof input.editable !== 'boolean' ||
    !['unknown', 'connecting', 'ready', 'failed', 'needs-auth'].includes(String(input.state)) ||
    typeof input.toolCount !== 'number' || !Number.isSafeInteger(input.toolCount) || input.toolCount < 0 ||
    !Array.isArray(input.envKeys) || input.envKeys.some((key) => typeof key !== 'string') ||
    !Array.isArray(input.headerKeys) || input.headerKeys.some((key) => typeof key !== 'string')
  ) throw new Term2ApiError(503, 'Invalid agent response');
  for (const key of ['command', 'cwd', 'url', 'clientId', 'clientMetadataUrl', 'error']) {
    if (input[key] !== undefined && typeof input[key] !== 'string') throw new Term2ApiError(503, 'Invalid agent response');
  }
  if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string')))
    throw new Term2ApiError(503, 'Invalid agent response');
  if (
    input.redirectPorts !== undefined &&
    (!Array.isArray(input.redirectPorts) || input.redirectPorts.some((port) => typeof port !== 'number' || !Number.isInteger(port)))
  ) throw new Term2ApiError(503, 'Invalid agent response');
  return input as unknown as McpServerView;
}

function validateMcpList(value: unknown): McpServerList {
  const input = object(value);
  only(input, ['servers', 'notes', 'userConfigPath']);
  if (!Array.isArray(input.servers) || !Array.isArray(input.notes) || typeof input.userConfigPath !== 'string')
    throw new Term2ApiError(503, 'Invalid agent response');
  return {
    servers: input.servers.map(validateMcpServer),
    notes: input.notes.map((note) => text(note, 4096)),
    userConfigPath: text(input.userConfigPath, 4096),
  };
}

function validateMcpLogin(value: unknown): McpLoginResult {
  const input = object(value);
  only(input, ['server', 'authorizationUrl']);
  const server = input.server === undefined ? undefined : validateMcpServer(input.server);
  let authorizationUrl: string | undefined;
  if (input.authorizationUrl !== undefined) {
    const raw = text(input.authorizationUrl, 4096);
    let parsed: URL;
    try { parsed = new URL(raw); } catch { throw new Term2ApiError(503, 'Invalid agent response'); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Term2ApiError(503, 'Invalid agent response');
    authorizationUrl = parsed.toString();
  }
  return { ...(server === undefined ? {} : { server }), ...(authorizationUrl === undefined ? {} : { authorizationUrl }) };
}

const workspaceQuery = (workspaceId: string | undefined) =>
  workspaceId === undefined ? '' : `?workspaceId=${encodeURIComponent(id(workspaceId))}`;

export const term2McpClient = {
  list(workspaceId?: string, signal?: AbortSignal) {
    return getJson(`/term2/mcp${workspaceQuery(workspaceId)}`, validateMcpList, signal);
  },
  write(workspaceId: string | undefined, name: string, input: McpServerWrite, signal?: AbortSignal) {
    return putJson(`/term2/mcp/servers/${encodeURIComponent(name)}${workspaceQuery(workspaceId)}`, input, validateMcpList, signal);
  },
  remove(workspaceId: string | undefined, name: string, signal?: AbortSignal) {
    return deleteJson(`/term2/mcp/servers/${encodeURIComponent(name)}${workspaceQuery(workspaceId)}`, validateMcpList, signal);
  },
  login(workspaceId: string | undefined, name: string, signal?: AbortSignal) {
    return postJson(
      `/term2/mcp/servers/${encodeURIComponent(name)}/login${workspaceQuery(workspaceId)}`,
      { handoffUrl: true },
      validateMcpLogin,
      signal,
    );
  },
  join(workspaceId: string | undefined, name: string, signal?: AbortSignal) {
    return postJson(
      `/term2/mcp/servers/${encodeURIComponent(name)}/login${workspaceQuery(workspaceId)}`,
      { handoffUrl: true, joinHandoff: true },
      validateMcpLogin,
      signal,
    );
  },
};
