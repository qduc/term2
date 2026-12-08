import { SESSION_TOOL_TOGGLE_KEYS, TERM2_WIRE_PROTOCOL } from '@/lib/term2/types';
import { LOCAL_OWNER_USER_ID } from '@/lib/server/gateway-config.js';
import { NextResponse } from 'next/server';
import { term2GatewayClient } from '@/lib/server/term2-gateway-client.js';
import {
  errorResponse,
  readJsonBody,
  rpc,
  validateOpaqueId,
  LocalValidationError,
} from '@/lib/server/proxy';
import { resolveSessionWorkspace } from '@/lib/server/session-lookup';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId: rawSessionId } = await params;
    const sessionId = validateOpaqueId(rawSessionId, 'session ID');
    const resolved = await resolveSessionWorkspace(sessionId);
    if ('response' in resolved) return resolved.response;
    const search = new URL(request.url).searchParams;
    if (search.get('format') !== TERM2_WIRE_PROTOCOL) throw new LocalValidationError('agent-wire-v2 negotiation required');
    const body = await readJsonBody(request);
    const discovery = Object.keys(body).length === 0;
    const allowedKeys = ['clientRequestId', 'expectedRevision', 'admission', 'modelSelection', 'reasoningEffort', 'mode', 'approvalMode', 'toolToggles'];
    if (!discovery) {
      if (Object.keys(body).some((key) => !allowedKeys.includes(key)) ||
          typeof body.clientRequestId !== 'string' || !body.clientRequestId ||
          typeof body.expectedRevision !== 'string' || !body.expectedRevision ||
          (body.admission !== undefined && body.admission !== 'idle') ||
          !['modelSelection', 'reasoningEffort', 'mode', 'approvalMode', 'toolToggles'].some(key => key in body))
        throw new LocalValidationError('Invalid keyed session configuration');
      if (body.modelSelection !== undefined) {
        const model = body.modelSelection as Record<string, unknown>;
        if (!model || typeof model !== 'object' || Array.isArray(model) ||
            Object.keys(model).some(key => !['provider', 'model'].includes(key)) ||
            typeof model.provider !== 'string' || !model.provider || typeof model.model !== 'string' || !model.model)
          throw new LocalValidationError('Invalid model selection');
      }
      if ((body.reasoningEffort !== undefined && (typeof body.reasoningEffort !== 'string' || !['default','none','minimal','low','medium','high','xhigh'].includes(body.reasoningEffort))) ||
          (body.mode !== undefined && (typeof body.mode !== 'string' || !['standard','bare','lite','plan','mentor','orchestrator'].includes(body.mode))) ||
          (body.approvalMode !== undefined && (typeof body.approvalMode !== 'string' || !['off','auto','unattended','always'].includes(body.approvalMode))))
        throw new LocalValidationError('Invalid session selection');
      if (body.toolToggles !== undefined) {
        if (!body.toolToggles || typeof body.toolToggles !== 'object' || Array.isArray(body.toolToggles))
          throw new LocalValidationError('Invalid tool toggles');
        const entries = Object.entries(body.toolToggles as Record<string, unknown>);
        const allowedTools = new Set<string>(SESSION_TOOL_TOGGLE_KEYS);
        if (entries.length === 0 || entries.some(([key, enabled]) => !allowedTools.has(key) || typeof enabled !== 'boolean'))
          throw new LocalValidationError('Invalid tool toggles');
      }
    }
    const includeDefault = discovery && search.get('include') === 'defaultInstructionText';
    const response = await term2GatewayClient.request({
      userId: LOCAL_OWNER_USER_ID,
      purpose: 'session_update', method: 'POST', rpcPath: rpc.sessionConfig(sessionId),
      // session_update assertions bind only the session; the gateway checks its owner.
      sessionId, body,
      query: `?format=${TERM2_WIRE_PROTOCOL}${includeDefault ? '&include=defaultInstructionText' : ''}`,
      preserveConfigureResult: !discovery,
    });
    return NextResponse.json(response.body ?? {}, { status: response.statusCode, headers: response.headers['x-term2-config-format'] === TERM2_WIRE_PROTOCOL ? { 'x-term2-config-format': TERM2_WIRE_PROTOCOL } : {} });
  } catch (error) {
    return errorResponse(error);
  }
}
