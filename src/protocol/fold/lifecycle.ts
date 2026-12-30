import { completedFinalText } from './final-text.js';
import { DIRECT_PROTOCOL_VERSION, type WireEvent, type WireModel, type WireSnapshot } from './wire-types.js';

/** Replay always begins empty. Every non-empty cut is folded from the accepted prefix. */
export function emptyWireSnapshot({ id, model: { provider, model } }: { id: string; model: WireModel }): WireSnapshot {
  return {
    protocolVersion: DIRECT_PROTOCOL_VERSION,
    sessionId: id,
    backingSessionId: id,
    seq: 0,
    status: 'idle',
    model: { provider, model },
    configuration: { model: { provider, model } },
    activeTurnId: null,
    activeTurnStartedAt: null,
    messages: [],
    tools: [],
    branches: [],
    unmatchedToolResults: [],
    pendingInteractions: [],
    pendingBudgets: [],
    budgetObservations: [],
    turnResults: [],
    requestCosts: [],
    commands: [],
    notifications: { notices: [], deliveries: [] },
    admissions: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    reasoning: '',
    reasoningIdentity: null,
    retryEligibility: { turn: false, tool: false },
    queue: [],
    queueRevision: 0,
    queueState: 'idle',
    queuePauseReason: null,
    submissions: [],
    tasks: [],
    cost: null,
    goal: null,
    goalGeneration: 0,
    goalProposal: null,
    verification: null,
    notices: [],
    lastError: null,
    terminal: null,
    timeline: [],
  };
}

/** Public selection from the accepted edit, not a second read of provider history. */
export function historyObservation(
  state: WireSnapshot,
  {
    reason,
    retainTranscript,
    retainedMessageIds,
    supersededTurnId,
    editedMessage,
  }: Extract<WireEvent, { type: 'history_replaced' }>['payload'],
): WireSnapshot {
  if (retainTranscript) return state;
  const known = retainedMessageIds && new Map(state.messages.map((message) => [message.id, message]));
  const messages =
    known && retainedMessageIds.flatMap((id) => (id === editedMessage?.id ? [editedMessage] : known.get(id) ?? []));
  const retained = messages && new Set(messages.map((message) => message.id));
  const turnsWithMessages = messages && new Set(messages.map((message) => message.turnId));
  // A superseded turn's tools leave with its messages: keeping them would group them under
  // the dead turnId, rendering orphan tool rows below the turn that replaced it. Unmatched
  // results carry no turnId, so their timeline slots stay.
  const droppedToolIds =
    turnsWithMessages &&
    new Set(state.tools.filter((tool) => !turnsWithMessages.has(tool.turnId)).map((tool) => tool.executionId));
  // Historical logs and wire producers omit this field. Only the public fold selects a legacy result.
  const source =
    supersededTurnId === undefined && (reason === 'retry_turn' || reason === 'retry_tool')
      ? state.turnResults?.at(-1)?.turnId
      : supersededTurnId;
  return {
    ...state,
    lastUsage: undefined,
    lastSpeed: undefined,
    ...(source
      ? {
          turnResults: state.turnResults?.map((result) =>
            result.turnId === source && !result.retried ? { ...result, retried: true } : result,
          ),
        }
      : {}),
    ...(messages && retained && turnsWithMessages
      ? {
          messages,
          tools: state.tools.filter((tool) => turnsWithMessages.has(tool.turnId)),
          timeline: state.timeline?.filter(
            (entry) =>
              (entry.kind !== 'message' || retained.has(entry.id)) &&
              (entry.kind !== 'tool' || !(droppedToolIds?.has(entry.id) ?? false)),
          ),
          ...(state.reasoningBlocks
            ? {
                reasoningBlocks: state.reasoningBlocks.filter(
                  (block) => block.turnId !== null && turnsWithMessages.has(block.turnId),
                ),
              }
            : {}),
        }
      : {}),
  };
}

/** One immutable accepted result per terminal. Large audit windows belong on the event, not every snapshot. */
export function settledTurn(
  state: WireSnapshot,
  { turnId, payload }: Extract<WireEvent, { type: 'turn_ended' }>,
): Pick<WireSnapshot, 'turnResults' | 'terminal'> {
  if (!turnId) return { turnResults: state.turnResults, terminal: state.terminal };
  const { finalWindow: _eventOnly, ...outcome } = payload;
  const messages = state.messages.filter((message) => message.turnId === turnId);
  const terminal = {
    turnId,
    ...outcome,
    finalText: outcome.finalText === undefined ? completedFinalText(outcome.outcome, messages) : outcome.finalText,
  };
  return {
    terminal,
    turnResults: [...(state.turnResults ?? []).filter((result) => result.turnId !== turnId), { ...terminal, messages }],
  };
}
