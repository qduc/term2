import type { ModelRequestCost } from '@qduc/agent-core';
import type { TurnId } from '../engine/index.js';
import type { DirectRequestCostFact } from './facts.js';

/** Build the usage fact at the session boundary, with ownership from branch admission. */
export function requestCostFact(
  record: ModelRequestCost,
  turnId: TurnId,
  rootTurnId: TurnId,
  parentTurnId?: TurnId,
): DirectRequestCostFact {
  return {
    type: 'request_cost_recorded',
    turnId,
    rootTurnId,
    ...(parentTurnId ? { parentTurnId } : {}),
    record: structuredClone(record),
  };
}
