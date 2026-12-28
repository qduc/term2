import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, LocalValidationError, readJsonBody, rpc } from '@/lib/server/proxy';
import { validateOpaqueId } from '@/lib/server/proxy';

export const runtime = 'nodejs';
const SERVER_NAME = /^[A-Za-z0-9_.-]{1,256}$/u;

export async function POST(request: Request, { params }: { params: Promise<{ serverName: string }> }) {
  try {
    const { serverName } = await params;
    if (!SERVER_NAME.test(serverName)) throw new LocalValidationError('Invalid MCP server name');
    const raw = new URL(request.url).searchParams.get('workspaceId');
    const workspaceId = raw === null ? undefined : validateOpaqueId(raw, 'workspace ID');
    const body = await readJsonBody(request);
    const keys = Object.keys(body).sort().join(',');
    if (
      body.handoffUrl !== true ||
      (keys !== 'handoffUrl' && !(keys === 'handoffUrl,joinHandoff' && body.joinHandoff === true))
    ) {
      throw new LocalValidationError('Invalid MCP login request');
    }
    return await forward(term2GatewayClient, {
      purpose: 'mcp_login',
      method: 'POST',
      rpcPath: rpc.mcpLogin(serverName),
      workspaceId,
      query: workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '',
      body,
      timeoutMs: 600_000,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
