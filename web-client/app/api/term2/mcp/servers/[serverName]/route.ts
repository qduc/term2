import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, LocalValidationError, readJsonBody, rpc, validateOpaqueId } from '@/lib/server/proxy';
import { assertLocalStateChangingRequest } from '@/lib/server/request-guards';

export const runtime = 'nodejs';
const SERVER_NAME = /^[A-Za-z0-9_.-]{1,256}$/u;

function workspaceQuery(request: Request): string {
  const raw = new URL(request.url).searchParams.get('workspaceId');
  if (raw === null) return '';
  return `?workspaceId=${encodeURIComponent(validateOpaqueId(raw, 'workspace ID'))}`;
}

export async function PUT(request: Request, { params }: { params: Promise<{ serverName: string }> }) {
  try {
    assertLocalStateChangingRequest(request);
    const { serverName } = await params;
    if (!SERVER_NAME.test(serverName)) throw new LocalValidationError('Invalid MCP server name');
    const body = await readJsonBody(request);
    return await forward(term2GatewayClient, {
      purpose: 'mcp_write',
      method: 'PUT',
      rpcPath: rpc.mcpServer(serverName),
      workspaceId: new URL(request.url).searchParams.get('workspaceId') ?? undefined,
      query: workspaceQuery(request),
      body,
      timeoutMs: 180_000,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ serverName: string }> }) {
  try {
    assertLocalStateChangingRequest(request);
    const { serverName } = await params;
    if (!SERVER_NAME.test(serverName)) throw new LocalValidationError('Invalid MCP server name');
    return await forward(term2GatewayClient, {
      purpose: 'mcp_delete',
      method: 'DELETE',
      rpcPath: rpc.mcpServer(serverName),
      workspaceId: new URL(request.url).searchParams.get('workspaceId') ?? undefined,
      query: workspaceQuery(request),
      timeoutMs: 180_000,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
