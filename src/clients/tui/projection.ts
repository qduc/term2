import { noticeRows } from './notice-rows.js';
import type {
  WireInteraction,
  WireMessage,
  WireSnapshot,
  WireSubmissionRecord,
  WireTool,
  WireUsage,
} from '../../protocol/wire.js';
import { historyReplacedMessage } from '../../protocol/fold/reducer-nested.js';
import { formatReferenceCost, formatSessionCost, summarizeCost } from '../../shared/cost/model-cost.js';
import { subscriptionReferenceCost } from '../../protocol/costs.js';
import { type InteractionView, type Message, type TaskView, type ToolView, type TuiState } from './state.js';

const SILENT_HISTORY_EDITS = new Set(['rewind', 'retry_turn', 'retry_tool', 'compaction'].map(historyReplacedMessage));

const usageText = (usage: WireUsage): string =>
  `${usage.inputTokens} in / ${usage.outputTokens} out (${usage.cachedInputTokens} cached)`;
const modelText = (model: { readonly provider: string; readonly model: string }): string =>
  `${model.provider}/${model.model}`;
/** Derive only from explicit provenance and the exact accepted injected content. */
function skillPresentation(record: WireSubmissionRecord | undefined) {
  const skill = record?.origin?.kind === 'tui' ? record.origin.skill : undefined;
  if (!record || !skill) return undefined;
  const originalTexts = record.originalContent.filter((part) => part.type === 'text');
  const currentTexts = record.content.filter((part) => part.type === 'text');
  if (originalTexts.length !== 1 || currentTexts.length !== 1) return undefined;
  const original = originalTexts[0]!;
  const current = currentTexts[0]!;
  const suffix = skill.request ? `\n\n${skill.request}` : '';
  if (suffix && !original.text.endsWith(suffix)) return undefined;
  const prefix = suffix ? original.text.slice(0, -suffix.length) : original.text;
  if (current.text !== prefix && !current.text.startsWith(`${prefix}\n\n`)) return undefined;
  const request = current.text === prefix ? '' : current.text.slice(prefix.length + 2);
  return {
    name: skill.name,
    prefix,
    request,
    display: `[Skill: ${skill.name}]${request.trim() ? `\n${request}` : ''}`,
  };
}
/** Wire objects are immutable once accepted, so a projection can be reused until the reducer replaces it. */
const cached = <K extends object, V>(build: (key: K) => V): ((key: K) => V) => {
  const views = new WeakMap<K, V>();
  return (key) => {
    let view = views.get(key);
    if (view === undefined) views.set(key, (view = build(key)));
    return view;
  };
};
const messageView = cached(
  (message: WireMessage): Message => ({
    id: message.id,
    turnId: message.turnId,
    role: message.role,
    ...(message.presentation ? { presentation: structuredClone(message.presentation) } : {}),
    text: message.content.length
      ? message.content
          .map((part) =>
            part.type === 'text' ? part.text : message.role === 'user' ? '' : `[image: ${part.mediaType}]`,
          )
          .join('')
      : message.text,
    error: message.isError,
    ...(message.replacesDraftId ? { replacesDraftId: message.replacesDraftId } : {}),
    ...(message.role === 'user'
      ? {
          historyText:
            message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('') || message.text,
          attachments: message.content.filter((part) => part.type === 'image'),
        }
      : {}),
  }),
);
const toolView = cached(
  (tool: WireTool): ToolView => ({
    id: tool.executionId,
    turnId: tool.turnId,
    name: tool.toolName,
    status:
      tool.status === 'called'
        ? 'pending'
        : tool.status === 'started'
        ? 'running'
        : tool.isError || tool.status === 'unknown'
        ? 'failed'
        : 'completed',
    detail: tool.output ?? tool.progress,
    parent: tool.parentExecutionId,
    input: tool.input,
    display: tool.display,
    content: tool.content,
    outcomeUnknown: tool.status === 'unknown',
  }),
);
const taskView = (task: WireSnapshot['tasks'][number]): TaskView => ({
  id: task.id,
  label: task.label ?? task.name ?? task.role ?? task.agentId ?? task.id,
  status: task.status,
  detail: task.text,
  turnId: task.turnId,
  agentId: task.agentId,
  role: task.role,
  wire: task,
});

