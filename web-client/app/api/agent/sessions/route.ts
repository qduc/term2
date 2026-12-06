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

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const page = parsePage(request);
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
      Object.keys(body).some((key) => key !== 'workspaceId' && key !== 'assistantInstructions') ||
      typeof body.workspaceId !== 'string' ||
      (body.assistantInstructions !== undefined && !isAssistantInstructions(body.assistantInstructions))
    ) {
      throw new LocalValidationError('Invalid session request');
    }
    const assistantInstructions = body.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS;
    return await forward(term2GatewayClient, {
      purpose: 'session_create',
      method: 'POST',
      rpcPath: rpc.sessions,
      workspaceId: validateOpaqueId(body.workspaceId, 'workspace ID'),
      body: { workspaceId: body.workspaceId, assistantInstructions },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
