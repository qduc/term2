/**
 * The only place a transcript rule is written: one snapshot of the shared fold (plus the answerable interaction
 * DTOs) becomes the view React renders. Pure: it reads only its arguments and never mutates them. Rules and their
 * numbers follow docs/plans/web-client/web-transcript-single-source-spec.md, section 2.5.
 *
 * Reuse: a turn whose inputs are the same objects as last time is returned as the same object, so one streaming
 * delta re-renders one turn.
 */
import type {
  WireBranchSnapshot,
  WireMessage,
  WireNotice,
  WireReasoningBlock,
  WireSnapshot,
  WireTask,
  WireTool,
  WireTurnResult,
  WireUsage,
} from './generated/wire-fold.js';
import type {
  InteractionProjection,
  SessionQuota,
  Term2Command,
  Term2CompletionNotice,
  Term2ConnectionStatus,
  Term2SessionView,
  Term2TurnItem,
  Term2TurnView,
} from './types';

import type { AgentActivity, AgentMessage } from '../../../src/shared/contracts/remote-agent';

export type AgentPresentation = {
  readonly activity: AgentActivity;
  readonly earlier: boolean;
  readonly messages: readonly AgentMessage[];
};

/** The parts of a session snapshot the panels read, filled by present.ts; components never read the snapshot. */
export interface Term2SessionFacts {
  /** Each task with its subagent branch (steps, turns, usage) when it has one. */
  tasks: readonly (WireTask & {
    readonly branch: WireBranchSnapshot | null;
    /** The branch's turns, presented like the root's (the running-tasks panel's activity). */
    readonly branchTurns: readonly Term2TurnView[];
  })[];
  admissions: WireSnapshot['admissions'];
  queue: WireSnapshot['queue'];
  queueRevision?: number;
  queueState: WireSnapshot['queueState'];
  queuePauseReason: NonNullable<WireSnapshot['queuePauseReason']> | null;
  notifications: NonNullable<WireSnapshot['notifications']>;
  requestCosts: NonNullable<WireSnapshot['requestCosts']>;
  usage: WireSnapshot['usage'];
  lastUsage: NonNullable<WireSnapshot['lastUsage']> | null;
  /** Measured decode speed of the last completed request; null until one reports it. */
  lastSpeed: NonNullable<WireSnapshot['lastSpeed']> | null;
  cost: WireSnapshot['cost'];
  activeTurnId: WireSnapshot['activeTurnId'];
  /** Accepted FactLine.at of the active foreground turn's turn_started fact; null when no turn is active or unavailable. */
  activeTurnStartedAt: string | null;
  /** Active provider and last-reported subscription quota windows from the folded snapshot. */
  quota: SessionQuota;
  goal: WireSnapshot['goal'];
  goalProposal: NonNullable<WireSnapshot['goalProposal']> | null;
  verification: WireSnapshot['verification'];
  notices: WireSnapshot['notices'];
  /** Undelivered completion notices, or deliveries whose target turn has not appeared in the transcript yet. */
  tailCompletionNotices: readonly Term2CompletionNotice[];
  /** Rule 13: the error banner/turn detail may include an explicitly live-only session fault. */
  lastError: WireSnapshot['lastError'];
  /** Rule 2: the snapshot has tools but no timeline, so no order can be shown. */
  unorderedTranscript: boolean;
  /** True once this logical session has rolled over to a successor backing log. */
  rolledOver: boolean;
  /** Turns of the logs before each rollover, oldest log first; empty until a rollover. */
  previousSegments: readonly (readonly Term2TurnView[])[];
  /** Number of rolled-over segments deferred from the initial snapshot and not yet fetched. */
  deferredPreviousSegmentCount: number;
  /** Task ids whose subagent branch transcripts were deferred from the initial snapshot. */
  deferredBranchTaskIds: readonly string[];
  /** Approvals currently being evaluated by the AI safety reviewer (live only). */
  reviewingApprovals: NonNullable<WireSnapshot['reviewingApprovals']>;
  /** Pending run-budget pause requests. */
  pendingBudgets: NonNullable<WireSnapshot['pendingBudgets']>;
}

/** The pending-interaction DTOs a frame carried, by request id (server-sse.ts, PendingInteractionEntry). */
export type PresentInteractions = ReadonlyMap<string, Exclude<InteractionProjection, null>>;

/** What the store knows that the snapshot does not: the connection. */
export type PresentConnection = {
  readonly phase: 'idle' | 'connecting' | 'live' | 'reconnecting' | 'reload_required' | 'closed';
  readonly error: string | null;
  readonly replayMode?: 'atomic' | 'unavailable';
};