function interactionView(interaction: WireInteraction, callId: string | undefined): InteractionView {
  return {
    id: interaction.requestId,
    ...(callId ? { callId } : {}),
    kind: interaction.kind,
    title: interaction.summary || interaction.toolName,
    // Structured questions own their current page; raw args expose every page at once.
    detail:
      interaction.kind === 'question' && interaction.questions?.length
        ? undefined
        : [
            interaction.detail,
            interaction.risk && `Risk: ${interaction.risk}`,
            JSON.stringify(interaction.input, null, 2),
          ]
            .filter(Boolean)
            .join('\n'),
    owner: interaction.taskId ?? interaction.parentExecutionId ?? interaction.turnId,
    turnId: interaction.turnId,
    taskId: interaction.taskId,
    choices:
      interaction.kind === 'approval'
        ? [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny (optional reason)' },
            ...interaction.supportedGrants.map((grant) => ({ id: `grant:${grant}`, label: `Grant: ${grant}` })),
          ]
        : [
            { id: 'answer', label: 'Answer (text required)' },
            { id: 'stop', label: 'Stop after resolving question' },
          ],
    acceptsText: true,
    questions: interaction.questions,
    supportedGrants: interaction.supportedGrants,
    toolName: interaction.toolName,
    input: interaction.input,
    summary: interaction.summary,
    ...(interaction.presentation ? { presentation: interaction.presentation } : {}),
    ...(interaction.review ? { review: interaction.review } : {}),
    ...(callId ? { callId } : {}),
  };
}

/** Legacy printed reducer notices as system messages in the transcript; the reducer anchors each to the row it followed. */
const noticeText = (notice: { readonly kind: string; readonly message: string }): string =>
  notice.kind === 'history_replaced' || notice.kind === 'context_compaction' || notice.kind === 'retrying'
    ? notice.message
    : `${notice.kind}: ${notice.message}`;

/** An anchor as a timeline key, following a streaming draft replaced by its accepted message. */
function settledAnchor(after: string, messages: readonly WireMessage[]): string {
  const prefix = 'message:';
  if (!after.startsWith(prefix)) return after;
  const draft = after.slice(prefix.length);
  const accepted = messages.find((message) => message.replacesDraftId === draft);
  return accepted ? `${prefix}${accepted.id}` : after;
}

/** The renderable notices as transcript system rows, spliced in after the accepted row each followed. */
function projectNotices(
  snapshot: WireSnapshot,
  timeline: WireSnapshot['timeline'],
): { readonly messages: readonly Message[]; readonly timeline: WireSnapshot['timeline'] } {
  const shown = snapshot.notices.filter(
    (notice) =>
      !(notice.kind === 'history_replaced' && SILENT_HISTORY_EDITS.has(notice.message)) &&
      notice.kind !== 'memory_global_snapshot',
  );
  const next = timeline ? [...timeline] : null;
  const inserted = new Set<string>();
  const messages: Message[] = [];
  shown.forEach((notice, index) => {
    const id = `notice:${index}`;
    if (next) {
      if (notice.after !== undefined) {
        const anchor = settledAnchor(notice.after, snapshot.messages);
        const found = next.findIndex((item) => `${item.kind}:${item.id}` === anchor);
        // A line whose anchor left the history (rewound or retried away) goes with it, as legacy truncates its
        // system lines; only a notice with no recorded anchor is appended at the end.
        if (found < 0) return;
        let at = found + 1;
        // Keep append order among notices that follow the same row.
        while (at < next.length && inserted.has(next[at]!.id)) at++;
        next.splice(at, 0, { kind: 'message', id });
      } else next.push({ kind: 'message', id });
      inserted.add(id);
    }
    // Role `system` keeps notices out of reply-consuming views (`use-handoff` takes the last assistant reply).
    messages.push({ id, role: 'system', text: noticeText(notice), localSystem: true });
  });
  return { messages, timeline: next ?? timeline };
}

const shallowEqual = (a: object, b: object): boolean => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => (a as never)[k] === (b as never)[k]);
};
const lastLists = new Map<string, { messages: readonly Message[]; tools: readonly ToolView[]; timeline: unknown }>();
/** Keep a list's identity when nothing in it changed, so memoised consumers skip per-token history scans. */
const sameList = <T>(previous: readonly T[] | undefined, next: readonly T[], equal: (a: T, b: T) => boolean) =>
  previous && previous.length === next.length && next.every((item, i) => equal(previous[i]!, item)) ? previous : next;

