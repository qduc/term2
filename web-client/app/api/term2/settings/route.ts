import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, readJsonBody, rpc } from '@/lib/server/proxy';

export const runtime = 'nodejs';

// Keep legacy browsers on the original response shape, even with an updated BFF.
function settingsQuery(request: Request) {
  return new URL(request.url).searchParams.get('includeDefaults') === '1' ? '?includeDefaults=1' : '';
}

export async function GET(request: Request) {
  try {
    return await forward(term2GatewayClient, {
      purpose: 'settings_read',
      method: 'GET',
      rpcPath: rpc.settings,
      query: settingsQuery(request),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const body = await readJsonBody(request);
    return await forward(term2GatewayClient, {
      purpose: 'settings_write',
      method: 'PUT',
      rpcPath: rpc.settings,
      query: settingsQuery(request),
      body,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
