import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import {
  errorResponse,
  forward,
  LocalValidationError,
  readJsonBody,
  rpc,
  validateOpaqueId,
} from '@/lib/server/proxy';
import { isAssistantInstructionsPreviewRequest } from '@/lib/term2/assistant-instructions';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ workspaceId: string }> }) {
  try {
    const { workspaceId: rawId } = await params;
    const workspaceId = validateOpaqueId(rawId, 'workspace ID');
    const body = await readJsonBody(request);
    if (!isAssistantInstructionsPreviewRequest(body)) throw new LocalValidationError('Invalid preview request');
    return await forward(term2GatewayClient, {
      purpose: 'assistant_instructions_preview',
      method: 'POST',
      rpcPath: rpc.assistantInstructionsPreview(workspaceId),
      workspaceId,
      body,
    });
  } catch (error) {
    return errorResponse(error);
  }
}