/**
 * Tasks and background notices one headless connection has folded.
 *
 * A task is this run's only when `WireTask.turnId` (the task's parent turn) is
 * a turn this run admitted or started. A task with no turn id is not ours.
 * A grandchild launched by a nested agent carries that agent's turn id, which
 * this run did not start, so it is not matched: cancelling the parent task is
 * what reaches it. Pending notices stay session-wide. The drain retires
 * whatever the session still holds; filtering them would drop another client's
 * notice or leave this run waiting on one it cannot deliver.
 */
import type { WireBackgroundNotice, WireEvent, WireSnapshot, WireTask } from '../../protocol/wire.js';

const ACTIVE = new Set<WireTask['status']>(['running', 'awaiting_interaction', 'cancelling']);

function terminal(status: WireTask['status']): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed' || status === 'interrupted';
}

export function createHeadlessTaskLedger(snapshot: WireSnapshot) {
  const tasks = new Map<string, WireTask>();
  for (const task of snapshot.tasks) tasks.set(task.id, task);
  const notices = new Map<string, WireBackgroundNotice>();
  const delivered = new Set<string>();
  /** A background task fact and its completion notice are one accepted batch.
   * Do not finish between the two events if the task frame is observed first.
   */
  const expectedCompletion = new Set<string>();
  for (const notice of snapshot.notifications?.notices ?? []) notices.set(notice.id, notice);
  for (const delivery of snapshot.notifications?.deliveries ?? []) {
    for (const id of delivery.notificationIds) delivered.add(id);
  }

  const completionNoticeFor = (taskId: string): boolean =>
    [...notices.values()].some((notice) => notice.kind === 'completion' && notice.taskIds.includes(taskId));
  const owns = (task: WireTask | undefined, ownedTurns: ReadonlySet<string>): boolean =>
    task?.turnId !== undefined && ownedTurns.has(task.turnId);

  return {
    note(event: WireEvent): void {
      if (event.type === 'background_notice_enqueued') {
        const notice = event.payload.notice;
        notices.set(notice.id, notice);
        if (notice.kind === 'completion') {
          for (const taskId of notice.taskIds) expectedCompletion.delete(taskId);
        }
        return;
      }
      if (event.type === 'background_notices_delivered') {
        for (const id of event.payload.notificationIds) delivered.add(id);
        return;
      }
      if (event.type !== 'task_changed') return;
      const task = event.payload.task;
      const previous = tasks.get(task.id);
      tasks.set(task.id, task);
      if (
        task.mode === 'background' &&
        terminal(task.status) &&
        previous?.status !== task.status &&
        !completionNoticeFor(task.id)
      ) {
        expectedCompletion.add(task.id);
      }
    },
    ownActive(ownedTurns: ReadonlySet<string>): WireTask[] {
      return [...tasks.values()].filter((task) => ACTIVE.has(task.status) && owns(task, ownedTurns));
    },
    pendingNotices(): WireBackgroundNotice[] {
      return [...notices.values()].filter((notice) => !delivered.has(notice.id));
    },
    /** An empty authoritative drain retires only the notices captured before that request. */
    retire(listed: readonly WireBackgroundNotice[]): void {
      for (const notice of listed) delivered.add(notice.id);
    },
    ownExpects(ownedTurns: ReadonlySet<string>): string[] {
      return [...expectedCompletion].filter((taskId) => owns(tasks.get(taskId), ownedTurns));
    },
    detail(listed: readonly WireTask[]): string {
      return listed
        .map((task) => `${task.kind ?? 'task'} ${task.name ?? task.label ?? task.id} [${task.id}] (${task.status})`)
        .join(', ');
    },
  };
}