/** Project the direct wire snapshot at the host's attachment cut. */
/** Legacy prints nothing after a rewind or a compaction beyond the command's own lines. */
const shownAt = new Map<string, { tick: number; waiting: Set<string>; held: Set<string>; at: Map<string, number> }>();
/**
 * Legacy appends a call's row when it starts. A call that waits on the user (a question or an approval) starts only
 * once every decision pending in its batch is made, so until then it has no entry here.
 */
function toolShownAt(snapshot: WireSnapshot, noticeRows: readonly ToolView[]): ReadonlyMap<string, number> {
  const memory = shownAt.get(snapshot.sessionId) ?? {
    tick: 0,
    waiting: new Set<string>(),
    held: new Set<string>(),
    at: new Map<string, number>(),
  };
  shownAt.set(snapshot.sessionId, memory);
  memory.tick += 1;
  const waiting = new Set(snapshot.pendingInteractions.flatMap((request) => request.executionId ?? []));
  for (const id of memory.waiting) if (!waiting.has(id)) memory.held.add(id);
  for (const id of [...waiting, ...memory.held]) memory.at.delete(id);
  if (!waiting.size) {
    for (const id of memory.held) memory.at.set(id, memory.tick);
    memory.held.clear();
  }
  for (const tool of snapshot.tools)
    if (!memory.at.has(tool.executionId) && !waiting.has(tool.executionId) && !memory.held.has(tool.executionId))
      memory.at.set(tool.executionId, memory.tick);
  // Notice rows are drawn from a delivered turn and never wait on a decision; without an entry they'd count as
  // undecided and never draw. Recorded in the same map, so its identity stays stable for memoised consumers.
  for (const row of noticeRows) if (!memory.at.has(row.id)) memory.at.set(row.id, memory.tick);
  memory.waiting = waiting;
  return memory.at;
}

/**
 * The step's accepted summary arrives when its response completes, before the reply replaces its draft and before
 * the turn ends. Its block records the entry the reasoning followed, so the live frame can keep it above that reply.
 */
function acceptedReasoning(snapshot: WireSnapshot): TuiState['acceptedReasoning'] {
  if (!snapshot.activeTurnId || !snapshot.reasoning || snapshot.liveReasoning !== undefined) return undefined;
  const blocks = snapshot.reasoningBlocks ?? [];
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    if (block.turnId !== snapshot.activeTurnId) continue;
    return block.text === snapshot.reasoning ? { after: block.after } : undefined;
  }
  return undefined;
}

