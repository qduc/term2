import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DirectConnection, DirectReplayConnection } from '../../host/in-process-direct-types.js';
import { DirectProtocolError } from '../../protocol/errors.js';
import type { WireEvent, WireSnapshot } from '../../protocol/wire.js';
import { reduceWireEvent } from '../../protocol/reducer.js';
import { isWireQuiet, isWireSettled } from '../../host/session-acks.js';
import { projectSnapshot } from './projection.js';
import type { TuiState } from './state.js';

type ClientConnection = DirectConnection | DirectReplayConnection;

export type AwaitApplied = (matches: (state: WireSnapshot) => boolean) => Promise<boolean>;

/** A wire reply can precede React committing the corresponding state. Check both
 * orders, and release callers on disconnect or unmount without resending anything. */
function useAppliedState(connection: ClientConnection, state: WireSnapshot, error: string | null): AwaitApplied {
  const view = useRef<{ connection: ClientConnection; state: WireSnapshot } | null>(null);
  const [listeners] = useState(() => new Set<() => void>());
  useLayoutEffect(
    () => () => {
      view.current = null;
      for (const check of listeners) check();
    },
    [listeners],
  );
  useLayoutEffect(() => {
    view.current = error ? null : { connection, state };
    for (const check of listeners) check();
  }, [connection, listeners, state, error]);
  return useCallback(
    (matches) => {
      if (view.current?.connection !== connection) return Promise.resolve(false);
      if (matches(view.current.state)) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const finish = (applied: boolean) => {
          clearTimeout(timer);
          listeners.delete(check);
          resolve(applied);
        };
        const check = () => {
          if (view.current?.connection !== connection) finish(false);
          else if (matches(view.current.state)) finish(true);
        };
        const timer = setTimeout(() => finish(false), 5000);
        listeners.add(check);
      });
    },
    [connection, listeners],
  );
}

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
    readonly onConnectionLost?: (reason: string, info?: { readonly terminal?: boolean }) => void | Promise<void>;
  },
): {
  state: TuiState;
  error: string | null;
  historyRevision: number;
  awaitApplied: AwaitApplied;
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
    const publish = () => {
      setCurrent({
        connection,
        wire,
        error: null,
        historyRevision,
        turnsSettled,
        noticeTurnPending: noticeTurn !== null,
      });
      callback.current?.(wire);
    };
    const apply = (event: WireEvent) => {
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
      publish();
      if (live) liveCallback.current?.(event);
    };
    const lose = (message: string, terminal: boolean) => {
      const show = (error: string) =>
        setCurrent((previous) => (previous.connection === connection ? { ...previous, error } : previous));
      show(message);
      void lostCallback.current?.(message, { terminal })?.catch((cause: unknown) => {
        if (active) show(`${message} Could not reconnect: ${cause instanceof Error ? cause.message : String(cause)}`);
      });
    };
    void (async () => {
      try {
        if (connection.batches) {
          for await (const batch of connection.batches()) {
            if (!active) return;
            for (const event of batch.events) apply(event);
            // Some durable facts project no events. Still retain their cursor for replay.
            if (batch.kind === 'accepted' && batch.seq !== null && batch.seq > (wire.seq ?? -1)) {
              wire = { ...wire, seq: batch.seq };
              publish();
            }
          }
        } else {
          for await (const event of connection.events) {
            if (!active) return;
            apply(event);
          }
        }
        if (active) {
          const reason = connection.closeReason?.() ?? null;
          const terminal = reason === 'closed' || reason === 'workspace_revoked';
          const message = reason === 'closed' ? 'Session closed.' : 'Connection closed.';
          lose(message, terminal);
        }
      } catch (error) {
        if (active) {
          const message = `Connection failed: ${error instanceof Error ? error.message : String(error)}`;
          const terminal =
            error instanceof DirectProtocolError && (error.code === 'closed' || error.code === 'forbidden');
          lose(message, terminal);
        }
      }
    })();
    return () => {
      active = false;
      connection.close();
    };
  }, [connection]);
  // Viewport measurements update local React state. Keep their unchanged wire
  // input stable so those updates do not schedule another transcript render.
  const state = useMemo(() => projectSnapshot(visible.wire), [visible.wire]);
  const awaitApplied = useAppliedState(connection, visible.wire, visible.error);
  return {
    state,
    awaitApplied,
    error: visible.error,
    historyRevision: visible.historyRevision,
    turnsSettled: visible.turnsSettled,
    seq: visible.wire.seq ?? 0,
    settled: isWireSettled(visible.wire),
    quiet: isWireQuiet(visible.wire) && !visible.noticeTurnPending,
  };
}
