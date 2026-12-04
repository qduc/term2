import { NextResponse } from 'next/server';
import { LOCAL_OWNER_USER_ID } from '@/lib/server/gateway-config.js';
import { LocalValidationError, errorResponse, rpc } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';
import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';

export const runtime = 'nodejs';

const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/x-icon',
  'image/avif',
]);

const RAW_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cache-Control': 'private, no-store',
};

export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId } = await params;
    const url = new URL(request.url);
    const filePath = url.searchParams.get('path')?.trim() ?? '';
    if (!filePath || filePath.length > 4096 || filePath.includes('\0')) {
      throw new LocalValidationError('Invalid file path');
    }
    const raw = url.searchParams.get('raw') === '1';

    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;

    const response = await term2GatewayClient.request({
      userId: LOCAL_OWNER_USER_ID,
      purpose: 'session_file_read',
      method: 'POST',
      rpcPath: rpc.file(sessionId),
      workspaceId: resolved.workspaceId,
      sessionId,
      body: { path: filePath },
    });

    if (!raw) {
      return NextResponse.json(response.body ?? {}, { status: response.statusCode });
    }

    const data = response.body as Record<string, unknown> | null;
    if (
      data &&
      data.kind === 'image' &&
      data.encoding === 'base64' &&
      typeof data.content === 'string' &&
      typeof data.mimeType === 'string' &&
      SAFE_IMAGE_MIMES.has(data.mimeType)
    ) {
      const bytes = Buffer.from(data.content, 'base64');
      return new NextResponse(bytes, {
        status: 200,
        headers: {
          ...RAW_SECURITY_HEADERS,
          'Content-Type': data.mimeType,
        },
      });
    }

    if (data && data.kind === 'text' && typeof data.content === 'string') {
      return new NextResponse(data.content, {
        status: 200,
        headers: {
          ...RAW_SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    if (data && data.kind === 'too_large') {
      return new NextResponse('File is too large to preview.', {
        status: 413,
        headers: { ...RAW_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    return new NextResponse('Binary files cannot be previewed directly.', {
      status: 415,
      headers: { ...RAW_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
