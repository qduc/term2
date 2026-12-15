import { chatTitle } from '../shared/conversation/chat-title.js';
/** Encode the direct public read model for the private HTTP client; never replay provider history. */
import type { WireSnapshot, WireTool } from '../protocol/wire.js';
import { activeTaskStatus } from '../session/activity.js';
import type { Principal, ServerSessionPresentation, SessionMetadata } from './server-contracts.js';
import { ServerHttpError } from './server-errors.js';
import type { ServerInteractions } from './server-interactions.js';

const BODY_BUDGET = 2 * 1024 * 1024;
const TRUNCATED = '[truncated: session transcript size limit]';
type Command = {
  callId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed' | 'unknown';
  output?: string;
  error?: string;
};
type Message = { id: string; role: 'user' | 'bot'; text: string; commands?: Command[] };
/** Dates/workspace/retention come from a read-only direct-store capability, not invented transport state.
 * Missing durable cursor fields fail explicitly instead of emitting a BFF-incompatible null/zero.
 */
export async function projectServerSession(
  snapshot: WireSnapshot,
  principal: Principal,
  presentation: ServerSessionPresentation,
  interactions: ServerInteractions,
): Promise<Record<string, unknown>> {
  const metadata = await presentation.metadata(principal, snapshot);
  if (snapshot.seq === null || metadata.earliestReplayableSequence === null)
    throw new ServerHttpError(
      503,
      'projection_unavailable',
      'gateway session projection requires direct Session durable and retention cursors',
      true,
    );
  const pending = snapshot.pendingInteractions[0];
  const budget = snapshot.pendingBudgets?.[0];
  return {
    ...sessionListItem(snapshot, metadata),
    earliestReplayableSequence: metadata.earliestReplayableSequence,
    projectionSequence: snapshot.seq,
    transcript: { messages: transcriptMessages(snapshot), updatedAt: metadata.updatedAt },
    interaction: pending
      ? { state: 'pending', interaction: interactions.project(snapshot.sessionId, pending), turnId: pending.turnId }
      : budget
      ? { state: 'pending', interaction: interactions.projectBudget(budget), turnId: budget.turnId }
      : null,
  };
}
export type DerivedSnapshotSummary = {
  readonly status: WireSnapshot['status'];
  readonly awaitingKind?: 'approval' | 'question' | 'budget';
  readonly title?: string;
  readonly model?: { readonly provider: string; readonly model: string };
  readonly latestSequence: number;
  readonly pendingInteractionCount: number;
  readonly activeBackgroundTaskCount: number;
};

/** Normative Client API §5.1 status precedence + summary derivation from a WireSnapshot. */
export function deriveSnapshotSummary(snapshot: WireSnapshot): DerivedSnapshotSummary {
  // A rollover moves the transcript into previousSegments; the chat's opening messages are in the oldest one.
  const title = chatTitle(
    [...(snapshot.previousSegments ?? []).flatMap((segment) => segment.messages), ...snapshot.messages]
      .filter((message) => message.role === 'user')
      .map((message) => {
        const content = message.content;
        if (!content?.length) return { text: message.text };
        return {
          text: content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
          hasImage: content.some((part) => part.type === 'image'),
        };
      }),
  );
  const pendingBudgets = snapshot.pendingBudgets?.length ?? 0;
  const pendingInteractions = snapshot.pendingInteractions.length;
  const pendingInteractionCount = pendingInteractions + pendingBudgets;
  const activeBackgroundTaskCount = (snapshot.tasks ?? []).filter((task) => activeTaskStatus(task.status)).length;
  let status: WireSnapshot['status'] = snapshot.status;
  let awaitingKind: 'approval' | 'question' | 'budget' | undefined;
  if (snapshot.status === 'closed') {
    status = 'closed';
  } else if (pendingBudgets > 0) {
    status = 'awaiting_interaction';
    awaitingKind = 'budget';
  } else if (pendingInteractions > 0) {
    status = 'awaiting_interaction';
    awaitingKind = snapshot.pendingInteractions[0]?.kind === 'question' ? 'question' : 'approval';
  } else if (snapshot.status === 'running') {
    status = 'running';
  } else if (snapshot.status === 'interrupted') {
    status = 'interrupted';
  } else {
    status = 'idle';
  }
  return {
    status,
    ...(awaitingKind ? { awaitingKind } : {}),
    ...(title ? { title } : {}),
    ...(snapshot.model ? { model: { provider: snapshot.model.provider, model: snapshot.model.model } } : {}),
    latestSequence: snapshot.seq ?? 0,
    pendingInteractionCount,
    activeBackgroundTaskCount,
  };
}

