import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { LOCAL_OWNER_USER_ID } from '@/lib/server/gateway-config.js';
import { errorResponse, rpc } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/;

/** The bytes of one image a stream named by ref. The ref is a content hash, so the bytes never change. */
export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string; ref: string }> }) {
  try {
    const { sessionId, ref } = await params;
    if (!/^[0-9a-f]{32}$/.test(ref)) return new Response('Not found', { status: 404 });
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    const response = await term2GatewayClient.request({
      userId: LOCAL_OWNER_USER_ID,
      purpose: 'session_image',
      method: 'GET',
      rpcPath: rpc.image(sessionId, ref),
      workspaceId: resolved.workspaceId,
      sessionId,
    });
    const body = response.body as { mediaType?: unknown; data?: unknown } | null;
    if (response.statusCode !== 200 || typeof body?.data !== 'string' || typeof body.mediaType !== 'string' || !IMAGE_TYPES.test(body.mediaType))
      return new Response('Not found', { status: 404 });
    return new Response(Buffer.from(body.data, 'base64'), {
      headers: {
        'content-type': body.mediaType,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
