import { spawn, type ChildProcess } from 'child_process';
import process from 'process';
import { resolveChildTmpDir } from '../../shared/utils/shell/temp-dir.js';
import { registerSandboxNetworkApprovalPauseController } from './sandbox/sandbox-network-approval.js';
import { killAllShellChildrenAtProcessExit, ShellChildRegistry, stopWindowsShellTree } from './shell-child-registry.js';
import { spawnWindowsShellJob } from './windows-shell-job.js';

/**
 * Process completion, output completion, and descendant cleanup are three
 * separate concerns, and none of them may wait indefinitely on another.
 *
 * The child's `'close'` event conflates the first two: Node emits it only once
 * the process has exited *and* every write end of its stdio pipes is closed.
 * Descendants inherit those pipes, so one surviving background process keeps
 * `'close'` from ever firing and the command hangs long after it finished.
 * `'exit'` reports only the direct child terminating, which is what "the
 * command is done" actually means, so that is what drives completion here.
 *
 * Output is then drained on a bounded deadline rather than to EOF. Once the
 * direct child has exited it cannot write anything more, so the grace period
 * only needs to cover bytes already sitting in kernel and Node buffers;
 * anything arriving later comes from an inherited writer we are not waiting
 * for. The bound is a policy, not a correctness guarantee — no finite grace
 * period can promise complete output while surviving descendants may still
 * write — so a truncated read is reported through `outputComplete` instead of
 * being silently indistinguishable from a clean one.
 */
const DEFAULT_DRAIN_GRACE_MS = 200;
const DEFAULT_TERMINATION_GRACE_MS = 2_000;

// Sandbox network approvals identify the active command through one global
// pause controller. Keep the lease until process settlement, not merely command
// wrapping, so a concurrent sandboxed command cannot replace that controller.
let sandboxExecutionLeaseHeld = false;
const sandboxExecutionLeaseWaiters: Array<() => void> = [];

function withSandboxExecutionLease<T>(operation: () => Promise<T>): Promise<T> {
  const execute = (): Promise<T> => {
    sandboxExecutionLeaseHeld = true;
    return operation().finally(() => {
      const next = sandboxExecutionLeaseWaiters.shift();
      if (next) {
        next();
      } else {
        sandboxExecutionLeaseHeld = false;
      }
    });
  };

  if (!sandboxExecutionLeaseHeld) return execute();

  return new Promise<T>((resolve, reject) => {
    sandboxExecutionLeaseWaiters.push(() => {
      void execute().then(resolve, reject);
    });
  });
}

type ExecCallbackMeta = { outputComplete?: boolean };

type ExecCallback = (error: any, stdout: string | Buffer, stderr: string | Buffer, meta?: ExecCallbackMeta) => void;

export type ShellLaunch = {
  argv: [executable: string, ...args: string[]];
  /** A sandbox broker supplies its own environment. */
  env?: NodeJS.ProcessEnv;
  /** Windows Git Bash needs a job; an existing sandbox broker owns its own job. */
  managedWindowsTree?: true;
};

type ExecOptions = {
  cwd?: string;
  launch?: ShellLaunch;
  maxBuffer?: number;
  detached?: boolean;
  env?: NodeJS.ProcessEnv;
  drainGraceMs?: number;
  /**
   * What happens when retained output exceeds `maxBuffer`. `'kill'` sets an
   * error and signals the child (foreground default); `'truncate'` drops from
   * the head of the retained text and keeps the process running.
   */
  overflow?: 'kill' | 'truncate';
  /**
   * Called once per output chunk as it arrives, in arrival order, per stream.
   * Chunks are raw: a chunk may split a line, and line reassembly is not this
   * tap's concern.
   */
  onOutputChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
  /**
   * Lets the caller force settlement with whatever output has arrived. An impl
   * that does not register one still gets bounded: the caller settles on its
   * own, just without partial output.
   */
  registerFinalizer?: (finalize: () => void) => void;
};

type ExecImpl = (command: string, options: ExecOptions, callback: ExecCallback) => ChildProcess;