const TEXT_CAP = 100_000; // rule 14
const ERROR_MESSAGE_CAP = 4_096;
const COMMAND_ERROR_CAP = 10_000;
const COMPACTION_NOTICE = 'context_compaction';
const COMPACTING_LINE = 'Compacting context...';
const cap = (text: string, limit: number) => (text.length > limit ? text.slice(0, limit) : text);

/** Rule 7: the one table from a native error kind to the reason a failed turn shows (the server's errorReason). */
export function failureReason(kind: string | undefined): string {
  switch (kind) {
    case 'provider':
      return 'provider_error';
    case 'network':
      return 'network_error';
    case 'authentication':
      return 'authentication_error';
    case 'rate_limit':
      return 'rate_limit';
    case 'cancelled':
      return 'cancelled';
    case 'context_overflow':
    case 'invalid_request':
      return kind;
    case 'validation':
      return 'validation_error';
    case 'compaction':
      return 'compaction_failed';
    case 'retry_exhausted':
      return 'retry_exhausted';
    default:
      return 'runtime_error';
  }
}

type Entry = { readonly kind: 'message'; readonly message: WireMessage } | { readonly kind: 'tool'; readonly tool: WireTool };
const keyOf = (entry: Entry) => (entry.kind === 'tool' ? `tool:${entry.tool.executionId}` : `message:${entry.message.id}`);
/** A notice line placed after the visible row (`key`) it followed. */
type PlacedNotice = { readonly key: string; readonly notice: WireNotice; readonly id: string };
/** A background completion notice injected mid-turn, placed after the visible row (`key`) it followed. */
type PlacedCompletion = { readonly key: string | null; readonly notice: Term2CompletionNotice };
type TurnInputs = {
  readonly entries: readonly Entry[];
  readonly notices: readonly PlacedNotice[];
  readonly completions: readonly PlacedCompletion[];
  readonly completionsBefore: readonly Term2CompletionNotice[];
  readonly result: WireTurnResult | undefined;
  readonly blocks: readonly WireReasoningBlock[];
  readonly usage: WireUsage | undefined;
  readonly active: boolean;
  readonly backgroundProgress: boolean;
  /** The last turn of an interrupted session reads as aborted (rule 6). */
  readonly interruptedLast: boolean;
  /** Everything else the turn reads from the snapshot; an idle turn reads only its own terminal. */
  readonly live: readonly unknown[];
};
const memo = new WeakMap<Term2SessionView, ReadonlyMap<string, { inputs: TurnInputs; turn: Term2TurnView }>>();

const sameCompletion = (a: Term2CompletionNotice, b: Term2CompletionNotice) =>
  a.id === b.id &&
  a.taskKind === b.taskKind &&
  a.status === b.status &&
  a.label === b.label &&
  a.output === b.output &&
  a.reason === b.reason;
const sameList = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);
const sameInputs = (a: TurnInputs, b: TurnInputs) =>
  a.result === b.result &&
  a.usage === b.usage &&
  a.active === b.active &&
  a.backgroundProgress === b.backgroundProgress &&
  a.interruptedLast === b.interruptedLast &&
  sameList(a.blocks, b.blocks) &&
  // Ids are snapshot indices: a removed earlier notice shifts them without changing this turn's notice objects.
  a.notices.length === b.notices.length &&
  a.notices.every(({ notice, id, key }, index) => {
    const other = b.notices[index]!;
    return other.notice === notice && other.id === id && other.key === key;
  }) &&
  a.completions.length === b.completions.length &&
  a.completions.every(({ notice, key }, index) => {
    const other = b.completions[index]!;
    return other.key === key && sameCompletion(other.notice, notice);
  }) &&
  a.completionsBefore.length === b.completionsBefore.length &&
  a.completionsBefore.every((notice, index) => sameCompletion(notice, b.completionsBefore[index]!)) &&
  sameList(a.live, b.live) &&
  a.entries.length === b.entries.length &&
  a.entries.every((entry, index) => {
    const other = b.entries[index]!;
    return entry.kind === 'message'
      ? other.kind === 'message' && other.message === entry.message
      : other.kind === 'tool' && other.tool === entry.tool;
  });

