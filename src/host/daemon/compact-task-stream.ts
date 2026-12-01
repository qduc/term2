/** Native Client API stream policy shared by the Unix binding and the browser's SSE binding. */
import type { WireEvent, WireSnapshot } from '../../protocol/wire.js';
import type { WireEventBatch } from '../in-process-direct-queue.js';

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