export function projectSnapshot(snapshot: WireSnapshot): TuiState {
  const drafts: Record<string, string> = {};
  const messages: Message[] = [];
  const submissions = new Map<string, WireSubmissionRecord>();
  for (const entry of snapshot.submissions ?? [])
    if (!submissions.has(entry.messageId)) submissions.set(entry.messageId, entry);
  for (const message of snapshot.messages) {
    // The engine finalizes interrupted stream text with this deterministic ID before admitting a steer.
    // Keep the marker in the projection so it survives replay without changing stored message text.
    const live =
      snapshot.activeTurnId !== null && (message.turnId === undefined || message.turnId === snapshot.activeTurnId);
    const interrupted =
      !(message.draft && live) &&
      message.presentation?.withdrawn !== true &&
      message.role === 'assistant' &&
      message.turnId !== undefined &&
      message.modelStep !== undefined &&
      message.id === `${message.turnId}-model-${message.modelStep}-partial`;
    const view = { ...messageView(message), ...(interrupted ? { interrupted: true } : {}) };
    const skill = message.role === 'user' ? skillPresentation(submissions.get(message.id)) : undefined;
    if (message.role === 'user' && skill) {
      view.text = skill.display;
      view.historyText = `/skills ${skill.name}${skill.request ? ` ${skill.request}` : ''}`;
    }
    // Only the active turn's partial text is a live draft. A cancelled turn's partial reply never gets a final
    // message; it stays where it was said, in the timeline, instead of sinking below every later message.
    if (message.draft && message.role === 'assistant' && live && !interrupted) drafts[message.id] = view.text;
    else messages.push(view);
  }
  const notices = noticeRows(snapshot, snapshot.timeline);
  const transcript = projectNotices(snapshot, notices.timeline);
  const before = lastLists.get(snapshot.sessionId);
  const stableMessages = sameList(
    before?.messages,
    transcript.messages.length ? [...messages, ...transcript.messages] : messages,
    shallowEqual,
  ) as Message[];
  const stableTools = sameList(
    before?.tools,
    [...snapshot.tools.map(toolView), ...notices.tools],
    (a, b) => a === b,
  ) as ToolView[];
  const stableTimeline = (
    transcript.timeline
      ? sameList(before?.timeline as typeof transcript.timeline | undefined, transcript.timeline, shallowEqual)
      : transcript.timeline
  ) as typeof snapshot.timeline;
  lastLists.set(snapshot.sessionId, { messages: stableMessages, tools: stableTools, timeline: stableTimeline });
  // The host appends the successful snapshot report last. Keep preceding notices and snapshot failures visible.
  const terminalNotice = snapshot.terminal?.notice?.replace(
    /(?:^|\n\n)Workspace snapshot before this turn: refs\/snapshots\/[\s\S]*$/,
    '',
  );
  const accepted = acceptedReasoning(snapshot);
  return {
    sessionId: snapshot.sessionId,
    status: snapshot.status,
    activeTurnId: snapshot.activeTurnId,
    terminalOutcome: snapshot.terminal?.outcome,
    model: modelText(snapshot.model),
    messages: stableMessages,
    timeline: stableTimeline,
    drafts,
    // Reasoning is live turn activity, not a settled transcript message.
    reasoning: snapshot.activeTurnId && snapshot.reasoning ? { [snapshot.activeTurnId]: snapshot.reasoning } : {},
    ...(accepted ? { acceptedReasoning: accepted } : {}),
    thinking: Boolean(snapshot.activeTurnId && snapshot.thinking),
    tools: stableTools,
    toolShownAt: toolShownAt(snapshot, notices.tools),
    unmatchedTools: snapshot.unmatchedToolResults ?? [],
    budgets: snapshot.pendingBudgets ?? [],
    commands: snapshot.commands ?? [],
    interactions: snapshot.pendingInteractions.map((interaction) =>
      interactionView(interaction, snapshot.tools.find((tool) => tool.executionId === interaction.executionId)?.callId),
    ),
    ...(snapshot.reviewingApprovals?.length ? { reviewing: snapshot.reviewingApprovals } : {}),
    queue: snapshot.queue.map((entry) => {
      const skill = skillPresentation(submissions.get(entry.messageId));
      return {
        id: entry.messageId,
        text: entry.text,
        delivery: entry.delivery,
        content: entry.content,
        ...(skill ? { displayText: skill.display, skillEdit: { prefix: skill.prefix, request: skill.request } } : {}),
      };
    }),
    queueState: snapshot.queueState,
    queuePauseReason: snapshot.queuePauseReason,
    tasks: snapshot.tasks.map(taskView),
    // Reducer notices are transcript rows now (see transcriptNotices); only the terminal line stays live.
    notices: terminalNotice ? [terminalNotice] : [],
    usage: usageText(snapshot.usage),
    codexQuota: snapshot.codexQuota,
    codexFiveHourQuota: snapshot.codexFiveHourQuota,
    ...(snapshot.retry ? { retry: snapshot.retry } : {}),
    speed: snapshot.lastSpeed,
    lastUsage: snapshot.lastUsage,
    sessionUsage: snapshot.usage,
    cost: snapshot.requestCosts?.length
      ? [
          formatSessionCost(summarizeCost(snapshot.requestCosts.map(({ record }) => record))),
          formatReferenceCost(subscriptionReferenceCost(snapshot.requestCosts.map(({ record }) => record))),
        ]
          .filter(Boolean)
          .join(' · ') || undefined
      : snapshot.cost
      ? `${snapshot.cost.currency} ${snapshot.cost.totalUsd.toFixed(4)}`
      : undefined,
    goal: snapshot.goal ? `${snapshot.goal.status}: ${snapshot.goal.text}` : undefined,
    verification: snapshot.verification
      ? `${snapshot.verification.status}${snapshot.verification.message ? `: ${snapshot.verification.message}` : ''}`
      : undefined,
    // A failed /compact is reported once, by its 'Context compaction failed:' line, as in legacy.
    lastError: (snapshot.commands ?? []).some(
      (receipt) =>
        receipt.request.operation.kind === 'compact' &&
        receipt.outcome?.kind === 'rejected' &&
        receipt.outcome.message === snapshot.lastError?.message,
    )
      ? undefined
      : snapshot.lastError?.message,
    canRetry: snapshot.retryEligibility.turn,
  };
}
