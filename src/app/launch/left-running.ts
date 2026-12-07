/** What a terminal says on the way out when the daemon carries on with its session. */
import { deriveSnapshotSummary } from '../../host/server-projection.js';
import type { WireSnapshot } from '../../protocol/wire.js';

export function leftRunningNotice(snapshot: WireSnapshot): string | undefined {
  const { status, activeBackgroundTaskCount: tasks, awaitingKind } = deriveSnapshotSummary(snapshot);
  const running = [
    ...(status === 'running' ? ['a turn'] : []),
    ...(tasks > 0 ? [`${tasks} background task${tasks === 1 ? '' : 's'}`] : []),
  ];
  const lines = [
    ...(status === 'awaiting_interaction'
      ? [`Waiting for you: ${awaitingKind === 'approval' ? 'an approval' : `a ${awaitingKind} answer`}.`]
      : []),
    ...(running.length ? [`Still running in the background: ${running.join(' and ')}.`] : []),
  ];
  return lines.length ? lines.join('\n') : undefined;
}
