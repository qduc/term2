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

type Posture = { get(key: 'shell.autoApproveMode'): string | undefined } & {
  get(key: 'sandbox.enabled'): boolean | undefined;
};

/**
 * `command` with what it needs to come back to the session as it was left. A resume without these asks for the
 * saved settings instead: refused when the live session is wider than them, and loosening it when it is narrower.
 */
export function rejoinCommand(command: readonly string[], live: Posture, saved: Posture): string[] {
  const mode = live.get('shell.autoApproveMode');
  const unsandboxed = live.get('sandbox.enabled') === false && saved.get('sandbox.enabled') !== false;
  return [
    ...(unsandboxed ? ['SANDBOX_ENABLED=false'] : []),
    ...command,
    ...(mode && mode !== saved.get('shell.autoApproveMode') ? ['--approval-mode', mode] : []),
  ];
}
