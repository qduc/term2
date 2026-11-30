import { useEffect, useMemo, useRef, useState } from 'react';
import { randomUUID } from 'node:crypto';
import type { DirectConnection, DirectReplayConnection } from '../../host/in-process-direct-types.js';
import { DirectProtocolError } from '../../protocol/errors.js';
import type { WireEvent, WireSnapshot } from '../../protocol/wire.js';
import { reduceWireEvent } from '../../protocol/reducer.js';
import { isWireQuiet, isWireSettled } from '../../host/session-acks.js';
import { projectSnapshot } from './projection.js';
import type { TuiState } from './state.js';

type ClientConnection = DirectConnection | DirectReplayConnection;
function initialSnapshot(connection: ClientConnection, retained?: WireSnapshot): WireSnapshot {
  if (connection.snapshot) return connection.snapshot;
  if (!retained || retained.sessionId !== connection.sessionId || retained.seq !== connection.replay.fromSeq) {
    throw new Error('Replay requires retained state at the exact requested session and durable cursor.');
  }
  return retained;
}

/** Fold snapshot/catch-up/live state. The optional observer sees new durable non-snapshot events only. */
export function useClient(
  connection: ClientConnection,
  retained?: WireSnapshot,
  onSnapshot?: (state: WireSnapshot) => void,
  onLiveEvent?: (event: WireEvent) => void,
  options?: {
    readonly disableClientNotificationDrain?: boolean;
    readonly onConnectionLost?: (reason: string, info?: { readonly terminal?: boolean }) => void;
  },
): {
  state: TuiState;
  error: string | null;
  historyRevision: number;
  turnsSettled: number;
  /** Last accepted seq applied to the rendered state, and whether the session is idle with its queue settled there. */
  seq: number;
  settled: boolean;
  /** Nothing will start without a person: see `isWireQuiet`. */
  quiet: boolean;
} {
  const callback = useRef(onSnapshot);
  callback.current = onSnapshot;
  const liveCallback = useRef(onLiveEvent);
  liveCallback.current = onLiveEvent;
  const lostCallback = useRef(options?.onConnectionLost);
  lostCallback.current = options?.onConnectionLost;
  const disableDrain = options?.disableClientNotificationDrain === true;
  const [current, setCurrent] = useState(() => ({
    connection,
    wire: initialSnapshot(connection, retained),
    error: null as string | null,
    historyRevision: 0,
    turnsSettled: 0,
    noticeTurnPending: false,
  }));
  const visible =
    current.connection === connection
      ? current
      : {
          connection,
          wire: initialSnapshot(connection, retained),
          error: null,
          historyRevision: 0,
          turnsSettled: 0,
          noticeTurnPending: false,
        };
  useEffect(() => {
    let active = true;
    let wire = initialSnapshot(connection, retained);
    let historyRevision = 0;
    // Counts turns seen ending on the wire, event by event. React batches the setCurrent calls of a burst, so a
    // turn that starts and ends inside one burst never renders as active; this still counts it.
    let turnsSettled = 0;
    // A notice delivery that owns a silent turn is published before that turn starts, as its own event. Between
    // the two the state reads as quiet (notices delivered, no turn), a state the session never rests in.
    let noticeTurn: string | null = null;
    let awaitingReplacement = false;
    setCurrent({ connection, wire, error: null, historyRevision, turnsSettled, noticeTurnPending: false });
    callback.current?.(wire);
    void (async () => {
      try {
        // The wire wakes this attached client; only Session may consume notices
        // and admit their silent turn. Never resume a paused user queue to do so.
        // Daemon hosts run `autoDrainBackgroundNotifications: true` authoritatively,
        // so daemon-attached clients disable client-driven drain (`client-api.md` §7.1).
        const drain = async () => {
          if (disableDrain) return;
          if (!active || wire.status !== 'idle' || wire.activeTurnId || wire.queueState !== 'idle' || wire.queue.length)
            return;
          const delivered = new Set(wire.notifications?.deliveries.flatMap((item) => item.notificationIds));
          if (!wire.notifications?.notices.some((item) => !delivered.has(item.id))) return;
          const result = await connection.send({
            type: 'drain_background_notifications',
            requestId: `drain_${randomUUID()}`,
          });
          if (!result.ok) throw new Error(`Background notification drain failed: ${result.message}`);
        };
        await drain();
        for await (const event of connection.events) {
          if (!active) return;
          // Snapshots and replay at/before the attached cut are not new work.
          const live = event.type !== 'snapshot' && event.seq !== null && event.seq > (wire.seq ?? -1);
          if (event.type === 'history_replaced' && !event.payload.retainTranscript) awaitingReplacement = true;
          const turnWasActive = Boolean(wire.activeTurnId);
          // A delivery into the running turn names that turn; any other delivery starts its own.
          if (event.type === 'background_notices_delivered' && event.payload.turnId !== wire.activeTurnId)
            noticeTurn = event.payload.turnId;
          wire = reduceWireEvent(wire, event);
          if (turnWasActive && !wire.activeTurnId) turnsSettled++;
          if (
            noticeTurn &&
            (wire.activeTurnId === noticeTurn || wire.turnResults?.some((result) => result.turnId === noticeTurn))
          )
            noticeTurn = null;
          if (event.type === 'snapshot' && awaitingReplacement) {
            historyRevision++;
            awaitingReplacement = false;
          }
          setCurrent({
            connection,
            wire,
            error: null,
            historyRevision,
            turnsSettled,
            noticeTurnPending: noticeTurn !== null,
          });
          callback.current?.(wire);
          if (live) liveCallback.current?.(event);
          // Await admission, not completion. Keep one attempt in flight without
          // timers; a busy Session is reconsidered at its next wire boundary.
          await drain();
        }
        if (active) {
          const reason = connection.closeReason?.() ?? null;
          const terminal = reason === 'closed' || reason === 'workspace_revoked';
          const message = reason === 'closed' ? 'Session closed.' : 'Connection closed.';
          setCurrent((previous) => (previous.connection === connection ? { ...previous, error: message } : previous));
          lostCallback.current?.(message, { terminal });
        }
      } catch (error) {
        if (active) {
          const message = `Connection failed: ${error instanceof Error ? error.message : String(error)}`;
          const terminal =
            error instanceof DirectProtocolError && (error.code === 'closed' || error.code === 'forbidden');
          setCurrent((previous) => (previous.connection === connection ? { ...previous, error: message } : previous));
          lostCallback.current?.(message, { terminal });
        }
      }
    })();
    return () => {
      active = false;
      connection.close();
    };
  }, [connection, disableDrain]);
  // Viewport measurements update local React state. Keep their unchanged wire
  // input stable so those updates do not schedule another transcript render.
  const state = useMemo(() => projectSnapshot(visible.wire), [visible.wire]);
  return {
    state,
    error: visible.error,
    historyRevision: visible.historyRevision,
    turnsSettled: visible.turnsSettled,
    seq: visible.wire.seq ?? 0,
    settled: isWireSettled(visible.wire),
    quiet: isWireQuiet(visible.wire) && !visible.noticeTurnPending,
  };
}
