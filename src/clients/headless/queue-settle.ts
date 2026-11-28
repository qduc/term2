/**
 * The session appends `queue_settled` just after a turn's terminal event. A headless run that
 * returned on the terminal event could exit (over a daemon: the client process, while the daemon
 * is still writing) before that last durable fact existed. This tracker lets the run wait for it.
 */
import type { WireEvent } from '../../protocol/wire.js';

/** Bound for a session that will never settle the turn (a faulted or closing one): the exit stays prompt. */
const QUEUE_SETTLE_WAIT_MS = 2000;

/** What one bounded read of the event stream produced. */
export type SettleRead = 'event' | 'ended' | 'timeout';

export interface QueueSettleTracker {
  /** Record `queue_settled` from any event the run reads. */
  observe(event: WireEvent): void;
  /** Resolve once `turnId` is settled, the stream ends, or the bound passes. A null turn has nothing to wait for. */
  wait(turnId: string | null): Promise<void>;
  /** Install the reader `wait` uses; it must hand every event it reads back through `observe`. */
  useReader(read: (ms: number) => Promise<SettleRead>): void;
}

export function createQueueSettleTracker(): QueueSettleTracker {
  const settled = new Set<string>();
  let reader: ((ms: number) => Promise<SettleRead>) | null = null;
  return {
    observe(event) {
      if (event.type === 'queue_changed' && event.payload.change.type === 'queue_settled')
        settled.add(event.payload.change.turnId);
    },
    useReader(read) {
      reader = read;
    },
    async wait(turnId) {
      if (turnId === null || settled.has(turnId) || reader === null) return;
      const deadline = Date.now() + QUEUE_SETTLE_WAIT_MS;
      while (!settled.has(turnId)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || (await reader(remaining)) !== 'event') return;
      }
    },
  };
}
