/** Terminal resync metadata shared by Unix attach and the browser's direct-wire-v2 SSE binding. */
import type { SessionResyncRequiredEvent } from '../../protocol/client-api/client-api-schema.js';
import type { DirectConnection, DirectReplayConnection } from '../in-process-direct-types.js';

export function sessionReplayBounds(connection: DirectConnection | DirectReplayConnection, observedSeq: number) {
  const bounds = connection.replayBounds?.();
  if (bounds) return bounds;
  // Adapters without the native log-head accessor can only report a known replay cut or observed prefix.
  const snapshot = connection.snapshot;
  const earliest = (snapshot as { earliestReplayableSequence?: unknown } | null)?.earliestReplayableSequence;
  return {
    earliestReplayableSequence:
      typeof earliest === 'number' && Number.isSafeInteger(earliest) && earliest >= 1 ? earliest : 1,
    latestSequence: Math.max(
      observedSeq,
      snapshot?.seq ?? 0,
      'replay' in connection ? connection.replay.toSeq ?? 0 : 0,
    ),
  };
}

export function sessionResyncPayload(
  connection: DirectConnection | DirectReplayConnection,
  observedSeq: number,
  cause: 'slow_consumer' | 'observation_failed',
): SessionResyncRequiredEvent {
  return {
    sessionId: connection.sessionId,
    ...sessionReplayBounds(connection, observedSeq),
    ...(cause === 'observation_failed' ? { reason: 'session_rotated', cause } : { reason: 'slow_consumer' }),
  };
}
