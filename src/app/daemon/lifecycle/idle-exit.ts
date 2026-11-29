/**
 * Idle exit for an auto-started daemon (D017, worth-revisiting item 28). A reminder-sized guard, not
 * a policy engine: poll `status()` and ask for a graceful shutdown once nothing has used the daemon for
 * the whole window. Idle means no attached client, turn or background task. A live session with none of
 * those does not count: an unattached idle session closes (item 12) unless it holds a session-only approval
 * mode (`launches/close-unattached.ts`), and that one ends with the daemon, as with an in-process host. The
 * timer is unref'd, so it never keeps the process alive by itself.
 */
import type { DaemonStatusResult } from '../../../protocol/client-api/client-api-schema.js';

export function startIdleExit(
  idleExitMs: number,
  status: () => DaemonStatusResult,
  shutdown: () => void,
): NodeJS.Timeout {
  let idleSince: number | null = null;
  const timer = setInterval(() => {
    const now = status();
    const idle = now.attachedClientCount === 0 && now.activeTurnCount === 0 && now.activeBackgroundTaskCount === 0;
    if (!idle) {
      idleSince = null;
      return;
    }
    idleSince ??= Date.now();
    if (Date.now() - idleSince >= idleExitMs) shutdown();
  }, Math.max(100, Math.min(30_000, Math.floor(idleExitMs / 4))));
  timer.unref();
  return timer;
}
