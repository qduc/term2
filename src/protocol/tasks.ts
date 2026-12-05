/** Mapping of the committed M4 helper data, not a task runner or durable owner.
 * Session must accept/validate these facts and expose task state before production use.
 */
import { reviewedInteraction } from './review-projection.js';
import type {
  DirectBackgroundFact,
  DirectTaskInteraction,
  DirectTaskResult,
  DirectTaskState,
} from '../session/background/background-types.js';
import type { WireEvent, WireSnapshot, WireTask, WireTaskOwner, WireTaskResult, WireToolUseCount } from './wire.js';
import { parseWireOrigin } from './parse.js';
import { publicInteraction } from './public.js';

type LifecycleTask = Omit<WireTask, 'progress'> & { readonly progress?: never };
type TaskChanged = Extract<WireEvent, { type: 'task_changed' }>;
type TaskFactEvent =
  | Extract<WireEvent, { type: 'interaction_opened' | 'interaction_resolved' }>
  | (Omit<TaskChanged, 'payload'> & {
      readonly payload: Omit<TaskChanged['payload'], 'task'> & { readonly task: LifecycleTask };
    });

/** Known public output only. Never expose a nested provider transcript or arbitrary result value. */
function output(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (typeof data.output === 'string') return data.output;
  if (!Array.isArray(data.items)) return undefined;
  const texts: string[] = [];
  for (const item of data.items) {
    if (!item || item.type !== 'assistant_message' || !Array.isArray(item.content)) continue;
    const text = item.content
      .filter(
        (part: unknown) =>
          part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'text' &&
          'text' in part &&
          typeof part.text === 'string',
      )
      .map((part: { text: string }) => part.text)
      .join('');
    if (text) texts.push(text);
  }
  return texts.length ? texts.join('\n') : undefined;
}
function toolUseCounts(value: unknown): readonly WireToolUseCount[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = (value as Record<string, unknown>).toolUseCounts;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const counts: WireToolUseCount[] = [];
  const names = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return undefined;
    const { toolName, count } = item as Record<string, unknown>;
    if (typeof toolName !== 'string' || toolName.length === 0 || names.has(toolName)) return undefined;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return undefined;
    names.add(toolName);
    counts.push({ toolName, count });
  }
  return counts;
}
function publicTaskResult(result: DirectTaskResult): WireTaskResult {
  const text = 'value' in result ? output(result.value) : undefined;
  const counts = 'value' in result ? toolUseCounts(result.value) : undefined;
  return {
    kind: result.kind,
    ...(text !== undefined ? { output: text } : {}),
    ...(counts !== undefined ? { toolUseCounts: counts } : {}),
    ...(result.kind === 'failed'
      ? {
          error: {
            kind: result.error.kind,
            message: result.error.message,
            retryable: result.error.retryable,
            ...(result.error.retryAfterMs !== undefined ? { retryAfterMs: result.error.retryAfterMs } : {}),
          },
        }
      : {}),
    ...(result.kind === 'interrupted' ? { reason: result.reason } : {}),
  };
}
/** Only actual descriptor fields are copied; workspace paths and nested items remain private. */
function publicTask(task: DirectTaskState): LifecycleTask {
  const result = task.result ? publicTaskResult(task.result) : undefined;
  return {
    id: task.taskId,
    sessionId: task.sessionId,
    turnId: task.parentTurnId,
    ...(task.parentExecutionId ? { parentExecutionId: task.parentExecutionId } : {}),
    ...(task.sourceCallId ? { sourceCallId: task.sourceCallId } : {}),
    ...(task.origin ? { origin: parseWireOrigin(task.origin) } : {}),
    kind: task.kind,
    label: task.label,
    ...(task.input !== undefined ? { input: task.input } : {}),
    ...(task.name ? { name: task.name } : {}),
    ...(task.role ? { role: task.role } : {}),
    ...(task.kind === 'subagent' ? { agentId: task.taskId } : {}),
    ...(task.model ? { model: { provider: task.model.provider, model: task.model.model } } : {}),
    mode: task.mode,
    status: task.status === 'waiting_for_answer' ? 'awaiting_interaction' : task.status,
    ...(task.pendingQuestion ? { pendingQuestion: structuredClone(task.pendingQuestion) } : {}),
    startedAt: task.startedAt,
    lastActivityAt: task.lastActivityAt,
    ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
    // An explicit empty terminal projection clears earlier transient text when
    // this descriptor is synchronized over a live task.
    ...(result ? { result, text: result.output } : {}),
  };
}
/** Carry accepted descriptor ownership without publishing workspace or private result data. */
function publicTaskOwner(task: WireTask): WireTaskOwner {
  return {
    id: task.id,
    turnId: task.turnId,
    sessionId: task.sessionId,
    ...(task.parentExecutionId ? { parentExecutionId: task.parentExecutionId } : {}),
    ...(task.sourceCallId ? { sourceCallId: task.sourceCallId } : {}),
    ...(task.origin ? { origin: task.origin } : {}),
    ...(task.kind ? { kind: task.kind } : {}),
    ...(task.name ? { name: task.name } : {}),
    ...(task.role ? { role: task.role } : {}),
  };
}
/** The request keeps its real child turn; its owner retains the accepted parent/role. */
function publicTaskInteraction(request: DirectTaskInteraction, task: WireTask) {
  return { ...publicInteraction(request), taskOwner: publicTaskOwner(task) };
}
/** Reopen/poisoned writer cannot observe an unfinished task's outcome. Never overwrite an accepted result. */
export function withInterruptedTasks(
  tasks: readonly WireTask[],
  captured: readonly DirectTaskState[] | undefined,
): readonly WireTask[] {
  const interrupted = captured?.filter((task) => task.status === 'interrupted' && task.result?.kind === 'interrupted');
  if (!interrupted?.length) return tasks;
  const ids = new Set<string>(interrupted.map((task) => task.taskId));
  return tasks.map((task) =>
    ids.has(task.id) && !task.result
      ? {
          ...task,
          status: 'interrupted',
          outcomeUnobserved: true,
          pendingQuestion: undefined,
          result: { kind: 'interrupted', reason: 'outcome_unobserved' },
          text: undefined,
        }
      : task,
  );
}
/** An accepted task fact's events; a request the session's review approved or refused is never published as open. */
export function taskFactEvents(fact: DirectBackgroundFact, state: WireSnapshot, seq: number): readonly TaskFactEvent[] {
  return fact.type === 'task_interaction_opened' && (fact.review?.approved || fact.review?.refused)
    ? []
    : [taskFactEvent(fact, state, seq)];
}
/**
 * The task as a lifecycle event publishes it. `progress` is a live read model: the reducer
 * appends every streamed task_progress chunk to it, so it holds the task's whole raw output.
 * Spreading it into each lifecycle event resent that output with every status change (hundreds
 * of KB per event for a subagent reading large files). Subscribers already received it as
 * task_progress chunks, and reducers keep it across lifecycle changes (`withToolTracking`).
 */
