/** The remote transcript consists of human input and settled answers. Detail references are stable
 * selectors scoped to the caller's authorized session, never paths or a source of authority. */
import { createHash } from 'node:crypto';
import type { WireSnapshot, WireTool } from '../../protocol/wire.js';
import type { AgentActivity, AgentDetail, AgentMessage, AgentStep } from '../../shared/contracts/remote-agent.js';
import { activeTaskStatus } from '../../session/activity.js';
import { userRequest } from '../../shared/types/user-turn.js';

const MAX_TURNS = 8;
const MAX_MESSAGES = 24;
const MAX_ANSWER = 64 * 1024;
const MAX_PROMPT = 4096;
const MAX_WINDOW = 96 * 1024;
const TEXT_PAGE = 8192;
const STEP_PAGE = 20;

function reference(sessionId: string, kind: string, id: string): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, kind, id]))
    .digest('hex')
    .slice(0, 32);
}

/** Truncate UTF-8 on a character boundary. A preview is always identified as such. */
function preview(text: string, bytes: number) {
  const start = text.slice(0, bytes + 1);
  const encoded = Buffer.from(start);
  let end = Math.min(bytes, encoded.length);
  while (end && end < encoded.length && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.toString('utf8', 0, end);
}

function* prompts(snapshot: WireSnapshot) {
  for (const message of snapshot.messages) {
    if (message.role !== 'user' || !message.turnId || message.draft || message.presentation?.withdrawn) continue;
    // A rollover briefing contains internal context, including possible tool history.
    if (message.text.startsWith('# Continuation briefing\n\nPrevious session: `')) continue;
    yield { id: message.id, turnId: message.turnId, text: userRequest(message.text) };
  }
}

function answerId(turnId: string) {
  return `answer:${turnId}`;
}

/** The outcome log is immutable, but a rewind can remove a turn or just its answer.
 * Only a still-visible, accepted assistant message can supply the recorded answer. */
function retainedResults(snapshot: WireSnapshot) {
  const visible = new Map<string, string | null>();
  for (const message of snapshot.messages) {
    if (!message.turnId || message.draft || message.presentation?.withdrawn) continue;
    if (!visible.has(message.turnId)) visible.set(message.turnId, null);
    if (message.role === 'assistant') visible.set(message.turnId, message.text);
  }
  const results = snapshot.turnResults ?? [];
  // A retry reuses the preceding prompt and can fail before writing a message.
  // Keep its outcome only while the exchange that owns this retry is visible.
  let parent = results.length - 2;
  while (parent >= 0 && results[parent]?.retried && !results[parent]?.messages.length) parent--;
  const latest = results.at(-1);
  const retry =
    latest &&
    latest.outcome !== 'completed' &&
    latest.turnId === snapshot.terminal?.turnId &&
    !latest.messages.length &&
    results[parent]?.retried &&
    visible.has(results[parent]!.turnId)
      ? latest
      : undefined;
  return results
    .filter((result) => visible.has(result.turnId) || result === retry)
    .map((result) =>
      !result.finalText || result.finalText === visible.get(result.turnId) ? result : { ...result, finalText: null },
    );
}

export function agentConversation(snapshot: WireSnapshot) {
  const settled = retainedResults(snapshot);
  const turnIds = new Set(settled.slice(-MAX_TURNS).map((result) => result.turnId));
  const current = snapshot.activeTurnId ?? snapshot.sessionFault?.turnId ?? snapshot.reopenedInterruption?.turnId;
  if (current) turnIds.add(current);
  if (turnIds.size > MAX_TURNS) turnIds.delete(turnIds.values().next().value!);
  const results = settled.filter((result) => turnIds.has(result.turnId));
  const byTurn = new Map<string, AgentMessage[]>();
  for (const message of prompts(snapshot)) {
    const turnId = message.turnId;
    if (!turnIds.has(turnId)) continue;
    const rows = byTurn.get(turnId) ?? [];
    rows.push({ id: message.id, turnId, role: 'user', text: message.text });
    byTurn.set(turnId, rows);
  }
  for (const result of results) {
    const { turnId, outcome, finalText } = result;
    if (outcome !== 'completed' || result.retried || !finalText) continue;
    const rows = byTurn.get(turnId) ?? [];
    const steps = snapshot.tools.some((tool) => tool.turnId === turnId)
      ? reference(snapshot.sessionId, 'steps', turnId)
      : undefined;
    rows.push({ id: answerId(turnId), turnId, role: 'assistant', text: finalText, steps });
    byTurn.set(turnId, rows);
  }
  const rows = [...turnIds].flatMap((turnId) => byTurn.get(turnId) ?? []);
  const messages: AgentMessage[] = [];
  let remaining = MAX_WINDOW;
  for (let i = rows.length - 1; i >= 0 && remaining > 0 && messages.length < MAX_MESSAGES; i--) {
    const row = rows[i]!;
    const text = preview(row.text, Math.min(remaining, row.role === 'user' ? MAX_PROMPT : MAX_ANSWER));
    remaining -= Buffer.byteLength(text);
    messages.unshift({
      ...row,
      text,
      ...(text.length < row.text.length ? { more: reference(snapshot.sessionId, row.role, row.id) } : {}),
    });
  }
  const earlier = Boolean(
    snapshot.previousSegments?.length || messages.length < rows.length || results.length < settled.length,
  );
  return { messages, earlier, results, turnId: current ?? settled.at(-1)?.turnId ?? null };
}

function stepStatus(snapshot: WireSnapshot, tool: WireTool): AgentStep['status'] {
  if (tool.isError) return 'failed';
  if (tool.status === 'completed') return 'completed';
  const waiting = snapshot.pendingInteractions.some((request) =>
    request.executionId
      ? request.executionId === tool.executionId
      : request.turnId === tool.turnId && request.toolName === tool.toolName,
  );
  return waiting ? 'waiting' : tool.status;
}

export function agentActivity(snapshot: WireSnapshot, turnId: string | null): AgentActivity {
  let completed = 0;
  let failed = 0;
  let running = 0;
  let currentTool: string | undefined;
  let hasSteps = false;
  for (const tool of snapshot.tools) {
    if (tool.turnId !== turnId) continue;
    hasSteps = true;
    if (tool.status === 'completed') {
      completed++;
      if (tool.isError) failed++;
    } else if (stepStatus(snapshot, tool) === 'started') {
      running++;
      currentTool = tool.toolName.slice(0, 80);
    }
  }
  return {
    turnId,
    completed,
    failed,
    running,
    currentTool,
    background: snapshot.tasks.filter((task) => task.mode === 'background' && activeTaskStatus(task.status)).length,
    pending: snapshot.pendingInteractions.length + (snapshot.pendingBudgets?.length ?? 0),
    ...(turnId && hasSteps ? { steps: reference(snapshot.sessionId, 'steps', turnId) } : {}),
  };
}

function textPage(title: string, value: string, offset: number): AgentDetail | null {
  if (offset > value.length || (offset > 0 && /[\udc00-\udfff]/u.test(value.charAt(offset)))) return null;
  const text = preview(value.slice(offset, offset + TEXT_PAGE + 1), TEXT_PAGE);
  const end = offset + text.length;
  return { kind: 'text', title, text, ...(end < value.length ? { next: end } : {}) };
}

function stepReference(sessionId: string, tool: WireTool) {
  return reference(sessionId, 'tool', JSON.stringify([tool.turnId, tool.executionId]));
}

function stepDescription({ input }: WireTool) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('description' in input)) return;
  return typeof input.description === 'string' ? preview(input.description, 160).trim() || undefined : undefined;
}

