import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { assertPackagedHost, errorResponse, forward, readMessageJsonBody, rpc, validateOpaqueId, LocalValidationError } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

function unsupportedMethod(request: Request): Response {
  try {
    assertPackagedHost(request);
    return new Response(null, { status: 405 });
  } catch (error) {
    return errorResponse(error);
  }
}
export const GET = unsupportedMethod;
export const HEAD = unsupportedMethod;
export const PUT = unsupportedMethod;
export const PATCH = unsupportedMethod;
export const DELETE = unsupportedMethod;
export function OPTIONS(request: Request): Response {
  try {
    assertPackagedHost(request);
    return new Response(null, { status: 204, headers: { Allow: 'OPTIONS, POST' } });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Forward a full keyed edit/retry without cloning its potentially large image body. */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId } = await params;
    const body = await readMessageJsonBody(request);
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    if (Object.keys(body).some((key) => !['targetId', 'clientRequestId', 'text', 'attachments', 'expectedRevision'].includes(key)) ||
      typeof body.targetId !== 'string' || !body.targetId.trim() || body.targetId.length > 256 ||
      typeof body.text !== 'string' || body.text.length > 128_000 ||
      (body.expectedRevision !== undefined && (typeof body.expectedRevision !== 'string' || !body.expectedRevision)) ||
      (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length === 0 || body.attachments.length > 4)) ||
      (!body.text && !body.attachments)) throw new LocalValidationError('Invalid edit retry request');
    const upstreamBody = { ...body, clientRequestId: validateOpaqueId(body.clientRequestId, 'client request ID') };
    return await forward(term2GatewayClient, {
      purpose: 'session_edit_retry', method: 'POST', rpcPath: rpc.editRetry(sessionId),
      workspaceId: resolved.workspaceId, sessionId, body: upstreamBody,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
