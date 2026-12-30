import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, LocalValidationError, readJsonBody, rpc } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const body = await readJsonBody(request);
    if (Object.keys(body).length) throw new LocalValidationError('Expected an empty JSON object');
    const { sessionId } = await params;
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    return await forward(term2GatewayClient, {
      purpose: 'session_delete', method: 'POST', rpcPath: rpc.deleteSession(sessionId),
      workspaceId: resolved.workspaceId, sessionId, body,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