/** Rule 1 and 2: turns are timeline entries grouped by turn, in timeline order. */
function groupEntries(snapshot: WireSnapshot): { readonly turns: Map<string, Entry[]>; readonly unordered: boolean } {
  const turns = new Map<string, Entry[]>();
  const add = (turnId: string | undefined, entry: Entry) => {
    if (!turnId) return;
    const list = turns.get(turnId);
    if (list) list.push(entry);
    else turns.set(turnId, [entry]);
  };
  const shown = (message: WireMessage | undefined): message is WireMessage =>
    message !== undefined && message.role !== 'tool' && message.presentation?.withdrawn !== true;
  if (snapshot.timeline === null) {
    if (snapshot.tools.length > 0) return { turns, unordered: true };
    for (const message of snapshot.messages) if (shown(message)) add(message.turnId, { kind: 'message', message });
    return { turns, unordered: false };
  }
  const messages = new Map(snapshot.messages.map((message) => [message.id, message]));
  const tools = new Map(snapshot.tools.map((tool) => [tool.executionId, tool]));
  for (const entry of snapshot.timeline) {
    if (entry.kind === 'message') {
      const message = messages.get(entry.id);
      if (shown(message)) add(message.turnId, { kind: 'message', message });
    } else {
      // A result with no call stays in unmatchedToolResults; it is not a card (rule 5).
      const tool = tools.get(entry.id);
      if (tool) add(tool.turnId, { kind: 'tool', tool });
    }
  }
  return { turns, unordered: false };
}

/** Rule 5: one command per execution. */
function command(tool: WireTool, result: WireTurnResult | undefined): Term2Command {
  const input = tool.input;
  const argumentsText = typeof input === 'string' ? input : input === undefined ? undefined : JSON.stringify(input);
  const status: Term2Command['status'] =
    tool.status === 'completed'
      ? tool.isError
        ? 'failed'
        : 'completed'
      : tool.status === 'called' || tool.status === 'started'
      ? !result
        ? tool.status === 'called'
          ? 'pending'
          : 'running'
        : result.outcome === 'failed'
        ? 'failed'
        : result.outcome === 'completed'
        ? 'unknown'
        : 'aborted'
      : 'unknown';
  const output = typeof tool.output === 'string' ? tool.output : undefined;
  return {
    callId: tool.executionId,
    toolName: tool.toolName,
    nativeTool: tool as unknown as Readonly<Record<string, unknown>>,
    status,
    ...(argumentsText !== undefined ? { argumentsText } : {}),
    ...(output !== undefined && !tool.isError ? { output: cap(output, TEXT_CAP) } : {}),
    ...(output !== undefined && tool.isError ? { error: cap(output, COMMAND_ERROR_CAP) } : {}),
  };
}

