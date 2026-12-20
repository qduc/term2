/** Snapshot projection of the actual native facade. Missing later fields are not inferred from private state. */
import type { DirectSessionState, DirectToolDisplay } from '../session/facade-types.js';
import type { DirectDisplayTool } from '../session/state.js';
import { isSubscriptionProvider } from '../model/cost/subscription-providers.js';
import { DIRECT_PROTOCOL_VERSION, type WireEvent, type WireSnapshot } from './wire.js';
import { publicCommandReceipt } from './command-receipts.js';
import { publicQueue } from './queue.js';
import { withInterruptedTasks } from './tasks.js';
import { contentText, publicContent, publicJson, publicToolContent, publicToolDisplay } from './public.js';

function toolStatus(tool: DirectToolDisplay & Partial<Pick<DirectDisplayTool, 'phase'>>) {
  return tool.phase ?? tool.status;
}

/** First element per key, matching Array.find for unique-or-duplicate keys. */
function firstById<T>(items: readonly T[], key: (item: T) => string): Map<string, T> {
  const byId = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    if (!byId.has(id)) byId.set(id, item);
  }
  return byId;
}

/** Replay always begins empty. Every non-empty cut is folded from the accepted prefix. */
export function emptyWireSnapshot({
  id,
  model: { provider, model },
}: Pick<DirectSessionState, 'id' | 'model'>): WireSnapshot {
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

/** Reconcile transcript detail and overlay runtime state after the accepted prefix, never derive its outcomes again. */
export function snapshotDirectState(state: DirectSessionState, folded: WireSnapshot): WireSnapshot {
  // Lookups are by id once per snapshot; a find per item made every snapshot quadratic in history.
  const previousMessages = firstById(folded.messages, (message) => message.id);
  const previousTools = firstById(folded.tools, (tool) => tool.executionId);
  const drafts = firstById(state.drafts, (draft) => draft.id);
  const messages = state.messages.map((item) => {
    const content = publicContent(item.content);
    const { presentation: _presentation, ...known } = previousMessages.get(item.id) ?? {};
    const draft = drafts.get(item.id);
    const correlated = item as typeof item & { readonly turnId?: string; readonly modelStep?: number };
    return {
      ...known,
      ...(item.presentation ? { presentation: structuredClone(item.presentation) } : {}),
      ...(correlated.turnId ? { turnId: correlated.turnId } : {}),
      ...(correlated.modelStep !== undefined ? { modelStep: correlated.modelStep } : {}),
      ...(item.presentation?.withdrawn === true
        ? { draft: false }
        : draft
        ? { draft: true, turnId: draft.turnId, modelStep: draft.modelStep }
        : {}),
      id: item.id,
      role: item.role,
      content,
      text: contentText(content),
    };
  });
  const { sessionFault, reopenedInterruption } = state;
  const inactiveRuntime = state.status === 'closed' || sessionFault !== undefined || reopenedInterruption !== undefined;
  // A captured availability cut may remove a wait but cannot manufacture a request or alter its accepted advice.
  const available = inactiveRuntime && new Set(state.pendingInteractions.map(({ requestId }) => requestId as string));
  const budgetIds = inactiveRuntime && new Set(state.pendingBudgets.map(({ requestId }) => requestId as string));
  const activeTurnId = inactiveRuntime ? null : folded.activeTurnId;
  return {
    ...folded,
    status: inactiveRuntime ? state.status : folded.status,
    activeTurnId,
    activeTurnStartedAt: activeTurnId === null ? null : folded.activeTurnStartedAt ?? null,
    messages,
    tools: state.tools.map((tool) => {
      const known = previousTools.get(tool.executionId);
      return {
        ...known,
        executionId: tool.executionId,
        turnId: tool.turnId,
        toolName: tool.toolName,
        callId: tool.callId,
        ...(tool.parentExecutionId ? { parentExecutionId: tool.parentExecutionId } : {}),
        ...(tool.isError !== undefined ? { isError: tool.isError } : {}),
        ...(tool.display !== undefined ? { display: publicToolDisplay(tool.display, tool.output) } : {}),
        ...(tool.providerOutput ? { content: publicToolContent(tool.providerOutput) } : {}),
        input: publicJson(tool.input),
        status: toolStatus(tool),
        ...(tool.output !== undefined ? { output: tool.output } : {}),
      };
    }),
    pendingInteractions: available
      ? folded.pendingInteractions.filter(({ requestId }) => available.has(requestId))
      : folded.pendingInteractions,
    pendingBudgets: budgetIds
      ? folded.pendingBudgets?.filter(({ requestId }) => budgetIds.has(requestId))
      : folded.pendingBudgets,
    reviewingApprovals: inactiveRuntime ? undefined : folded.reviewingApprovals,
    ...(inactiveRuntime ? { thinking: false, liveReasoning: undefined, retry: undefined } : {}),
    ...publicQueue(state.queue, folded.turnResults),
    commands: state.commands.map(publicCommandReceipt),
    // Unlike usage, quota is a live observation captured by the running runtime, not replayed from the log.
    codexQuota: state.codexQuota,
    codexFiveHourQuota: state.codexFiveHourQuota,
    reasoning: state.reasoning,
    reasoningIdentity: folded.reasoning === state.reasoning ? folded.reasoningIdentity ?? null : null,
    tasks: withInterruptedTasks(folded.tasks, state.tasks),
    sessionFault,
    reopenedInterruption,
    lastError: sessionFault?.error ?? folded.lastError,
    timeline: state.timeline
      .filter(
        (entry): entry is typeof entry & { readonly kind: 'message' | 'tool' } =>
          entry.kind === 'message' || entry.kind === 'tool',
      )
      .map(({ kind, id }) => ({ kind, id })),
  };
}

type QuotaWindow = { readonly usedPercent: number; readonly resetAt: number };

/** A session's subscription allowance, as one read-only view of its snapshot. */
export type SubscriptionQuotaView = {
  readonly provider: string;
  /** Per-request cost is not the meter for this provider: a plan allowance is. */
  readonly subscription: boolean;
  /** The provider's own last observation; null until a request reports one, and after a model change. */
  readonly windows: { readonly fiveHour: QuotaWindow | null; readonly weekly: QuotaWindow | null };
};

/**
 * For clients the wire does not reach: the Codex quota windows are live-only Session state
 * (`codex_quota`), not an agent-wire v2 change, so a gateway client reads them on demand.
 */
export function subscriptionQuotaView(snapshot: WireSnapshot): SubscriptionQuotaView {
  const window = (quota: WireSnapshot['codexQuota']) =>
    quota ? { usedPercent: quota.usedPercent, resetAt: quota.resetAt } : null;
  return {
    provider: snapshot.model.provider,
    subscription: isSubscriptionProvider(snapshot.model.provider),
    windows: { fiveHour: window(snapshot.codexFiveHourQuota), weekly: window(snapshot.codexQuota) },
  };
}

/** A snapshot as a live event: what a client folds to install a cut. It is not an accepted fact. */
export function snapshotEvent(snapshot: WireSnapshot): WireEvent {
  return {
    sessionId: snapshot.sessionId,
    seq: null,
    occurredAt: null,
    turnId: null,
    type: 'snapshot',
    payload: { snapshot },
  };
}