const defaultExecImpl: ExecImpl = (command, options, callback) => {
  const spawnOptions = {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
  };
  const child = options.launch
    ? options.launch.managedWindowsTree && process.platform === 'win32'
      ? spawnWindowsShellJob(options.launch.argv, spawnOptions)
      : spawn(options.launch.argv[0], options.launch.argv.slice(1), { ...spawnOptions, shell: false })
    : spawn(command, { ...spawnOptions, shell: true });

  let stdout = '';
  let stderr = '';
  let ex: Error | null = null;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let stdoutAtEof = !child.stdout;
  let stderrAtEof = !child.stderr;
  let drainTimer: NodeJS.Timeout | undefined;
  let finished = false;

  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const drainGraceMs = options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;
  const overflow = options.overflow ?? 'kill';
  const streamsAtEof = () => stdoutAtEof && stderrAtEof;

  const releaseStreams = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  const finish = (outputComplete: boolean) => {
    if (finished) return;
    finished = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    const meta: ExecCallbackMeta = { outputComplete };
    if (ex) {
      callback(ex, stdout, stderr, meta);
      return;
    }
    if (exitCode !== 0 || exitSignal) {
      const err = new Error(`Command failed: ${command}`) as any;
      err.code = exitCode;
      err.signal = exitSignal;
      callback(err, stdout, stderr, meta);
      return;
    }
    callback(null, stdout, stderr, meta);
  };

  const beginBoundedDrain = () => {
    if (streamsAtEof()) {
      finish(true);
      return;
    }
    if (drainTimer) return;
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      releaseStreams();
      finish(false);
    }, drainGraceMs);
  };

  const markEof = (which: 'stdout' | 'stderr') => {
    if (which === 'stdout') stdoutAtEof = true;
    else stderrAtEof = true;
    if (exited) beginBoundedDrain();
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    options.onOutputChunk?.('stdout', chunk);
    stdout += chunk;
    if (stdout.length > maxBuffer) {
      if (overflow === 'truncate') {
        // Drop from the head of the retained text; the process keeps running.
        stdout = stdout.slice(stdout.length - maxBuffer);
      } else {
        ex ??= new Error('stdout maxBuffer length exceeded');
        stopChildProcess(child);
      }
    }
  });
  child.stdout?.on('end', () => markEof('stdout'));
  child.stdout?.on('close', () => markEof('stdout'));

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => {
    options.onOutputChunk?.('stderr', chunk);
    stderr += chunk;
    if (stderr.length > maxBuffer) {
      if (overflow === 'truncate') {
        // Drop from the head of the retained text; the process keeps running.
        stderr = stderr.slice(stderr.length - maxBuffer);
      } else {
        ex ??= new Error('stderr maxBuffer length exceeded');
        stopChildProcess(child);
      }
    }
  });
  child.stderr?.on('end', () => markEof('stderr'));
  child.stderr?.on('close', () => markEof('stderr'));

  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
    beginBoundedDrain();
  });

  child.on('error', (err) => {
    ex ??= err;
    // A failed spawn emits 'error' without ever emitting 'exit', so completion
    // has to come from here or the command would never settle.
    if (!exited) {
      releaseStreams();
      finish(streamsAtEof());
    }
  });

  options.registerFinalizer?.(() => {
    releaseStreams();
    finish(streamsAtEof());
  });

  return child;
};

/**
 * Why the executor stopped a command, when the executor itself stopped it.
 * Distinct from `timedOut`, which is the deadline (or legacy cancellation) bit:
 * an investigator must be able to tell a deliberate deadline from a caller
 * cancellation, an independently terminated process, or a retained-output
 * overflow kill without inferring a deadline from the signal.
 */
export type ShellTerminationKind = 'deadline' | 'cancelled' | 'process-terminated' | 'output-overflow';

export interface ShellExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Windows could not confirm termination of descendants after a stop request. */
  treeTerminationUnconfirmed?: true;
  /** The signal that terminated the command, when one did. */
  signal?: NodeJS.Signals | null;
  /** False when output was cut short at the drain deadline rather than at EOF. */
  outputComplete?: boolean;
  /**
   * Typed reason for a non-ordinary termination. Executor-owned causes are
   * recorded at the termination boundary; process termination is inferred only
   * from the child-process error after an external signal/kill. Absent for
   * ordinary exits, spawn/command failures, and injected implementations that
   * settle without a termination signal or error.
   */
  terminationKind?: ShellTerminationKind;
  /** Total wall-clock time the command spent paused (e.g. network approval). */
  pausedMs?: number;
}