function lifecycleTask(task: WireTask): LifecycleTask {
  const { progress: _progress, ...rest } = task;
  return rest;
}
/** One accepted task fact maps to one cursor-addressable event, never a root answer. */
function taskFactEvent(fact: DirectBackgroundFact, state: WireSnapshot, seq: number): TaskFactEvent {
  const base = { sessionId: state.sessionId, seq };
  if (fact.type === 'task_started') {
    return {
      ...base,
      turnId: fact.task.parentTurnId,
      type: 'task_changed',
      payload: {
        change: fact.type,
        at: fact.task.startedAt,
        task: publicTask({
          ...fact.task,
          mode: fact.mode,
          status: 'running',
          lastActivityAt: fact.task.startedAt,
          pendingInteractions: [],
        }),
      },
    };
  }
  const taskId = fact.type === 'task_interaction_opened' ? fact.request.taskId : fact.taskId;
  const task = state.tasks.find((task) => task.id === taskId);
  if (!task) throw new Error('Task fact has no projected task identity');
  if (fact.type === 'task_interaction_opened') {
    return {
      ...base,
      turnId: task.turnId ?? null,
      type: 'interaction_opened',
      payload: { interaction: reviewedInteraction(publicTaskInteraction(fact.request, task), fact.review)! },
    };
  }
  if (fact.type === 'task_interaction_closed') {
    return {
      ...base,
      turnId: task.turnId ?? null,
      type: 'interaction_resolved',
      payload: {
        taskId: fact.taskId,
        taskOwner: publicTaskOwner(task),
        requestId: fact.requestId,
        resolution: fact.resolution.kind === 'decision' ? fact.resolution.decision : fact.resolution,
        ...(fact.resolutionSource
          ? {
              provenance: {
                source: fact.resolutionSource,
                ...(fact.automaticApproval !== undefined ? { automaticApproval: fact.automaticApproval } : {}),
              },
            }
          : {}),
      },
    };
  }
  if (fact.type === 'task_question_opened' || fact.type === 'task_question_closed') {
    const next: LifecycleTask = {
      ...lifecycleTask(task),
      lastActivityAt: fact.at,
      pendingQuestion: fact.type === 'task_question_opened' ? fact.question : undefined,
      status:
        task.status === 'cancelling'
          ? 'cancelling'
          : fact.type === 'task_question_opened' ||
            state.pendingInteractions.some((request) => request.taskId === taskId)
          ? 'awaiting_interaction'
          : 'running',
    };
    return {
      ...base,
      turnId: task.turnId ?? null,
      type: 'task_changed',
      payload: { change: fact.type, at: fact.at, task: next },
    };
  }
  let next: LifecycleTask;
  switch (fact.type) {
    case 'task_backgrounded':
      next = { ...lifecycleTask(task), mode: 'background' };
      break;
    case 'task_stop_requested':
      next = { ...lifecycleTask(task), status: 'cancelling' };
      break;
    case 'task_finished': {
      const result = publicTaskResult(fact.result);
      // Streamed progress is not a settled result, including an empty retry.
      next = {
        ...lifecycleTask(task),
        status: result.kind,
        completedAt: fact.at,
        result,
        text: result.output,
      };
      break;
    }
  }
  return {
    ...base,
    turnId: task.turnId ?? null,
    type: 'task_changed',
    payload: { change: fact.type, at: fact.at, task: next },
  };
}
