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
