/** Actual live provider argument progress; no parsed-call, history or replay fallback. */
import type { DirectArgumentStream } from '../session/facade-types.js';
import type { WireEvent } from './wire.js';

/** Preserve actual producing turn/model step and optional provider evidence.
 * Branch ancestry comes only from the native branch publisher; every frame is
 * transient (null seq), and no finalized tool/execution/message is constructed.
 */
export function argumentStreamEvent(sessionId: string, event: DirectArgumentStream): WireEvent {
  const { owner } = event;
  const child: Extract<WireEvent, { readonly type: 'tool_call_streaming_delta' }> = {
    sessionId,
    seq: null,
    occurredAt: null,
    turnId: owner.turnId,
    type: 'tool_call_streaming_delta',
    payload: {
      modelStep: event.modelStep,
      argumentCharCount: event.argumentCharCount,
      ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      ...(event.callId !== undefined ? { callId: event.callId } : {}),
      ...(event.itemId !== undefined ? { itemId: event.itemId } : {}),
      ...(event.callIndex !== undefined ? { callIndex: event.callIndex } : {}),
    },
  };
  return owner.kind === 'branch'
    ? {
        sessionId,
        seq: null,
        occurredAt: null,
        turnId: owner.parentTurnId,
        type: 'subagent',
        payload: {
          agentId: owner.taskId,
          branchId: owner.branchId,
          // The branch's own producing turn, as accepted branch events carry it; the v2
          // encoder refuses a branch change without it and that ends the client's stream.
          turnId: owner.turnId,
          parentTurnId: owner.parentTurnId,
          rootTurnId: owner.rootTurnId,
          event: child,
        },
      }
    : child;
}
