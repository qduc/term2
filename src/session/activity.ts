import type { DirectSessionState } from './facade-types.js';
import type { DirectTaskStatus } from './background/background-types.js';

export function activeTaskStatus(status: DirectTaskStatus | 'awaiting_interaction'): boolean {
  return (
    status === 'running' ||
    status === 'cancelling' ||
    status === 'waiting_for_answer' ||
    status === 'awaiting_interaction'
  );
}

/** A dormant session cannot execute a turn or task, or offer a live wait. */
export function dormantSessionStatus(
  status: DirectSessionState['status'] = 'idle',
  hasActiveTasks = false,
): 'idle' | 'interrupted' | 'closed' {
  if (status === 'closed') return status;
  return status === 'running' || status === 'awaiting_interaction' || status === 'interrupted' || hasActiveTasks
    ? 'interrupted'
    : 'idle';
}

/** What a listed session is doing that its owner may want to come back to; undefined when nothing is. */
export type SessionActivity = 'waiting' | 'running';

/** Only a live session reports these: a dormant one is listed idle, interrupted or closed with no tasks. */
export function sessionActivity(session: {
  readonly status?: unknown;
  readonly activeBackgroundTaskCount?: unknown;
}): SessionActivity | undefined {
  if (session.status === 'awaiting_interaction') return 'waiting';
  return session.status === 'running' || Number(session.activeBackgroundTaskCount) > 0 ? 'running' : undefined;
}
