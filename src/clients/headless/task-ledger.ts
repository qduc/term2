/**
 * Tasks and background notices one headless connection has folded.
 *
 * A task is this run's when its parent turn (`WireTask.turnId`) is a turn this
 * run claimed, or a branch turn that descends from one. A `subagent` event
 * names that branch (`agentId`, `turnId`, `parentTurnId`). The closure is
 * transitive: a branch whose parent turn is already owned adds its own turn,
 * so a child's child is owned too. When that event is not on the stream (a
 * snapshot, or a reconnect), a turn id of `branch-<taskId>` or
 * `branch-<taskId>#epoch` is owned only if that launching task is already
 * owned. A task with no turn id is not ours.
 *
 * Owning the branch does not stop a background grandchild. `#linkParent` links
 * only a foreground task to its parent's abort signal, so settlement has to
 * send `task_control` to the grandchild itself. Pending notices stay
 * session-wide. The drain retires whatever the session still holds; filtering
 * them would drop another client's notice or leave this run waiting on one it
 * cannot deliver.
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
  const seenCompletion = new Set<string>();
  function noteNotice(notice: WireBackgroundNotice): void {
    notices.set(notice.id, notice);
    if (notice.kind === 'completion') {
      for (const taskId of notice.taskIds) {
        seenCompletion.add(taskId);
        expectedCompletion.delete(taskId);
      }
    }
  }
  for (const notice of snapshot.notifications?.notices ?? []) noteNotice(notice);
  for (const delivery of snapshot.notifications?.deliveries ?? []) {
    for (const id of delivery.notificationIds) delivered.add(id);
  }

  const branches: { taskId: string; turnId: string; parentTurnId?: string }[] = [];
  /** Claimed turns plus every descendant branch turn. Recomputed: a branch can arrive after its task. */
  const ownedTurnIds = (claimed: ReadonlySet<string>): Set<string> => {
    const owned = new Set(claimed);
    const remember = (turnId: string): boolean => {
      if (owned.has(turnId)) return false;
      owned.add(turnId);
      return true;
    };
    let grew = true;
    while (grew) {
      grew = false;
      for (const branch of branches) {
        if (owned.has(branch.turnId)) continue;
        const launcher = tasks.get(branch.taskId);
        const parentOwned = branch.parentTurnId !== undefined && owned.has(branch.parentTurnId);
        const launcherOwned = launcher?.turnId !== undefined && owned.has(launcher.turnId);
        if ((parentOwned || launcherOwned) && remember(branch.turnId)) grew = true;
      }
      for (const launcher of tasks.values()) {
        if (launcher.turnId === undefined || !owned.has(launcher.turnId)) continue;
        if (branches.some((branch) => branch.taskId === launcher.id)) continue;
        const prefix = `branch-${launcher.id}`;
        for (const task of tasks.values()) {
          const turnId = task.turnId;
          if (turnId === undefined) continue;
          if ((turnId === prefix || turnId.startsWith(`${prefix}#`)) && remember(turnId)) grew = true;
        }
      }
    }
    return owned;
  };
  const owns = (task: WireTask | undefined, claimed: ReadonlySet<string>): boolean => {
    const turnId = task?.turnId;
    return turnId !== undefined && ownedTurnIds(claimed).has(turnId);
  };

  return {
    note(event: WireEvent): void {
      if (event.type === 'subagent') {
        const turnId = event.payload.turnId;
        if (turnId !== undefined && !branches.some((branch) => branch.turnId === turnId)) {
          branches.push({
            taskId: event.payload.agentId,
            turnId,
            ...(event.payload.parentTurnId !== undefined ? { parentTurnId: event.payload.parentTurnId } : {}),
          });
        }
        return;
      }
      if (event.type === 'background_notice_enqueued') {
        noteNotice(event.payload.notice);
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
      // A continuation reuses its run ID. A previous epoch's notice must not satisfy this epoch's completion.
      if (event.payload.change === 'task_started') {
        seenCompletion.delete(task.id);
        expectedCompletion.delete(task.id);
      }
      if (
        task.mode === 'background' &&
        terminal(task.status) &&
        previous?.status !== task.status &&
        !seenCompletion.has(task.id)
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