import { ISSHService } from '../../shared/service-interfaces.js';

class GatewayShellEnvironmentError extends Error {
  constructor() {
    super('gateway shell execution requires an explicit sanitized environment');
    this.name = 'GatewayShellEnvironmentError';
  }
}

export interface ExecuteShellOptions {
  cwd?: string;
  launch?: ShellLaunch;
  timeout?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  /** Gateway workers must never use the legacy process.env fallback. */
  gatewayMode?: boolean;
  signal?: AbortSignal;
  sshService?: ISSHService;
  execImpl?: ExecImpl;
  pauseOnSandboxNetworkApproval?: boolean;
  /** Graph-owned registration; absence retains the legacy process-wide lease. */
  registerSandboxNetworkPauseController?: (controller: {
    pause: () => void | Promise<void>;
    resume: () => void | Promise<void>;
  }) => () => void;
  /** How long to keep reading output after the child exits. */
  drainGraceMs?: number;
  /** How long SIGTERM gets before SIGKILL follows. */
  terminationGraceMs?: number;
  /** Session-owned child registry; omitted callers use the process-exit union. */
  childRegistry?: ShellChildRegistry;
  /**
   * Called once per output chunk as it arrives, in arrival order, per stream.
   * Chunks are raw: a chunk may split a line, and line reassembly is not this
   * tap's concern.
   */
  onOutputChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
  /**
   * What happens when retained output exceeds `maxBuffer`. `'kill'` sets an
   * error and signals the child — the foreground default, unchanged. `'truncate'`
   * drops from the head of the retained final-result text and keeps the process
   * running. Default `'kill'`.
   */
  overflow?: 'kill' | 'truncate';
}

function signalChildProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    return;
  }

  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct child when it has no usable process group.
    }
  }

  child.kill(signal);
}

/** Synchronously SIGKILL every live child's process group. Safe in a `process.on('exit')` hook. */
export function killLiveShellChildren(): void {
  killAllShellChildrenAtProcessExit();
}

function stopChildProcess(child: ChildProcess): boolean {
  if (process.platform === 'win32') {
    return stopWindowsShellTree(child);
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM');
      return true;
    } catch {
      // Fall back to killing the direct child when it has no usable process group.
    }
  }

  child.kill('SIGTERM');
  return true;
}

export async function executeShellCommand(
  command: string,
  options: ExecuteShellOptions = {},
): Promise<ShellExecutionResult> {
  if (options.gatewayMode && options.env === undefined) throw new GatewayShellEnvironmentError();
  if (options.pauseOnSandboxNetworkApproval && !options.sshService && !options.registerSandboxNetworkPauseController) {
    return await withSandboxExecutionLease(() => executeShellCommandUnleased(command, options));
  }

  return await executeShellCommandUnleased(command, options);
}