function presentTurn(turnId: string, inputs: TurnInputs, snapshot: WireSnapshot): Term2TurnView {
  const { entries, notices, completions, completionsBefore, result, blocks, usage, active, interruptedLast } = inputs;
  // Older servers signalled a runtime fault with interrupted status and lastError alone.
  const faultError = snapshot.sessionFault?.error ?? (snapshot.reopenedInterruption ? null : snapshot.lastError);
  const fault = !result && interruptedLast ? faultError ?? undefined : undefined;
  const items: Term2TurnItem[] = [];
  const commands: Term2Command[] = [];
  const texts: string[] = [];
  let userText: string | undefined;
  let userMessageId: string | undefined;
  let userContent: readonly unknown[] | undefined;
  // Where each block goes: after the item its anchor names, or first (rule 8).
  const itemIndexOf = new Map<string, number>();
  // Where each notice goes: after its row, even a row that shows no item of its own.
  const endOf = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (index > 0) endOf.set(keyOf(entries[index - 1]!), items.length);
    if (entry.kind === 'tool') {
      commands.push(command(entry.tool, result));
      items.push({ kind: 'tool', executionId: entry.tool.executionId });
      itemIndexOf.set(`tool:${entry.tool.executionId}`, items.length);
      continue;
    }
    const message = entry.message;
    if (message.role === 'user') {
      // Rule 3: the first user message, when nothing precedes it, is the opening bubble; later ones are steers.
      if (index === 0) {
        userText = cap(message.text, TEXT_CAP);
        userMessageId = message.id;
        userContent = message.content;
        itemIndexOf.set(`message:${message.id}`, 0);
      } else if (message.text.length > 0) {
        items.push({ kind: 'user', id: message.id, text: cap(message.text, TEXT_CAP), content: message.content });
        itemIndexOf.set(`message:${message.id}`, items.length);
      }
      continue;
    }
    if (message.text.length === 0) continue;
    // Rule 4.
    texts.push(message.text);
    items.push({
      kind: 'text',
      id: message.id,
      text: cap(message.text, TEXT_CAP),
      ...(message.draft ? { draft: true } : {}),
      ...(message.modelStep !== undefined ? { modelStep: message.modelStep } : {}),
    });
    itemIndexOf.set(`message:${message.id}`, items.length);
  }
  if (entries.length) endOf.set(keyOf(entries.at(-1)!), items.length);
  // Rule 8: accepted blocks after their anchors (inserting from the back keeps earlier positions valid). A notice
  // precedes a block that follows the same row: the block's step began after the line was said.
  const placed: { readonly at: number; readonly order: number; readonly item: Term2TurnItem }[] = [
    ...notices
      // While the turn runs, its note says it is compacting; the started line returns only as the outcome.
      .filter(({ notice }) => !(active && notice.kind === COMPACTION_NOTICE && notice.message === COMPACTING_LINE))
      .map(({ key, notice, id }, order) => ({
        at: endOf.get(key) ?? items.length,
        order: order - notices.length - completions.length,
        item: { kind: 'notice' as const, id, text: cap(notice.message, ERROR_MESSAGE_CAP) },
      })),
    ...completions.map(({ key, notice }, order) => ({
      at: key === null ? 0 : endOf.get(key) ?? items.length,
      order: order - completions.length,
      item: { kind: 'completion' as const, notice },
    })),
    ...blocks.map((block, order) => ({
      at: block.after ? itemIndexOf.get(`${block.after.kind}:${block.after.id}`) ?? 0 : 0,
      order,
      item: {
        kind: 'reasoning' as const,
        id: block.messageId,
        text: cap(block.text, TEXT_CAP),
        ...(block.modelStep !== null ? { modelStep: block.modelStep } : {}),
      },
    })),
  ];
  for (const { at, item } of placed.sort((a, b) => b.at - a.at || b.order - a.order)) items.splice(at, 0, item);
  const liveReasoning = active ? snapshot.liveReasoning ?? '' : '';
  if (active && (liveReasoning.length > 0 || (snapshot.thinking && blocks.length === 0))) {
    const liveItem: Term2TurnItem = {
      kind: 'reasoning',
      id: `live-reasoning:${turnId}`,
      text: cap(liveReasoning, TEXT_CAP),
      streaming: Boolean(snapshot.thinking),
    };
    // Live reasoning preceded the draft text of the same step; place it before a trailing draft so
    // accepting the reasoning block does not move it from below the reply to above it.
    const last = items.at(-1);
    if (last?.kind === 'text' && last.draft) items.splice(items.length - 1, 0, liveItem);
    else items.push(liveItem);
  }

  // Rule 6. A retried turn's outcome belongs to the turn that retried it, so its own failure or stop is not shown.
  const status: Term2TurnView['status'] = result
    ? result.outcome === 'completed' || result.retried
      ? 'completed'
      : result.outcome === 'failed'
      ? 'failed'
      : 'aborted'
    : active && (snapshot.status === 'running' || snapshot.status === 'awaiting_interaction')
    ? 'streaming'
    : interruptedLast
    ? fault
      ? 'failed'
      : 'aborted'
    : 'unknown';
  // Rule 7.
  const terminalError = snapshot.terminal?.turnId === turnId ? snapshot.terminal.error : undefined;
  const error = result?.retried ? undefined : result?.outcome === 'failed' ? result.error ?? terminalError : fault;
  // Rule 9: notes only from snapshot fields, while the turn is active.
  const transientStatus = active ? turnNote(snapshot) : undefined;

  return {
    turnId,
    role: 'assistant',
    ...(userText !== undefined ? { userText } : {}),
    // The successor's opening message is the harness-composed handoff (session-rollover-brief.ts), not the user's words.
    ...(userText?.startsWith('# Continuation briefing\n') ? { rolloverBrief: true as const } : {}),
    ...(userMessageId !== undefined ? { userMessageId } : {}),
    ...(userContent !== undefined ? { userContent } : {}),
    text: cap(texts.join('\n\n'), TEXT_CAP),
    reasoning: cap(liveReasoning || blocks.at(-1)?.text || '', TEXT_CAP),
    status,
    commands,
    items,
    ...(completionsBefore.length ? { completionNoticesBefore: completionsBefore } : {}),
    ...(inputs.backgroundProgress ? { backgroundProgress: true } : {}),
    ...(transientStatus ? { transientStatus } : {}),
    // Rule 10: a turn with no usage entry shows nothing, not zero.
    ...(usage
      ? {
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.inputTokens + usage.outputTokens,
          },
        }
      : {}),
    ...(status === 'failed' ? { error: failureReason(error?.kind) } : {}),
    ...(fault ? { interruptedByFault: true } : {}),
    ...(error?.message?.trim() ? { errorMessage: cap(error.message, ERROR_MESSAGE_CAP) } : {}),
  };
}

