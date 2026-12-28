import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, rpc, validateOpaqueId } from '@/lib/server/proxy';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const raw = new URL(request.url).searchParams.get('workspaceId');
    const workspaceId = raw === null ? undefined : validateOpaqueId(raw, 'workspace ID');
    return await forward(term2GatewayClient, {
      purpose: 'mcp_list',
      method: 'GET',
      rpcPath: rpc.mcp,
      workspaceId,
      query: workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '',
    });
  } catch (error) {
    return errorResponse(error);
  }
}
