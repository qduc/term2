import type { DaemonLaunchPolicies } from './launch-policies.js';

/**
 * Whether the daemon closes an idle session no client uses, so the next resume reads its log from disk as
 * in-process does (worth-revisiting item 12, D013). Not while a launch is still to attach it (item 18) or ACP
 * holds it. Nor while it holds an approval mode set for it alone: that posture lives only in the live session,
 * never in the log, so closing would reopen the chat with the saved default, where an in-process host keeps
 * the session live. Back at the saved mode, it closes like any other. A headless session is not held: an
 * in-process run loses that mode when it exits, and every scripted run would leave a session resident.
 * A held session does not keep an auto-started daemon from its idle exit (`lifecycle/idle-exit.ts`).
 */
export function mayCloseUnattached(
  sessionId: string,
  launches: Pick<DaemonLaunchPolicies, 'awaitedByAnother' | 'recordsOf'>,
  acp: { holds(sessionId: string): boolean } | null | undefined,
  app: { liveSettings(sessionId: string): { get(key: 'shell.autoApproveMode'): unknown } | null } | null | undefined,
  saved: { get(key: 'shell.autoApproveMode'): unknown },
): boolean {
  if (launches.awaitedByAnother(sessionId, undefined) || acp?.holds(sessionId) === true) return false;
  const { policy, flags } = launches.recordsOf(sessionId);
  if (policy?.mode === 'headless' || flags?.clientMode === 'headless') return true;
  const live = app?.liveSettings(sessionId)?.get('shell.autoApproveMode');
  return live === undefined || live === saved.get('shell.autoApproveMode');
}