function lastTurnId(snapshot: WireSnapshot): string | undefined {
  for (let index = (snapshot.timeline ?? []).length - 1; index >= 0; index -= 1) {
    const entry = snapshot.timeline![index]!;
    const owner =
      entry.kind === 'message'
        ? snapshot.messages.find((message) => message.id === entry.id)?.turnId
        : snapshot.tools.find((tool) => tool.executionId === entry.id)?.turnId;
    if (owner) return owner;
  }
  return undefined;
}

function turnNote(snapshot: WireSnapshot): string | undefined {
  if (snapshot.retry) return `retrying (attempt ${snapshot.retry.attempt}/${snapshot.retry.maxRetries})`;
  const compaction = snapshot.notices.filter((notice) => notice.kind === COMPACTION_NOTICE).at(-1);
  if (compaction?.message === COMPACTING_LINE) return 'compacting context…';
  if (compaction?.message.startsWith('Context compaction failed')) return 'compaction failed';
  return undefined;
}

/** Rule 11: the session status; connection phases come from the store. */
function sessionStatus(
  snapshot: WireSnapshot | null,
  connection: PresentConnection,
  interaction: InteractionProjection,
): Term2ConnectionStatus {
  if (connection.phase === 'reload_required') return 'error';
  if (connection.phase === 'closed') return 'closed';
  if (connection.phase === 'connecting' || !snapshot) return connection.phase === 'idle' ? 'idle' : 'connecting';
  if (connection.phase === 'reconnecting') return 'reconnecting';
  if (interaction) return 'awaiting_interaction';
  return snapshot.status === 'idle' ? 'connected' : snapshot.status;
}

/** Rule 12: the DTO for the first pending request; a request with no DTO is shown as pending and not answerable. */
function presentedInteraction(snapshot: WireSnapshot, interactions: PresentInteractions): InteractionProjection {
  const request = snapshot.pendingInteractions[0] ?? snapshot.pendingBudgets?.[0];
  if (!request) return null;
  return interactions.get(request.requestId) ?? { state: 'unavailable', requestId: request.requestId, turnId: request.turnId };
}

type Branch = NonNullable<WireSnapshot['branches']>[number];
type Transcript = Pick<Branch, 'messages' | 'tools' | 'timeline' | 'turnResults' | 'terminal'> & {
  /** The turn still running, if any; a settled transcript (a rolled-over segment) has none. */
  readonly runningTurnId: string | null;
};
const branchMemo = new WeakMap<object, readonly Term2TurnView[]>();

/** A subagent branch's turns, with the same rules as the root's; a branch with no terminal yet is running. */
function branchTurns(root: WireSnapshot, branch: Branch): readonly Term2TurnView[] {
  return transcriptTurns(root, branch, { ...branch, runningTurnId: branch.terminal ? null : branch.turnId });
}

/** The transcripts a rollover replaced, oldest first; each is settled, so no turn is running. */
function previousSegmentTurns(snapshot: WireSnapshot): readonly (readonly Term2TurnView[])[] {
  return (snapshot.previousSegments ?? []).map((segment) =>
    transcriptTurns(snapshot, segment, { ...segment, terminal: null, runningTurnId: null }),
  );
}

function transcriptTurns(root: WireSnapshot, key: object, branch: Transcript): readonly Term2TurnView[] {
  const known = branchMemo.get(key);
  if (known) return known;
  const scratch: WireSnapshot = {
    ...root,
    status: branch.runningTurnId ? 'running' : 'idle',
    activeTurnId: branch.runningTurnId,
    liveReasoning: undefined,
    thinking: false,
    retry: undefined,
    notices: [],
    messages: branch.messages,
    tools: branch.tools,
    timeline: branch.timeline,
    turnResults: branch.turnResults,
    terminal: branch.terminal,
    reasoningBlocks: [],
    turnUsage: [],
  };
  const results = new Map(branch.turnResults.map((result) => [result.turnId, result]));
  const turns = [...groupEntries(scratch).turns].map(([turnId, entries]) =>
    presentTurn(
      turnId,
      {
        entries,
        notices: [],
        completions: [],
        completionsBefore: [],
        result: results.get(turnId),
        blocks: [],
        usage: undefined,
        active: scratch.activeTurnId === turnId,
        backgroundProgress: false,
        interruptedLast: false,
        live: [],
      },
      scratch,
    ),
  );
  branchMemo.set(key, turns);
  return turns;
}

