import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { buildQuery, errorResponse, forward, parsePage, rpc } from '@/lib/server/proxy';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const page = parsePage(request);
    const url = new URL(request.url);
    const refresh = url.searchParams.get('refresh') === '1';
    const provider = url.searchParams.get('provider');
    const scope = provider === null ? '' : `&provider=${encodeURIComponent(provider)}`;
    return await forward(term2GatewayClient, {
      purpose: 'model_list',
      method: 'GET',
      rpcPath: rpc.models,
      query: `${buildQuery(page)}${refresh ? '&refresh=1' : ''}${scope}`,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