function stepsPage(snapshot: WireSnapshot, tools: readonly WireTool[], offset: number): AgentDetail | null {
  if (offset >= tools.length) return null;
  const steps: AgentStep[] = tools.slice(offset, offset + STEP_PAGE).map((tool) => ({
    name: tool.toolName.slice(0, 80),
    ref: stepReference(snapshot.sessionId, tool),
    description: stepDescription(tool),
    status: stepStatus(snapshot, tool),
  }));
  const next = offset + steps.length;
  return { kind: 'steps', steps, ...(next < tools.length ? { next } : {}) };
}

/** A finite read of one selected public result. Never dereference an artifact or an arbitrary filename. */
export function agentDetail(snapshot: WireSnapshot, ref: string, offset: number): AgentDetail | null {
  const { sessionId } = snapshot;
  for (const message of prompts(snapshot)) {
    if (reference(sessionId, 'user', message.id) === ref) return textPage('Your message', message.text, offset);
  }
  for (const result of retainedResults(snapshot)) {
    if (
      result.outcome === 'completed' &&
      !result.retried &&
      result.finalText &&
      reference(sessionId, 'assistant', answerId(result.turnId)) === ref
    )
      return textPage('Answer', result.finalText, offset);
  }
  for (const tool of snapshot.tools) {
    if (reference(sessionId, 'steps', tool.turnId) === ref)
      return stepsPage(
        snapshot,
        snapshot.tools.filter((item) => item.turnId === tool.turnId),
        offset,
      );
    if (stepReference(sessionId, tool) === ref) {
      const input = JSON.stringify(tool.input, null, 2);
      const output = tool.output === undefined ? '' : `\n\nOutput\n${tool.output}`;
      return textPage(tool.toolName.slice(0, 80), `Input\n${input}${output}`, offset);
    }
  }
  return null;
}