async function executeShellCommandUnleased(
  command: string,
  options: ExecuteShellOptions = {},
): Promise<ShellExecutionResult> {
  const {
    cwd = process.cwd(),
    launch,
    timeout,
    maxBuffer,
    env,
    gatewayMode = false,
    signal,
    sshService,
    execImpl = defaultExecImpl,
    pauseOnSandboxNetworkApproval = false,
    registerSandboxNetworkPauseController = registerSandboxNetworkApprovalPauseController,
    drainGraceMs = DEFAULT_DRAIN_GRACE_MS,
    terminationGraceMs = DEFAULT_TERMINATION_GRACE_MS,
    childRegistry = new ShellChildRegistry(),
    onOutputChunk,
    overflow = 'kill',
  } = options;

  if (sshService) {
    return sshService.executeCommand(command, { cwd, signal, timeoutMs: timeout });
  }

  const childEnv: NodeJS.ProcessEnv = launch?.env
    ? { ...launch.env }
    : { ...(gatewayMode ? env! : env ?? process.env), ...resolveChildTmpDir(env, gatewayMode) };
  // Child commands may use herdr routing helpers, but must not claim ownership
  // of the interactive pane that launched term2.
  delete childEnv.HERDR_ENV;

  // Latched the moment the deadline fires. A command that is killed and then
  // happens to exit 0 is still a timeout, so this is never cleared.
  let timedOutLatched = false;
  let treeTerminationUnconfirmed = false;
  let outputCompleteResult: boolean | undefined;

  // Typed reason the executor itself ended the command (deadline, caller
  // cancellation, retained-output overflow), plus paused-time accounting for
  // the network-approval pause. The reason is recorded when termination
  // begins; overflow is classified from the retained-buffer error in the catch
  // below because that kill happens inside the exec implementation.
  let terminationKind: ShellTerminationKind | undefined;
  let pausedTotalMs = 0;
  let pausedSinceMs: number | undefined;
  const endPauseAccounting = () => {
    if (pausedSinceMs === undefined) return;
    pausedTotalMs += Date.now() - pausedSinceMs;
    pausedSinceMs = undefined;
  };

  try {
    const result = await new Promise<{ stdout?: string | Buffer; stderr?: string | Buffer }>((resolve, reject) => {
      let unregisterPauseController: (() => void) | undefined;
      let timeoutId: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let hardFinishTimer: NodeJS.Timeout | undefined;
      let timeoutStartedAt: number | undefined;
      let remainingTimeoutMs = timeout ?? 0;
      let paused = false;
      let settled = false;
      let finalizeImpl: (() => void) | undefined;
      let spawnedChild: ChildProcess | undefined;

      const clearCommandTimeout = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        timeoutStartedAt = undefined;
      };
      /**
       * Settling does not cancel a pending SIGKILL. The direct child can exit
       * from SIGTERM while a descendant that ignored it still holds the pipe;
       * the drain grace then settles this call before the escalation is due.
       * Cancelling here would orphan that descendant permanently, so the timer
       * is left running to serve out the rest of its grace and fire.
       */
      const clearTerminationTimers = () => {
        if (hardFinishTimer) {
          clearTimeout(hardFinishTimer);
          hardFinishTimer = undefined;
        }
      };
      /**
       * Killing is cleanup, not the mechanism that bounds the command. Group
       * signalling misses any descendant that started its own session, so the
       * only real guarantee is that this settles on a deadline regardless of
       * whether anything actually died.
       */
      const beginTermination = (kind: ShellTerminationKind) => {
        if (settled || hardFinishTimer) return;
        // The first cause wins: once the deadline has fired, a later caller
        // cancellation must not relabel the termination.
        terminationKind ??= kind;
        if (paused) {
          paused = false;
          endPauseAccounting();
          signalChildProcess(child, 'SIGCONT');
        }
        treeTerminationUnconfirmed = !stopChildProcess(child);
        killTimer = setTimeout(() => {
          killTimer = undefined;
          signalChildProcess(child, 'SIGKILL');
          if (spawnedChild) childRegistry.delete(spawnedChild);
        }, terminationGraceMs);
        hardFinishTimer = setTimeout(() => {
          hardFinishTimer = undefined;
          // Settle with whatever the impl has buffered, then unconditionally.
          finalizeImpl?.();
          if (!settled) {
            settled = true;
            cleanupListeners();
            outputCompleteResult = false;
            resolve({ stdout: '', stderr: '' });
          }
        }, terminationGraceMs + drainGraceMs);
      };
      const stopChild = () => beginTermination('cancelled');
      const cleanupListeners = () => {
        // The termination grace is owed to the direct child. Once it has exited,
        // anything still in its group ignored SIGTERM or never saw it, and there
        // is nothing left to wait for -- escalate now rather than betting on a
        // timer that a short-lived host process may never live to fire.
        if (killTimer && (child.exitCode != null || child.signalCode != null)) {
          clearTimeout(killTimer);
          killTimer = undefined;
          signalChildProcess(child, 'SIGKILL');
        }
        // A child still inside its grace stays tracked so the exit hook can take
        // its group down if we exit before the SIGKILL is due.
        if (spawnedChild && !killTimer) childRegistry.delete(spawnedChild);
        clearCommandTimeout();
        clearTerminationTimers();
        signal?.removeEventListener('abort', stopChild);
        unregisterPauseController?.();
      };
      const startCommandTimeout = () => {
        if (remainingTimeoutMs <= 0 || timeoutId) return;
        timeoutStartedAt = Date.now();
        timeoutId = setTimeout(() => {
          timeoutId = undefined;
          remainingTimeoutMs = 0;
          timedOutLatched = true;
          beginTermination('deadline');
        }, remainingTimeoutMs);
      };
      const pauseCommandTimeout = () => {
        if (!timeoutId || timeoutStartedAt === undefined) return;
        remainingTimeoutMs = Math.max(0, remainingTimeoutMs - (Date.now() - timeoutStartedAt));
        clearCommandTimeout();
      };

      childRegistry.assertAvailable();
      const child = execImpl(
        command,
        {
          cwd,
          launch,
          maxBuffer,
          env: childEnv,
          detached: process.platform !== 'win32',
          drainGraceMs,
          overflow,
          onOutputChunk,
          registerFinalizer: (finalize) => {
            finalizeImpl = finalize;
          },
        },
        (error, stdout, stderr, meta) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          outputCompleteResult = meta?.outputComplete ?? true;
          if (error) {
            error.stdout = stdout;
            error.stderr = stderr;
            reject(error);
            return;
          }

          resolve({ stdout, stderr });
        },
      );

      if (!settled) {
        spawnedChild = child;
        childRegistry.add(child);
        startCommandTimeout();
        if (pauseOnSandboxNetworkApproval) {
          unregisterPauseController = registerSandboxNetworkPauseController({
            pause: () => {
              if (settled || paused) return;
              pauseCommandTimeout();
              paused = true;
              pausedSinceMs = Date.now();
              signalChildProcess(child, 'SIGSTOP');
            },
            resume: () => {
              if (settled || !paused) return;
              paused = false;
              endPauseAccounting();
              startCommandTimeout();
              signalChildProcess(child, 'SIGCONT');
            },
          });
        }
        if (signal?.aborted) {
          stopChild();
        } else {
          signal?.addEventListener('abort', stopChild, { once: true });
        }

        child.stdin?.end();
      }
    });

    return {
      stdout: result.stdout?.toString() ?? '',
      stderr: result.stderr?.toString() ?? '',
      exitCode: 0,
      timedOut: timedOutLatched,
      ...(treeTerminationUnconfirmed ? { treeTerminationUnconfirmed: true } : {}),
      signal: null,
      outputComplete: outputCompleteResult ?? true,
      ...(terminationKind === undefined ? {} : { terminationKind }),
      ...(pausedTotalMs > 0 ? { pausedMs: pausedTotalMs } : {}),
    };
  } catch (error: any) {
    const exitCode = typeof error?.code === 'number' ? error.code : null;
    const signal = (error?.signal as NodeJS.Signals | null | undefined) ?? null;
    // The deadline latch is authoritative. A child can receive SIGTERM from
    // outside this executor (for example, a process-control command matching
    // its own supervision shell), and that must not be mistaken for expiry.
    // Preserve the legacy cancellation bit for callers that still consume it;
    // the typed reason is what distinguishes cancellation from a deadline.
    const timedOut = timedOutLatched || terminationKind === 'cancelled';
    // The retained-buffer overflow kill happens inside defaultExecImpl, so the
    // executor never began termination for it; classify it from the error the
    // implementation reports instead of leaving it as an unexplained signal.
    let classifiedKind = terminationKind;
    if (classifiedKind === undefined) {
      if (typeof error?.message === 'string' && error.message.includes('maxBuffer length exceeded')) {
        classifiedKind = 'output-overflow';
      } else if (error?.killed || signal !== null) {
        // This is a process termination observed by the executor, not an
        // executor-owned deadline. Keep it explicit so callers do not need to
        // infer timeout attribution from SIGTERM/SIGKILL.
        classifiedKind = 'process-terminated';
      }
    }

    return {
      stdout: error?.stdout?.toString() ?? '',
      stderr: error?.stderr?.toString() ?? '',
      exitCode,
      timedOut,
      ...(treeTerminationUnconfirmed ? { treeTerminationUnconfirmed: true } : {}),
      signal,
      outputComplete: outputCompleteResult ?? true,
      ...(classifiedKind === undefined ? {} : { terminationKind: classifiedKind }),
      ...(pausedTotalMs > 0 ? { pausedMs: pausedTotalMs } : {}),
    };
  }
}