function lazyProperty<T extends object, K extends keyof T>(target: T, key: K, compute: () => T[K]): void {
  let computed = false;
  let value: T[K];
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (!computed) {
        value = compute();
        computed = true;
      }
      return value;
    },
  });
}

/** The slices of the snapshot the panels read; components never read the snapshot itself. */
function sessionFacts(snapshot: WireSnapshot, isSubscription: (provider: string | undefined) => boolean): Term2SessionFacts {
  const branchesByTask = new Map<string, Branch>();
  for (const branch of snapshot.branches ?? []) branchesByTask.set(branch.taskId, branch);
  const facts: Term2SessionFacts = {
    tasks: snapshot.tasks.map((task) => {
      const branch = branchesByTask.get(task.id) ?? null;
      const entry = { ...task, branch, branchTurns: [] as readonly Term2TurnView[] };
      if (branch) lazyProperty(entry, 'branchTurns', () => branchTurns(snapshot, branch));
      return entry;
    }),
    admissions: snapshot.admissions,
    queue: snapshot.queue,
    queueRevision: snapshot.queueRevision,
    queueState: snapshot.queueState,
    queuePauseReason: snapshot.queuePauseReason ?? null,
    notifications: snapshot.notifications ?? { notices: [], deliveries: [] },
    requestCosts: snapshot.requestCosts ?? [],
    usage: snapshot.usage,
    lastUsage: snapshot.lastUsage ?? null,
    lastSpeed: snapshot.lastSpeed ?? null,
    cost: snapshot.cost,
    activeTurnId: snapshot.activeTurnId,
    activeTurnStartedAt:
      snapshot.activeTurnId !== null ? snapshot.activeTurnStartedAt ?? null : null,
    quota: {
      provider: snapshot.model.provider,
      subscription: isSubscription(snapshot.model.provider),
      windows: {
        fiveHour: snapshot.codexFiveHourQuota
          ? { usedPercent: snapshot.codexFiveHourQuota.usedPercent, resetAt: snapshot.codexFiveHourQuota.resetAt }
          : null,
        weekly: snapshot.codexQuota
          ? { usedPercent: snapshot.codexQuota.usedPercent, resetAt: snapshot.codexQuota.resetAt }
          : null,
      },
    },
    goal: snapshot.goal,
    goalProposal: snapshot.goalProposal ?? null,
    verification: snapshot.verification,
    notices: snapshot.notices,
    tailCompletionNotices: [],
    lastError: snapshot.lastError,
    unorderedTranscript: false,
    rolledOver: snapshot.backingSessionId !== snapshot.sessionId,
    previousSegments: [],
    deferredPreviousSegmentCount: snapshot.deferredPreviousSegmentCount ?? 0,
    deferredBranchTaskIds: snapshot.deferredBranchTaskIds ?? [],
    reviewingApprovals: snapshot.reviewingApprovals ?? [],
    pendingBudgets: snapshot.pendingBudgets ?? [],
  };
  if (snapshot.previousSegments?.length) {
    lazyProperty(facts, 'previousSegments', () => previousSegmentTurns(snapshot));
  }
  return facts;
}

/**
 * Notices as the TUI shows them (projection.ts): each after the visible row at or before the row it followed, a
 * settled draft's anchor following its accepted message. A line whose row left the history (rewound, or a
 * predecessor's after rollover) goes with it; only one with no recorded row, or no order at all, stays loose.
 */
function completionNoticeView(
  notice: NonNullable<WireSnapshot['notifications']>['notices'][number],
  tasks: WireSnapshot['tasks'],
): Term2CompletionNotice {
  const task = tasks.find((item) => notice.taskIds.includes(item.id));
  const outcome = task?.result?.kind;
  const status: Term2CompletionNotice['status'] =
    outcome === 'failed'
      ? 'failed'
      : outcome === 'cancelled'
      ? 'cancelled'
      : outcome === 'interrupted'
      ? 'interrupted'
      : outcome === 'completed'
      ? 'finished'
      : 'ended';
  const label = task?.label ?? task?.name ?? notice.taskIds[0];
  const output = task?.result?.output;
  const reason = task?.result?.error?.message ?? task?.result?.reason;
  return {
    id: notice.id,
    taskKind: task?.kind === 'shell' ? 'shell' : 'task',
    status,
    ...(label ? { label } : {}),
    ...(output ? { output } : {}),
    ...(reason ? { reason } : {}),
  };
}

