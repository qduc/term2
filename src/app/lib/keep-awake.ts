/**
 * Keeps the machine awake while any session in this process is working.
 *
 * "Working" means a turn is running or a background task (shell or subagent) is active in at least one live
 * session. A turn that is only waiting for a person to answer is not work: the machine may sleep until they
 * return. The service is fed by the host's session lifecycle events, so every mode (TUI, headless, ACP, daemon,
 * serve) gets it from the one place `application.ts` wires.
 *
 * The OS-level request is a "lease" held by a small helper process, never by a library call in this process, so a
 * crash or kill of term2 cannot leave the machine pinned awake:
 *   - macOS:   `caffeinate -i -w <our pid>` (also exits when we do).
 *   - Linux:   `systemd-inhibit --what=sleep:idle ... cat`; the lock lives as long as `cat` has an open stdin.
 *   - Windows: PowerShell calling `SetThreadExecutionState`; the state lives as long as that thread does.
 * On Linux and Windows the helper reads our pipe and exits at EOF, which the OS delivers when we die.
 * A platform without a usable helper (no systemd, no PowerShell) degrades to doing nothing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { DirectHostLifecycleEvent } from '../../host/in-process-direct-types.js';
import { activeTaskStatus } from '../../session/activity.js';

export type SleepInhibitorLease = {
  /** False once the helper has exited, whether released or not. */
  readonly alive: boolean;
  release(): void;
};
/** One OS mechanism. `acquire` never throws: a missing helper yields `undefined`. */
export type SleepInhibitor = {
  readonly name: string;
  acquire(reason: string): SleepInhibitorLease | undefined;
};

type Spawn = typeof spawn;

const WINDOWS_SCRIPT = [
  `$sig = '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
  `$api = Add-Type -MemberDefinition $sig -Name KeepAwake -Namespace Term2 -PassThru`,
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED. Cleared by the OS when this thread, i.e. this process, ends.
  `$null = $api::SetThreadExecutionState([uint32]2147483649)`,
  `[Console]::In.ReadToEnd() | Out-Null`,
].join('; ');

/** A helper that holds the lock until its stdin closes (or, with `killOnly`, until it is killed). */
function leaseFrom(child: ChildProcess): SleepInhibitorLease {
  let alive = true;
  child.once('exit', () => {
    alive = false;
  });
  // A missing binary is reported as an 'error' event; it must never become an unhandled exception.
  child.once('error', () => {
    alive = false;
  });
  child.stdin?.on('error', () => undefined);
  // The helper must never keep term2 itself running.
  child.unref();
  (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  return {
    get alive() {
      return alive;
    },
    release() {
      if (!alive) return;
      alive = false;
      try {
        child.stdin?.end();
      } catch {
        // The pipe is already gone; the kill below is the backstop.
      }
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    },
  };
}

export function createPlatformInhibitor(
  platform: NodeJS.Platform = process.platform,
  spawnFn: Spawn = spawn,
  pid: number = process.pid,
): SleepInhibitor | undefined {
  const start = (command: string, args: string[]) => {
    try {
      return leaseFrom(spawnFn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
    } catch {
      return undefined;
    }
  };
  if (platform === 'darwin')
    return { name: 'caffeinate', acquire: () => start('caffeinate', ['-i', '-w', String(pid)]) };
  if (platform === 'linux')
    return {
      name: 'systemd-inhibit',
      acquire: (reason) =>
        start('systemd-inhibit', ['--what=sleep:idle', '--who=term2', `--why=${reason}`, '--mode=block', 'cat']),
    };
  if (platform === 'win32')
    return {
      name: 'SetThreadExecutionState',
      acquire: () =>
        start('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          WINDOWS_SCRIPT,
        ]),
    };
  return undefined;
}

/** Give up after this many helpers died on their own: it is not going to work here. */
const MAX_HELPER_FAILURES = 3;
/** A turn ending and the next starting (queue, notice drain) must not release and re-take the lock. */
const DEFAULT_RELEASE_GRACE_MS = 5_000;

export type KeepAwakeOptions = {
  /** Read on every change, so the setting takes effect without a restart. */
  readonly enabled: () => boolean;
  readonly inhibitor: SleepInhibitor | undefined;
  readonly releaseGraceMs?: number;
  readonly reason?: string;
  readonly onUnavailable?: (message: string) => void;
};
export type KeepAwake = {
  observe(event: DirectHostLifecycleEvent): void;
  /** Re-evaluate now, e.g. after the setting changed. */
  refresh(): void;
  /** Whether the OS lock is held right now. */
  readonly held: boolean;
  dispose(): void;
};

function sessionIsWorking(snapshot: {
  readonly status: string;
  readonly tasks?: readonly { readonly status: string }[];
}): boolean {
  return (
    snapshot.status === 'running' ||
    (snapshot.tasks ?? []).some((task) => activeTaskStatus(task.status as Parameters<typeof activeTaskStatus>[0]))
  );
}

export function createKeepAwake(options: KeepAwakeOptions): KeepAwake {
  const working = new Set<string>();
  const graceMs = options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS;
  let lease: SleepInhibitorLease | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let disposed = false;
  let warned = false;

  const clearTimer = () => {
    if (releaseTimer) clearTimeout(releaseTimer);
    releaseTimer = undefined;
  };
  const drop = () => {
    clearTimer();
    lease?.release();
    lease = undefined;
  };
  const warn = (message: string) => {
    if (warned) return;
    warned = true;
    options.onUnavailable?.(message);
  };
  const sync = () => {
    if (disposed) return;
    if (lease && !lease.alive) {
      // The helper died by itself (no D-Bus, no PowerShell policy, killed). Count it; retry a few times only.
      lease = undefined;
      failures += 1;
      if (failures >= MAX_HELPER_FAILURES) warn(`keep-awake disabled: ${options.inhibitor?.name} keeps exiting`);
    }
    const want = working.size > 0 && options.enabled() && !!options.inhibitor && failures < MAX_HELPER_FAILURES;
    if (want) {
      clearTimer();
      if (!lease) {
        lease = options.inhibitor!.acquire(options.reason ?? 'term2 agent is running');
        if (!lease) {
          failures = MAX_HELPER_FAILURES;
          warn(`keep-awake unavailable: could not start ${options.inhibitor!.name}`);
        }
      }
    } else if (lease && !releaseTimer) {
      releaseTimer = setTimeout(drop, working.size > 0 || graceMs <= 0 ? 0 : graceMs);
      releaseTimer.unref?.();
    }
  };

  return {
    observe(event) {
      if (event.kind === 'closed') working.delete(event.sessionId);
      else if (sessionIsWorking(event.snapshot)) working.add(event.sessionId);
      else working.delete(event.sessionId);
      sync();
    },
    refresh: sync,
    get held() {
      return !!lease?.alive;
    },
    dispose() {
      disposed = true;
      working.clear();
      drop();
    },
  };
}
