import type { WireEvent } from '../../protocol/wire.js';
import type { DirectConnection } from '../in-process-direct-types.js';
import type { ServerResult } from '../server-contracts.js';
import type { ServerInteractions } from '../server-interactions.js';
import { eventStream } from '../server-sse.js';
import { agentDetail, isDelivery } from './agent-conversation.js';
import { createAgentObservation } from './agent-observation.js';

const ACTIVITY_INTERVAL_MS = 3000;

function immediate(event: WireEvent): boolean {
  switch (event.type) {
    case 'message':
      return isDelivery(event.payload.message);
    case 'subagent':
      return immediate(event.payload.event);
    case 'snapshot':
    case 'turn_started':
    case 'turn_ended':
    case 'queue_changed':
    case 'admission':
    case 'interaction_opened':
    case 'interaction_resolved':
    case 'budget_opened':
    case 'budget_closed':
    case 'status_changed':
    case 'history_replaced':
    case 'session_rotated':
    case 'configuration':
    case 'error':
      return true;
    default:
      return false;
  }
}

/** Watch the existing fold. Drain producer events even during a slow write, retaining just one
 * wakeup. An urgent change bypasses the sample timer. No polling or replay while detached. */
async function* observations(connection: DirectConnection): AsyncGenerator<null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  let ready = false;
  let done = false;
  let failed = false;
  function notify() {
    clearTimeout(timer);
    timer = undefined;
    ready = true;
    wake?.();
  }
  const monitor = async () => {
    try {
      for await (const event of connection.events) {
        if (immediate(event)) notify();
        else if (!ready && !timer) {
          timer = setTimeout(notify, ACTIVITY_INTERVAL_MS);
          timer.unref();
        }
      }
    } catch {
      failed = true;
    } finally {
      done = true;
      notify();
    }
  };
  const watching = monitor();
  try {
    while (!done) {
      if (!ready)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      wake = undefined;
      ready = false;
      if (!done) yield null;
    }
    if (failed) throw new Error('Session observation failed');
  } finally {
    clearTimeout(timer);
    connection.close();
    await watching;
  }
}

export function agentViewStream(connection: DirectConnection, interactions: ServerInteractions): ServerResult {
  const observe = createAgentObservation(interactions);
  return eventStream<null>(connection, {
    format: 'agent-view-v1',
    snapshot: true,
    units: () => observations(connection),
    open: () => ({ first: [null] }),
    size: () => 1,
    encode() {
      const frame = observe(connection.snapshot);
      return frame && { id: null, data: frame };
    },
  });
}

/** Same signed session and transport as observation, one bounded answer and immediate EOF. */
export function agentDetailStream(connection: DirectConnection, ref: string, offset: number): ServerResult {
  const detail = agentDetail(connection.snapshot, ref, offset);
  return eventStream<null>(connection, {
    format: 'agent-detail-v1',
    snapshot: true,
    async *units() {},
    open: () => ({ first: [null] }),
    size: () => 1,
    encode: () => ({
      id: null,
      data: { format: 'agent-detail-v1', sessionId: connection.sessionId, ref, offset, detail },
    }),
  });
}
