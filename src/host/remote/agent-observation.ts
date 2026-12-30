/** Build a bounded view from the daemon's current cut. No Session log reader, replay or second
 * transcript fold. Only explicitly selected state crosses this boundary. */
import type { WireAdmission, WireError, WireInteraction, WireSnapshot, WireTurnResult } from '../../protocol/wire.js';
import { userRequest } from '../../shared/types/user-turn.js';
import type { AgentMessage, AgentState, AgentUsage, AgentViewFrame } from '../../shared/contracts/remote-agent.js';
import type { ServerInteractions } from '../server-interactions.js';
import { pendingInteractionEntry, type PendingInteractionEntry } from '../server-sse.js';
import { ServerHttpError } from '../server-errors.js';
import { agentActivity, agentConversation } from './agent-conversation.js';

type Decision = PendingInteractionEntry | { state: 'unavailable'; requestId: string; turnId: string } | null;
type Observation = AgentViewFrame<WireSnapshot, Decision>;

/** Errors can embed tool output or even a provider's entire request body. Keep the outcome and class. */
function failure(error: WireError): WireError {
  return { kind: error.kind.slice(0, 80), message: 'Check the error on your computer for details.' };
}

function admissionReceipt(admission: WireAdmission): WireAdmission {
  if (admission.kind === 'duplicate') return admissionReceipt(admission.original);
  const { kind, clientRequestId } = admission;
  if (kind === 'rejected') return { kind, clientRequestId, reason: 'Rejected' };
  return { kind, clientRequestId, messageId: admission.messageId, turnId: admission.turnId };
}

function totals({ inputTokens, outputTokens, cachedInputTokens }: AgentUsage): AgentUsage {
  return { inputTokens, outputTokens, cachedInputTokens };
}

/** A receipt, terminal or queue entry must never carry its original payload. */
function agentState(snapshot: WireSnapshot, results: readonly WireTurnResult[]): AgentState<WireSnapshot> {
  const { model, activeTurnId, sessionFault } = snapshot;
  return {
    model: { provider: model.provider, model: model.model },
    backingSessionId: snapshot.backingSessionId,
    status: snapshot.status,
    activeTurnId,
    activeTurnStartedAt: snapshot.activeTurnStartedAt,
    admissions: snapshot.admissions.slice(-16).map(admissionReceipt),
    queueState: snapshot.queueState,
    queueRevision: snapshot.queueRevision,
    queuePauseReason: snapshot.queuePauseReason,
    queue: snapshot.queue.slice(0, 8).map(({ clientRequestId, messageId, text, delivery, turnId }) => {
      const request = userRequest(text);
      return {
        clientRequestId,
        messageId,
        text: request.length > 256 ? request.slice(0, 255) + '…' : request,
        delivery,
        turnId,
      };
    }),
    turnResults: results.map(({ turnId, outcome, retried, error }) => ({
      turnId,
      outcome,
      retried,
      messages: [],
      ...(error ? { error: failure(error) } : {}),
    })),
    terminal:
      snapshot.terminal && results.some((result) => result.turnId === snapshot.terminal?.turnId)
        ? { turnId: snapshot.terminal.turnId, outcome: snapshot.terminal.outcome }
        : null,
    ...(sessionFault ? { sessionFault: { turnId: sessionFault.turnId, error: failure(sessionFault.error) } } : {}),
    ...(snapshot.reopenedInterruption
      ? { reopenedInterruption: { turnId: snapshot.reopenedInterruption.turnId } }
      : {}),
    lastError: snapshot.lastError ? failure(snapshot.lastError) : null,
  };
}

/** The next question can arrive in the answer response, without a new observation. Validate
 * every step in advance so a sanitized or truncated choice cannot stand for a different value. */
function completeDecision(request: WireInteraction, entry: PendingInteractionEntry): boolean {
  const { descriptor, askUser } = entry.interaction;
  if (descriptor.toolName !== request.toolName) return false;
  if (request.kind === 'approval') return descriptor.argumentsText === JSON.stringify(request.input);
  if (!request.questions) return askUser?.questions[0]?.question === request.summary;
  return request.questions.every((question, index) => {
    const shown = askUser?.questions[index];
    return (
      shown?.question === question.prompt &&
      shown.options.length === question.options.length &&
      question.options.every(
        (option, i) =>
          shown.options[i]?.label === option.label &&
          (shown.options[i]?.description ?? '') === (option.description ?? ''),
      )
    );
  });
}

/** Offer one complete request at a time. A local-only request must not block a sibling's decision. */
function agentDecision(snapshot: WireSnapshot, interactions: ServerInteractions): Decision {
  const budgets = snapshot.pendingBudgets ?? [];
  for (const request of [...snapshot.pendingInteractions, ...budgets]) {
    try {
      const entry = pendingInteractionEntry(
        interactions,
        snapshot.sessionId,
        'toolName' in request ? { interaction: request } : { budget: request },
      );
      if ('toolName' in request && !completeDecision(request, entry)) continue;
      if (Buffer.byteLength(JSON.stringify(entry)) <= 24 * 1024) return entry;
    } catch (error) {
      if (!(error instanceof ServerHttpError)) throw error;
    }
  }
  const first = snapshot.pendingInteractions[0] ?? budgets[0];
  return first ? { state: 'unavailable', requestId: first.requestId, turnId: first.turnId } : null;
}

/** Each attachment starts empty. A change references only messages this attachment has already
 * received. Dropped messages leave both caches. Neither a log cursor nor a cross-device cache is needed. */
export function createAgentObservation(interactions: ServerInteractions) {
  let messages = new Map<string, AgentMessage>();
  let previous: { state: string; usage: string; decision: string; activity: string; order: string } | undefined;
  return (snapshot: WireSnapshot): Observation | null => {
    const conversation = agentConversation(snapshot);
    const { sessionId, seq } = snapshot;
    const state = agentState(snapshot, conversation.results);
    const usage = { total: totals(snapshot.usage), last: snapshot.lastUsage && totals(snapshot.lastUsage) };
    const activity = agentActivity(snapshot, conversation.turnId);
    const decision = agentDecision(snapshot, interactions);
    const order = conversation.messages.map((row) => row.id);
    const changed = conversation.messages.filter((row) => {
      const known = messages.get(row.id);
      return (
        !known ||
        known.turnId !== row.turnId ||
        known.role !== row.role ||
        known.text !== row.text ||
        known.more !== row.more ||
        known.steps !== row.steps
      );
    });
    const next = {
      state: JSON.stringify(state),
      usage: JSON.stringify(usage),
      decision: JSON.stringify(decision),
      activity: JSON.stringify(activity),
      order: JSON.stringify([order, conversation.earlier]),
    };
    const sendState = next.state !== previous?.state;
    const sendUsage = next.usage !== previous?.usage;
    const sendDecision = next.decision !== previous?.decision;
    const sendActivity = next.activity !== previous?.activity;
    const sendConversation = changed.length > 0 || next.order !== previous?.order;
    if (!sendState && !sendUsage && !sendDecision && !sendActivity && !sendConversation) return null;
    const kind = previous ? 'update' : 'snapshot';
    previous = next;
    if (sendConversation) messages = new Map(conversation.messages.map((row) => [row.id, row]));
    return {
      format: 'agent-view-v1',
      kind,
      sessionId,
      seq,
      ...(sendState ? { state } : {}),
      ...(sendUsage ? { usage } : {}),
      ...(sendDecision ? { decision } : {}),
      ...(sendActivity ? { activity } : {}),
      ...(sendConversation ? { conversation: { order, changed, earlier: conversation.earlier } } : {}),
    };
  };
}
