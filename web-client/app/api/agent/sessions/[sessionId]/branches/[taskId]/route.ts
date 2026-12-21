import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, rpc, validateOpaqueId } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string; taskId: string }> }) {
  try {
    const { sessionId, taskId } = await params;
    validateOpaqueId(taskId, 'task ID');
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    return await forward(term2GatewayClient, {
      purpose: 'session_branch',
      method: 'GET',
      rpcPath: rpc.branch(sessionId, taskId),
      workspaceId: resolved.workspaceId,
      sessionId,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
