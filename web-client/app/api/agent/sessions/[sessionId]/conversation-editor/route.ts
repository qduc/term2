import { isConversationEditorRequest } from '../../../../../../../src/shared/contracts/conversation-editor';
import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import { errorResponse, forward, LocalValidationError, readLimitedJsonBody, rpc } from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId } = await params;
    const body = await readLimitedJsonBody(request, 1024 * 1024);
    if (!isConversationEditorRequest(body)) throw new LocalValidationError('Invalid conversation editor request');
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    return await forward(term2GatewayClient, {
      purpose: 'session_conversation_editor',
      method: 'POST',
      rpcPath: rpc.conversationEditor(sessionId),
      workspaceId: resolved.workspaceId,
      sessionId,
      body,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
