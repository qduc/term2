import type { InteractionRequestId } from '../../tools/index.js';
import type { DirectBackgroundFact, DirectTaskId, DirectTaskState } from './background-types.js';
import { directTaskNotice, type DirectNotificationFact } from '../notices/notifications.js';

/**
 * Pure projection of accepted task facts. Session can fold this alongside its
 * transcript projection; live promises/abort controllers are never recovered.
 * Input must already have passed the owning log's schema/version validation.
 */
export function projectDirectBackground(facts: readonly DirectBackgroundFact[]): readonly DirectTaskState[] {
  const tasks = new Map<DirectTaskId, DirectTaskState>();
  const requestIds = new Set<InteractionRequestId>();
  for (const fact of facts) applyFact(tasks, requestIds, fact);
  return structuredClone([...tasks.values()]);
}

/**
 * Incremental public projection. Session separately reserves all historical
 * request IDs. Unchanged tasks stay shared: each was detached when it last
 * changed, and re-cloning all of them on every fact is what made resume of a
 * long task history take seconds.
 */
export function reduceDirectBackground(
  states: readonly DirectTaskState[],
  fact: DirectBackgroundFact,
): readonly DirectTaskState[] {
  const tasks = new Map(states.map((task) => [task.taskId, task]));
  const requestIds = new Set(states.flatMap((task) => task.pendingInteractions.map((request) => request.requestId)));
  const previous = new Map(tasks);
  applyFact(tasks, requestIds, fact);
  let changed = tasks.size !== previous.size;
  if (!changed) {
    for (const [id, task] of tasks) {
      if (previous.get(id) !== task) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return states;
  return [...tasks.values()].map((task) => (previous.get(task.taskId) === task ? task : structuredClone(task)));
}

/**
 * Propose explicit unknown outcomes for tasks left live by process loss. Session
 * appends these only on a later explicit action, through its sole writer. No
 * operation, continuation or answer is replayed; terminal results remain exact.
 */
export function recoverDirectBackground(
  facts: readonly DirectBackgroundFact[],
  at: number,
): readonly DirectBackgroundFact[] {
  const recovery: DirectBackgroundFact[] = [];
  for (const task of projectDirectBackground(facts)) {
    if (terminal(task)) continue;
    if (task.pendingQuestion)
      recovery.push({
        type: 'task_question_closed',
        at,
        taskId: task.taskId,
        messageId: task.pendingQuestion.messageId,
        resolution: { kind: 'interrupted' },
      });
    for (const request of task.pendingInteractions) {
      recovery.push({
        type: 'task_interaction_closed',
        taskId: task.taskId,
        requestId: request.requestId,
        resolution: { kind: 'interrupted' },
      });
    }
    recovery.push({
      type: 'task_finished',
      taskId: task.taskId,
      at,
      result: { kind: 'interrupted', reason: 'outcome_unobserved' },
    });
  }
  return recovery;
}

/**
 * The completion notice a recovered background task never got: the process that would have enqueued it died
 * with the task, so without this the model of a resumed session is never told the run's outcome is unknown.
 * Same notice as a live finish, with the interrupted result recovery records. Foreground tasks are their
 * parent's tool result, never a notice, as in the live path.
 */
export function recoverDirectBackgroundNotices(
  facts: readonly DirectBackgroundFact[],
  recovery: readonly DirectBackgroundFact[],
): readonly DirectNotificationFact[] {
  const tasks = new Map(projectDirectBackground(facts).map((task) => [task.taskId, task]));
  return recovery.flatMap((fact) => {
    const task = fact.type === 'task_finished' ? tasks.get(fact.taskId) : undefined;
    return fact.type === 'task_finished' && task?.mode === 'background'
      ? [
          {
            type: 'background_notice_enqueued' as const,
            notice: directTaskNotice(task, 'finished', fact.result, fact.at),
          },
        ]
      : [];
  });
}

function applyFact(
  tasks: Map<DirectTaskId, DirectTaskState>,
  requestIds: Set<InteractionRequestId>,
  fact: DirectBackgroundFact,
): void {
  if (fact.type === 'task_started') {
    const previous = tasks.get(fact.task.taskId);
    // A continuation restarts its settled run under the same ID (legacy async registry).
    if (previous && (!terminal(previous) || fact.task.epoch !== (previous.epoch ?? 1) + 1))
      throw new Error('Duplicate task start.');
    tasks.delete(fact.task.taskId);
    tasks.set(fact.task.taskId, {
      ...fact.task,
      mode: fact.mode,
      status: 'running',
      lastActivityAt: fact.task.startedAt,
      pendingInteractions: [],
    });
    return;
  }
  const taskId = fact.type === 'task_interaction_opened' ? fact.request.taskId : fact.taskId;
  const task = tasks.get(taskId);
  if (!task || terminal(task)) throw new Error('Task fact has no live owning task.');
  switch (fact.type) {
    case 'task_backgrounded':
      if (task.mode === 'background' || task.status === 'cancelling')
        throw new Error('Task cannot transfer ownership.');
      tasks.set(taskId, { ...task, mode: 'background' });
      break;
    case 'task_stop_requested':
      if (task.status === 'cancelling') throw new Error('Duplicate task stop.');
      tasks.set(taskId, { ...task, status: 'cancelling' });
      break;
    case 'task_finished':
      if (task.pendingInteractions.length || task.pendingQuestion)
        throw new Error('Task finished with unresolved waits.');
      tasks.set(taskId, { ...task, status: fact.result.kind, completedAt: fact.at, result: fact.result });
      break;
    case 'task_question_opened':
      if (
        task.kind !== 'subagent' ||
        task.mode !== 'background' ||
        task.status === 'cancelling' ||
        task.pendingQuestion
      )
        throw new Error('Task cannot open an orchestrator question.');
      tasks.set(taskId, {
        ...task,
        status: 'waiting_for_answer',
        lastActivityAt: fact.at,
        pendingQuestion: fact.question,
      });
      break;
    case 'task_question_closed': {
      if (task.pendingQuestion?.messageId !== fact.messageId) throw new Error('Task question is not pending.');
      if (task.status === 'cancelling' && fact.resolution.kind === 'answered')
        throw new Error('Cannot answer a cancelling task.');
      const status =
        task.status === 'cancelling'
          ? 'cancelling'
          : task.pendingInteractions.length
          ? 'waiting_for_answer'
          : 'running';
      tasks.set(taskId, { ...task, status, lastActivityAt: fact.at, pendingQuestion: undefined });
      break;
    }
    case 'task_interaction_opened':
      if (fact.request.sessionId !== task.sessionId || task.status === 'cancelling')
        throw new Error('Invalid task interaction owner.');
      if (requestIds.has(fact.request.requestId)) throw new Error('Duplicate task interaction ID.');
      requestIds.add(fact.request.requestId);
      tasks.set(taskId, {
        ...task,
        status: 'waiting_for_answer',
        pendingInteractions: [...task.pendingInteractions, fact.request],
      });
      break;
    case 'task_interaction_closed': {
      if (!task.pendingInteractions.some((request) => request.requestId === fact.requestId))
        throw new Error('Task interaction is not pending.');
      const pendingInteractions = task.pendingInteractions.filter((request) => request.requestId !== fact.requestId);
      const status =
        task.status === 'cancelling'
          ? 'cancelling'
          : pendingInteractions.length || task.pendingQuestion
          ? 'waiting_for_answer'
          : 'running';
      tasks.set(taskId, { ...task, status, pendingInteractions });
      break;
    }
  }
}

function terminal(task: DirectTaskState): boolean {
  return task.result !== undefined;
}