function placeNotices(
  snapshot: WireSnapshot,
  grouped: ReadonlyMap<string, readonly Entry[]>,
): {
  readonly byTurn: Map<string, PlacedNotice[]>;
  readonly loose: WireNotice[];
  readonly completionsInTurn: Map<string, PlacedCompletion[]>;
  readonly completionsBeforeTurn: Map<string, Term2CompletionNotice[]>;
  readonly tailCompletions: Term2CompletionNotice[];
} {
  const turnOf = new Map([...grouped].flatMap(([turnId, entries]) => entries.map((entry) => [keyOf(entry), turnId] as const)));
  const nearest = new Map<string, string>();
  let visible: string | undefined;
  for (const row of snapshot.timeline ?? []) {
    const key = `${row.kind}:${row.id}`;
    if (turnOf.has(key)) visible = key;
    if (visible) nearest.set(key, visible);
  }
  const accepted = new Map(snapshot.messages.flatMap((message) => (message.replacesDraftId ? [[message.replacesDraftId, message.id]] : [])));
  const resolveAnchor = (after: string): string | undefined => {
    const draft = after.startsWith('message:') ? accepted.get(after.slice('message:'.length)) : undefined;
    return nearest.get(draft ? `message:${draft}` : after);
  };
  const byTurn = new Map<string, PlacedNotice[]>();
  const loose: WireNotice[] = [];
  snapshot.notices.forEach((notice, index) => {
    if (notice.after === undefined || snapshot.timeline === null) return void loose.push(notice);
    const key = resolveAnchor(notice.after);
    if (!key) return;
    const turnId = turnOf.get(key)!;
    byTurn.set(turnId, [...(byTurn.get(turnId) ?? []), { key, notice, id: `notice:${index}` }]);
  });
  const completionsInTurn = new Map<string, PlacedCompletion[]>();
  const completionsBeforeTurn = new Map<string, Term2CompletionNotice[]>();
  const tailCompletions: Term2CompletionNotice[] = [];
  const deliveries = snapshot.notifications?.deliveries ?? [];
  for (const notice of snapshot.notifications?.notices ?? []) {
    if (notice.kind !== 'completion') continue;
    const view = completionNoticeView(notice, snapshot.tasks);
    const delivery = deliveries.find((item) => item.notificationIds.includes(notice.id));
    if (!delivery) {
      tailCompletions.push(view);
      continue;
    }
    if (delivery.after !== undefined && snapshot.timeline !== null) {
      if (!grouped.has(delivery.turnId)) continue;
      const key = resolveAnchor(delivery.after);
      const anchorKey = key && turnOf.get(key) === delivery.turnId ? key : null;
      completionsInTurn.set(delivery.turnId, [...(completionsInTurn.get(delivery.turnId) ?? []), { key: anchorKey, notice: view }]);
      continue;
    }
    if (grouped.has(delivery.turnId)) {
      completionsBeforeTurn.set(delivery.turnId, [...(completionsBeforeTurn.get(delivery.turnId) ?? []), view]);
    } else {
      tailCompletions.push(view);
    }
  }
  return { byTurn, loose, completionsInTurn, completionsBeforeTurn, tailCompletions };
}

/** A completed turn that hands work off is progress, even after the task wakes a later turn. */
function backgroundProgressTurns(snapshot: WireSnapshot): Set<string> {
  const owners = new Set<string>();
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  for (const task of snapshot.tasks) {
    if (
      task.mode === 'background' &&
      task.turnId &&
      (task.status === 'running' || task.status === 'awaiting_interaction' || task.status === 'cancelling')
    ) {
      owners.add(task.turnId);
    }
  }
  const deliveries = new Map(
    (snapshot.notifications?.deliveries ?? []).flatMap((delivery) =>
      delivery.notificationIds.map((id) => [id, delivery.turnId] as const),
    ),
  );
  for (const notice of snapshot.notifications?.notices ?? []) {
    if (notice.kind !== 'completion') continue;
    for (const id of notice.taskIds) {
      const owner = tasks.get(id)?.turnId;
      // A same-turn delivery means the assistant already got the result before replying.
      if (owner && deliveries.get(notice.id) !== owner) owners.add(owner);
    }
  }
  return owners;
}

/**
 * The view for one snapshot. `previous` is the view this returned last time for the same session; unchanged turns
 * are reused from it.
 */