export function sessionListItem(snapshot: WireSnapshot, metadata: SessionMetadata) {
  const summary = deriveSnapshotSummary(snapshot);
  return {
    id: snapshot.sessionId,
    workspaceId: metadata.workspaceId,
    status: summary.status,
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    latestSequence: snapshot.seq,
    ...(summary.title ? { title: summary.title } : {}),
    ...(summary.model ? { model: summary.model } : {}),
  };
}
function transcriptMessages(snapshot: WireSnapshot): Message[] {
  const result: Message[] = [];
  const commandTurns = new Set<string>();
  if (snapshot.tools.length && snapshot.timeline === null)
    throw new ServerHttpError(
      503,
      'projection_unavailable',
      'gateway tool transcript requires the authoritative direct Session timeline',
      true,
    );
  const byId = new Map(snapshot.messages.map((message) => [message.id, message]));
  const toolsById = new Map(snapshot.tools.map((tool) => [tool.executionId, tool]));
  const commandsByTurn = new Map<string, Command[]>();
  // Tool order comes from the accepted mixed timeline, not the runtime's separate tool array.
  for (const entry of snapshot.timeline ?? []) {
    if (entry.kind !== 'tool') continue;
    const tool = toolsById.get(entry.id);
    if (!tool) return incompleteTimeline();
    const commands = commandsByTurn.get(tool.turnId) ?? [];
    commands.push(commandCard(tool));
    commandsByTurn.set(tool.turnId, commands);
  }
  const replyTurns = new Set(
    snapshot.messages.flatMap((message) => (message.role === 'assistant' && message.turnId ? [message.turnId] : [])),
  );
  const ordered =
    snapshot.timeline ?? snapshot.messages.map((message) => ({ kind: 'message' as const, id: message.id }));
  for (const entry of ordered) {
    if (entry.kind === 'tool') {
      const tool = toolsById.get(entry.id);
      if (!tool) return incompleteTimeline();
      if (replyTurns.has(tool.turnId) || commandTurns.has(tool.turnId)) continue;
      // A tool-only or stopped-before-text turn still has cards. This is a deterministic
      // presentation row at the accepted tool boundary, not an invented assistant message/fact.
      result.push({
        id: projectionText(`tools-${tool.turnId}`, 256),
        role: 'bot',
        text: '',
        commands: commandsByTurn.get(tool.turnId)?.slice(0, 64),
      });
      commandTurns.add(tool.turnId);
      continue;
    }
    const message = byId.get(entry.id);
    if (!message) return incompleteTimeline();
    if (message.role === 'tool') continue;
    if (snapshot.tools.length && message.role === 'assistant' && !message.turnId)
      throw new ServerHttpError(
        503,
        'projection_unavailable',
        'gateway tool transcript requires accepted message-to-turn correlation',
        true,
      );
    const turnId = message.turnId;
    const commands =
      message.role === 'assistant' && turnId && !commandTurns.has(turnId)
        ? (commandsByTurn.get(turnId) ?? []).slice(0, 64)
        : [];
    if (commands.length && turnId) commandTurns.add(turnId);
    result.push({
      id: projectionText(message.id, 256),
      role: message.role === 'user' ? 'user' : 'bot',
      text: projectionText(message.text, 16_384),
      ...(commands.length ? { commands } : {}),
    });
  }
  const kept = result.slice(-200);
  let remaining = BODY_BUDGET;
  const fit = (value: string | undefined, max: number): string | undefined => {
    if (value === undefined) return undefined;
    if (value.length <= remaining) {
      remaining -= value.length;
      return value;
    }
    const take = Math.max(0, Math.min(remaining, max - TRUNCATED.length - 1));
    remaining = 0;
    return take ? `${value.slice(0, take)}\n${TRUNCATED}` : TRUNCATED;
  };
  for (const message of [...kept].reverse()) {
    for (const command of [...(message.commands ?? [])].reverse()) {
      command.error = fit(command.error, 10_000);
      command.output = fit(command.output, 16_384);
    }
  }
  return kept;
}
function commandCard(tool: WireTool): Command {
  const output = commandText(tool.output, 16_384);
  const error = tool.isError ? commandText(tool.output, 10_000) : undefined;
  return {
    callId: tool.executionId,
    toolName: projectionText(tool.toolName, 256),
    status:
      tool.status === 'called' || tool.status === 'started'
        ? 'running'
        : tool.status === 'unknown'
        ? 'unknown'
        : tool.isError
        ? 'failed'
        : 'completed',
    ...(output && output !== error ? { output } : {}),
    ...(error ? { error } : {}),
  };
}
function projectionText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\u0000\u007f]/gu, '\uFFFD');
}
function commandText(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const bounded = projectionText(text, max);
  return /^Bearer\s+|^sk-[A-Za-z0-9]/u.test(bounded) ? '[output withheld: looks like a credential]' : bounded;
}

function incompleteTimeline(): never {
  throw new ServerHttpError(503, 'projection_unavailable', 'direct transcript timeline is incomplete', true);
}
