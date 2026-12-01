/** Atomic tail-only reconnect using the Session-owned captureFrom contract.
 * A current captured state is NEVER an initial snapshot followed by old facts. Existing client state receives (fromSeq, toSeq], then an authoritative
 * cut-state synchronization for non-durable interruption/error state, then live updates.
 */
import type { DirectSession, DirectSessionUpdate } from '../session/facade-types.js';
import { DirectProjection } from '../protocol/projection.js';
import { DirectProtocolError } from '../protocol/errors.js';
import type { WireEvent, WireSnapshot } from '../protocol/wire.js';
import type { DirectAttachment } from './in-process-direct-attachment.js';
import { DirectEventQueue, directBatch, type WireEventBatch } from './in-process-direct-queue.js';

export function directReplayView(session: DirectSession, fromSeq: number, live?: DirectAttachment) {
  const pending: DirectSessionUpdate[] = [];
  let projection: DirectProjection | null = null;
  let after = 0;
  // A replay connection has no snapshot cut to compare against; ordinals only keep batches in order.
  let ordinal = 0;
  let unsubscribe = (): void => undefined;
  const events = new DirectEventQueue(() => unsubscribe());
  function push(batch: WireEventBatch, position: number) {
    events.push(batch.kind === 'snapshot' && live ? { ...batch, liveTaskCut: live.taskRowsAt(position) } : batch);
  }
  const update = (next: DirectSessionUpdate): void => {
    if (!projection) {
      pending.push(next);
      return;
    }
    if (events.closed) return;
    try {
      if (next.position <= after) throw new Error('Session replay/live positions overlap');
      after = next.position;
      push(directBatch(next, projection.update(next), ++ordinal), next.position);
    } catch {
      events.fail(new DirectProtocolError('internal_error', 'Session replay projection failed.'));
    }
  };
  // Reconstruct projection context from the real accepted prefix. A queue edit or
  // steer tail cannot be interpreted from a current snapshot or an empty queue.
  // Session still owns the only reader/writer and the atomic live cut.
  const capture = session.captureFrom(0, update);
  unsubscribe = () => capture.unsubscribe();
  try {
    if (fromSeq > capture.seq)
      throw new DirectProtocolError('replay_unavailable', 'Replay cursor is ahead of the accepted log.');
    after = capture.position;
    projection = DirectProjection.forReplay(capture.state);
    let previousSeq = 0;
    for (const entry of capture.replay) {
      if (entry.seq <= previousSeq || entry.seq > capture.seq) throw new Error('Invalid accepted replay prefix');
      previousSeq = entry.seq;
      const batch = directBatch(entry, projection.update(entry), ++ordinal);
      if (entry.seq > fromSeq) events.push(batch);
    }
    // The accepted log cannot contain reopen interruption or a poisoned-writer fault.
    // Synchronize AFTER the tail, never before it, so retained clients reach the real
    // atomic cut without applying historical deltas on top of a current snapshot.
    push(
      directBatch(
        { type: 'state', position: after, state: capture.state },
        projection.synchronize(capture.state),
        ++ordinal,
      ),
      after,
    );
    for (const next of pending) update(next);
    return { snapshot: null, replay: { fromSeq, toSeq: capture.seq }, events } as const;
  } catch (error) {
    events.close();
    throw error;
  }
}

/** Native Client API stream compaction shared by the Unix binding and the browser's SSE binding. */
export async function* compactTaskBatches(batches: AsyncIterable<WireEventBatch>): AsyncIterable<WireEventBatch> {
  for await (const batch of batches) {
    if (batch.kind === 'accepted') {
      yield { ...batch, events: batch.events.map(omitRepeatedTaskText) };
    } else if (batch.kind === 'snapshot' && batch.liveTaskCut) {
      const tasks = await batch.liveTaskCut;
      if (!tasks) throw new Error('The live task projection did not reach the replay cut.');
      yield { ...batch, events: withLiveTaskText(batch.events, tasks) };
    } else yield batch;
  }
}

function omitRepeatedTaskText(event: WireEvent): WireEvent {
  if (
    event.type !== 'task_changed' ||
    event.payload.change === 'task_started' ||
    event.payload.change === 'task_finished' ||
    event.payload.task.text === undefined
  )
    return event;
  const { text: _text, ...task } = event.payload.task;
  return { ...event, payload: { ...event.payload, task } };
}

/** Do not replay transient chunks, or carry drafts across an accepted finish or an interruption. */
function withLiveTaskText(events: readonly WireEvent[], tasks: WireSnapshot['tasks']): readonly WireEvent[] {
  const last = events.at(-1);
  if (last?.type !== 'snapshot') throw new Error('Expected a replay synchronization snapshot.');
  const { snapshot } = last.payload;
  const active = new Map(tasks.filter((task) => !task.result).map((task) => [task.id, task]));
  const rows = snapshot.tasks.map((task) => {
    const live = active.get(task.id);
    return !task.result && live && task.text !== live.text ? { ...task, text: live.text } : task;
  });
  if (rows.every((task, index) => task === snapshot.tasks[index])) return events;
  return [...events.slice(0, -1), { ...last, payload: { snapshot: { ...snapshot, tasks: rows } } }];
}
