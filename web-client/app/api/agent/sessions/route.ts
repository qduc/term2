import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import {
  buildQuery,
  errorResponse,
  forward,
  parsePage,
  readJsonBody,
  rpc,
  validateOpaqueId,
  LocalValidationError,
} from '@/lib/server/proxy';
import { INHERITED_ASSISTANT_INSTRUCTIONS, isAssistantInstructions } from '@/lib/term2/assistant-instructions';
import { isSessionToolToggles } from '@/lib/term2/session-config';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const page = parsePage(request, { workspaceId: true });
    return await forward(term2GatewayClient, {
      purpose: 'session_list',
      method: 'GET',
      rpcPath: rpc.sessions,
      query: buildQuery(page),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    if (
      Object.keys(body).some((key) => !['workspaceId', 'assistantInstructions', 'initialToolToggles', 'freshDesk'].includes(key)) ||
      (body.freshDesk !== undefined && (body.workspaceId !== 'desk' || body.freshDesk !== true)) ||
      typeof body.workspaceId !== 'string' ||
      (body.assistantInstructions !== undefined && !isAssistantInstructions(body.assistantInstructions)) ||
      (body.initialToolToggles !== undefined && !isSessionToolToggles(body.initialToolToggles))
    ) {
      throw new LocalValidationError('Invalid session request');
    }
    const assistantInstructions = body.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS;
    return await forward(term2GatewayClient, {
      purpose: 'session_create',
      method: 'POST',
      rpcPath: rpc.sessions,
      workspaceId: validateOpaqueId(body.workspaceId, 'workspace ID'),
      body: {
        workspaceId: body.workspaceId,
        ...(body.freshDesk ? { freshDesk: true } : {}),
        assistantInstructions,
        ...(body.initialToolToggles ? { initialToolToggles: body.initialToolToggles } : {}),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