export function present(
  sessionId: string,
  snapshot: WireSnapshot | null,
  interactions: PresentInteractions,
  connection: PresentConnection,
  previous?: Term2SessionView,
  isSubscription: (provider: string | undefined) => boolean = () => false,
  agent?: (AgentPresentation & { readonly decision: InteractionProjection }) | null,
): Term2SessionView {
  const base = {
    sessionId,
    status: 'idle' as Term2ConnectionStatus,
    error: connection.error,
    reloadRequired: connection.phase === 'reload_required',
    ...(connection.replayMode ? { replayMode: connection.replayMode } : {}),
  };
  if (!snapshot) {
    return { ...base, turns: [], pendingInteraction: null, lastAppliedSequence: 0, status: sessionStatus(null, connection, null) };
  }
  const pendingInteraction = agent
    ? (connection.phase === 'live' ? agent.decision : null)
    : presentedInteraction(snapshot, interactions);
  const { turns: grouped, unordered } = groupEntries(snapshot);
  const {
    byTurn: noticesByTurn,
    loose,
    completionsInTurn,
    completionsBeforeTurn,
    tailCompletions,
  } = placeNotices(snapshot, grouped);
  const results = new Map((snapshot.turnResults ?? []).map((result) => [result.turnId, result]));
  // A retry has no new user bubble. If it fails before writing a single row, the
  // retained exchange still needs its new outcome. Never revive a rewound turn.
  const latest = snapshot.turnResults?.at(-1);
  if (!unordered && latest && !latest.retried && latest.outcome !== 'completed' &&
      snapshot.terminal?.turnId === latest.turnId && !grouped.has(latest.turnId) &&
      snapshot.turnResults?.at(-2)?.retried && !snapshot.activeTurnId) {
    const retained = Array.from(grouped.keys()).at(-1);
    if (retained && results.get(retained)?.retried) results.set(retained, latest);
  }
  const progressTurns = backgroundProgressTurns(snapshot);
  const usageByTurn = new Map((snapshot.turnUsage ?? []).map((entry) => [entry.turnId, entry.usage]));
  const blocksByTurn = new Map<string, WireReasoningBlock[]>();
  for (const block of snapshot.reasoningBlocks ?? []) {
    if (!block.turnId) continue;
    const list = blocksByTurn.get(block.turnId);
    if (list) list.push(block);
    else blocksByTurn.set(block.turnId, [block]);
  }
  const live = [snapshot.liveReasoning, snapshot.thinking, snapshot.retry, snapshot.notices, snapshot.status, snapshot.terminal];
  const cache = previous?.sessionId === sessionId ? memo.get(previous) : undefined;
  const last = snapshot.status === 'interrupted' ? (snapshot.sessionFault ?? snapshot.reopenedInterruption ?? { turnId: lastTurnId(snapshot) }).turnId : undefined;
  const nextCache = new Map<string, { inputs: TurnInputs; turn: Term2TurnView }>();
  const turns: Term2TurnView[] = [];
  for (const [turnId, entries] of grouped) {
    const active = snapshot.activeTurnId === turnId;
    const result = results.get(turnId);
    const inputs: TurnInputs = {
      entries,
      notices: noticesByTurn.get(turnId) ?? [],
      completions: completionsInTurn.get(turnId) ?? [],
      completionsBefore: completionsBeforeTurn.get(turnId) ?? [],
      result,
      blocks: blocksByTurn.get(turnId) ?? [],
      usage: usageByTurn.get(turnId),
      active,
      backgroundProgress: result?.outcome === 'completed' && progressTurns.has(turnId),
      interruptedLast: turnId === last,
      live: active
        ? live
        : [snapshot.terminal?.turnId === turnId ? snapshot.terminal : null, turnId === last ? snapshot.lastError : null],
    };
    const known = cache?.get(turnId);
    const turn = known && sameInputs(known.inputs, inputs) ? known.turn : presentTurn(turnId, inputs, snapshot);
    nextCache.set(turnId, { inputs, turn });
    turns.push(turn);
  }
  const view: Term2SessionView = {
    ...base,
    ...(agent ? { agent: { activity: agent.activity, earlier: agent.earlier, messages: agent.messages } } : {}),
    turns,
    pendingInteraction,
    status: sessionStatus(snapshot, connection, pendingInteraction),
    lastAppliedSequence: snapshot.seq ?? 0,
    session: {
      ...sessionFacts(snapshot, isSubscription),
      notices: loose,
      tailCompletionNotices: tailCompletions,
      unorderedTranscript: unordered,
    },
  };
  memo.set(view, nextCache);
  return view;
}
