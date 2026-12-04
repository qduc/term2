import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { assertPackagedHost, errorResponse, forward, readMessageJsonBody, rpc, validateOpaqueId, LocalValidationError } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

// The matcher excludes this pathname for every method, not just POST. Retain
// the proxy's packaged Host protection for Next's otherwise automatic responses.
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

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId } = await params;
    const body = await readMessageJsonBody(request);
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    const allowed = new Set(['text', 'clientRequestId', 'delivery', 'expectedSteerTurnId', 'skill', 'attachments']);
    if (
      Object.keys(body).some((key) => !allowed.has(key)) ||
      typeof body.text !== 'string' ||
      body.text.length > 128_000 ||
      typeof body.clientRequestId !== 'string'
    ) {
      throw new LocalValidationError('Invalid message request');
    }
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (body.text.length === 0 && !hasAttachments) {
      throw new LocalValidationError('Invalid message request');
    }
    const upstreamBody: Record<string, unknown> = {
      text: body.text,
      clientRequestId: validateOpaqueId(body.clientRequestId, 'client request ID'),
    };
    if (body.delivery !== undefined) {
      if (typeof body.delivery !== 'string' || !['auto', 'steer', 'follow_up', 'reject_if_busy'].includes(body.delivery)) {
        throw new LocalValidationError('Invalid delivery mode');
      }
      upstreamBody.delivery = body.delivery;
    }
    if (body.expectedSteerTurnId !== undefined) {
      upstreamBody.expectedSteerTurnId = validateOpaqueId(body.expectedSteerTurnId, 'expected steer turn ID');
    }
    if (body.skill !== undefined) {
      if (typeof body.skill !== 'string' || !body.skill.trim() || body.skill.length > 128) {
        throw new LocalValidationError('Invalid skill');
      }
      upstreamBody.skill = body.skill.trim();
    }
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments) || body.attachments.length === 0 || body.attachments.length > 4) {
        throw new LocalValidationError('Invalid attachments');
      }
      upstreamBody.attachments = body.attachments;
    }
    return await forward(term2GatewayClient, {
      purpose: 'message_submit',
      method: 'POST',
      rpcPath: rpc.messages(sessionId),
      workspaceId: resolved.workspaceId,
      sessionId,
      body: upstreamBody,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
