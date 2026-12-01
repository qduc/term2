/**
 * Runs an external ACP agent as one contained process and implements the session layer's `ExternalAgentRunner`
 * port (docs/plans/subagents/acp-external-agents.md §4.3, §4.6). It owns the process lifecycle: the environment
 * allowlist, the containment launch and its placeholder bookkeeping, the newest-prompt tracking that steering
 * needs, cancellation, and the shutdown ladder. What the agent may do is decided by the host's `approve`.
 *
 * Guards (guard-design; values from §4.7): spawn to session ready 60 s (slowest observed 2.6 s); waiting for a
 * cancel to settle 10 s; shutdown 5 s after closing stdin, 5 s after SIGTERM, then SIGKILL of the namespace root.
 * Each ends only the run it guards and reports why. No guard limits how long a turn may run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { SANDBOX_TEMP_DIR } from '../../shared/utils/shell/temp-dir.js';
import type {
  ExternalAgentEvent,
  ExternalAgentExit,
  ExternalAgentHost,
  ExternalAgentLaunch,
  ExternalAgentRun,
  ExternalAgentRunner,
  ExternalStop,
} from '../../session/external/external-agent-port.js';
import { AcpFailure, connectAcpSession, type AcpPromptResult, type AcpSession } from './acp-session.js';
import {
  CONTROL_FD,
  composeContainmentPolicy,
  containedCommand,
  controlLine,
  type ContainmentPolicyOptions,
  type ContainmentProfile,
} from './containment.js';
import {
  ContainedRunStates,
  placeholderCandidates,
  writableRoots,
  type ContainedRunState,
} from './containment-sweep.js';

const READY_TIMEOUT_MS = 60_000;
const CANCEL_SETTLE_MS = 10_000;
const SHUTDOWN_STEP_MS = 5_000;

/** Variables an agent process inherits; everything else (keys, tokens, proxies) stays with Term2. */
const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TERM',
  'TZ',
  // Marks a test's processes so its sweep can reap them (tests/helpers/kill-workspace-processes.ts).
  'TERM2_TEST_OWNER',
];

export type AcpRunnerOptions = {
  readonly profile: ContainmentProfile;
  /** The agent's argv for one launch; argv[0] is found on PATH. */
  readonly argv: (launch: ExternalAgentLaunch) => readonly string[];
  /** The sandboxed shell's read inputs for this session (readPolicy, allowReadExtra, granted domains, home). */
  readonly policy: (launch: ExternalAgentLaunch) => Omit<ContainmentPolicyOptions, 'profile' | 'cwd' | 'write'>;
  /** Where each run's policy and placeholder record live; stale records are swept when the runner is created. */
  readonly stateDirectory: string;
  /** Agent-specific `_meta` for the session (the system-prompt extension). */
  readonly sessionMeta?: (launch: ExternalAgentLaunch) => Readonly<Record<string, unknown>> | undefined;
  readonly env?: Readonly<Record<string, string>>;
  readonly clientVersion: string;
  readonly readyTimeoutMs?: number;
};

export function createAcpRunner(options: AcpRunnerOptions): ExternalAgentRunner {
  const states = new ContainedRunStates(options.stateDirectory);
  // Runs whose launcher died with an earlier Term2 left their placeholders; no such launcher can still be alive.
  const swept = states.sweepStale().catch(() => []);
  return { start: (launch, host) => startRun(options, states, swept, launch, host) };
}

function startRun(
  options: AcpRunnerOptions,
  states: ContainedRunStates,
  swept: Promise<unknown>,
  launch: ExternalAgentLaunch,
  host: ExternalAgentHost,
): ExternalAgentRun {
  const events = new EventQueue<ExternalAgentEvent>();
  const runId = randomUUID();
  const runDirectory = path.join(options.stateDirectory, 'runs', runId);
  // Each run's own TMPDIR, inside the sandbox's writable scratch root. srt names its proxy backend socket
  // `srt-mux-<pid>-0.sock` in TMPDIR, and every contained srt is PID 1 of its namespace: with a shared TMPDIR a
  // second run replaced the first's socket, and each run's agent reached the other's proxy (407, 502).
  const scratch = path.join(SANDBOX_TEMP_DIR, `external-${runId}`);
  let child: ChildProcess | undefined;
  let acp: AcpSession | undefined;
  let state: ContainedRunState | undefined;
  let policyOptions: ContainmentPolicyOptions | undefined;
  let stderrTail = '';
  let latest = 0;
  let inFlight: Promise<unknown> = Promise.resolve();
  let ended = false;
  let closing: Promise<ExternalAgentExit> | undefined;
  let cancelTimer: NodeJS.Timeout | undefined;
  const exited = new Deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const ready = new Deferred<void>();

  const endPrompt = (result: ExternalStop): void => {
    if (ended) return;
    ended = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    events.push({ type: 'prompt_ended', result });
  };
  // Only the newest prompt's end is reported: a steer supersedes the prompt before it, which ends early.
  const send = (text: string): Promise<void> => {
    if (!acp) return Promise.reject(new Error('The external agent is not ready'));
    const ticket = (latest += 1);
    ended = false;
    const session = acp;
    inFlight = session.prompt(text).then(
      (result) => {
        if (ticket === latest) {
          if (result.usage) events.push(usageEvent(result));
          endPrompt(stopFor(result));
        }
      },
      (error: unknown) => {
        if (ticket !== latest) return;
        const tail = stderrTail.trim();
        endPrompt({
          stop: 'error',
          message: `${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail.slice(-1500)}` : ''}`,
          ...(error instanceof AcpFailure && error.code !== undefined ? { code: error.code } : {}),
        });
      },
    );
    return Promise.resolve();
  };

  const onAbort = (): void => {
    // Pending requests are answered `cancelled` and session/cancel goes out; the prompt then settles itself, or
    // the run is reported cancelled after CANCEL_SETTLE_MS and the driver's close() shuts the process down.
    void acp?.cancel();
    cancelTimer ??= setTimeout(() => endPrompt({ stop: 'cancelled' }), CANCEL_SETTLE_MS);
    if (!acp) endPrompt({ stop: 'cancelled' });
  };

  const launchProcess = async (): Promise<void> => {
    await swept;
    await mkdir(runDirectory, { recursive: true, mode: 0o700 });
    const argv = [...options.argv(launch)];
    const env: Record<string, string> = {};
    for (const key of ENV_ALLOWLIST) if (process.env[key] !== undefined) env[key] = process.env[key]!;
    Object.assign(env, options.env ?? {});
    let command: string;
    let args: string[];
    if (launch.confined) {
      policyOptions = { ...options.policy(launch), profile: options.profile, cwd: launch.cwd, write: launch.write };
      const policy = composeContainmentPolicy(policyOptions);
      const policyPath = path.join(runDirectory, 'policy.json');
      await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      env.TMPDIR = scratch;
      state = {
        ownerPid: process.pid,
        roots: writableRoots(policy),
        candidates: placeholderCandidates(policy, launch.cwd),
        scratch,
      };
      await states.record(runId, state);
      ({ command, args } = containedCommand(policyPath, argv));
    } else {
      // Supervised mode (§1, item 6): no containment; a person decides every request.
      [command, ...args] = argv as [string, ...string[]];
    }
    host.signal.throwIfAborted();
    child = spawn(command, args, {
      cwd: launch.cwd,
      env,
      stdio: launch.confined ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    });
    if (state && child.pid) {
      state = { ...state, launcherPid: child.pid };
      await states.record(runId, state);
    }
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    child.on('error', (error) => {
      stderrTail += `\n${error.message}`;
      exited.resolve({ code: null, signal: null });
    });
    child.on('exit', (code, signal) => exited.resolve({ code, signal }));
    acp = connectAcpSession(child.stdin!, child.stdout!, launch.cwd, {
      event: (event) => events.push(event),
      approve: (request) => host.approve(request),
      ask: (question) => host.ask(question),
    });
    const meta = options.sessionMeta?.(launch);
    const opened = await withDeadline(
      acp.open({
        cwd: launch.cwd,
        config: launch.config,
        clientVersion: options.clientVersion,
        ...(launch.resumeSessionId ? { resumeSessionId: launch.resumeSessionId } : {}),
        ...(meta ? { meta } : {}),
      }),
      options.readyTimeoutMs ?? READY_TIMEOUT_MS,
      exited.promise,
    );
    events.push({
      type: 'session',
      externalSessionId: opened.sessionId,
      agentVersion: opened.agentVersion,
      ...(opened.tier ? { tier: opened.tier } : {}),
    });
    ready.resolve();
    await send(launch.prompt);
  };

  host.signal.addEventListener('abort', onAbort, { once: true });
  void launchProcess().catch((error: unknown) => {
    ready.reject(error);
    const tail = stderrTail.trim();
    endPrompt({
      stop: 'error',
      message: `${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail.slice(-1500)}` : ''}`,
      ...(error instanceof AcpFailure && error.code !== undefined ? { code: error.code } : {}),
    });
  });
  // Nothing more can arrive once the process has gone and its last prompt answer (or failure) is in.
  void exited.promise.then(async () => {
    acp?.close();
    await inFlight.catch(() => undefined);
    if (!ended && latest > 0)
      endPrompt({ stop: 'error', message: `The external agent exited.\n${stderrTail.trim().slice(-1500)}` });
  });

  const close = (): Promise<ExternalAgentExit> =>
    (closing ??= (async () => {
      host.signal.removeEventListener('abort', onAbort);
      if (cancelTimer) clearTimeout(cancelTimer);
      let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
      if (child && child.exitCode === null && child.signalCode === null) {
        acp?.close();
        child.stdin?.end();
        exit =
          (await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (terminate(child, launch.confined), await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (child.kill('SIGKILL'), await exited.promise);
      } else if (child) exit = await exited.promise;
      if (state) await states.finish(runId, state).catch(() => undefined);
      await rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      events.end();
      return { ...exit, stderrTail: stderrTail.slice(-2000) };
    })());

  return {
    events,
    steer: async (text) => {
      await ready.promise;
      await send(text);
    },
    continueAfterRefusal: async (text) => {
      await ready.promise;
      await send(text);
    },
    grantNetwork(domains) {
      const control = child?.stdio[CONTROL_FD] as Writable | null | undefined;
      if (!policyOptions || !control) return;
      policyOptions = { ...policyOptions, grantedDomains: [...(policyOptions.grantedDomains ?? []), ...domains] };
      control.write(controlLine(composeContainmentPolicy(policyOptions)));
    },
    close,
  };
}

/**
 * The ladder's SIGTERM. `unshare --fork` ignores SIGTERM while it waits for its child, so a confined run's SIGTERM
 * goes to that child, `srt` (the PID namespace's init, which handles it): it forwards it to the agent and removes
 * its placeholders before it exits, and `unshare` exits with it.
 */
function terminate(child: ChildProcess, confined: boolean): void {
  let target: number | undefined;
  if (confined && child.pid) {
    try {
      target =
        Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(/\s+/)[0]) ||
        undefined;
    } catch {
      // gone already, or no /proc: SIGKILL of the launcher follows
    }
  }
  try {
    if (target) process.kill(target, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    // already exited
  }
}

function stopFor(result: AcpPromptResult): ExternalStop {
  return { stop: result.stopReason };
}

function usageEvent(result: AcpPromptResult): ExternalAgentEvent {
  const usage = result.usage!;
  return {
    type: 'usage',
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedReadTokens: usage.cachedReadTokens ?? 0,
    thoughtTokens: usage.thoughtTokens ?? 0,
  };
}

async function withDeadline<T>(work: Promise<T>, ms: number, exited: Promise<unknown>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The external agent was not ready within ${ms / 1000} s`)), ms);
      }),
      exited.then(() => Promise.reject(new Error('The external agent exited before its session was ready'))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function timeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class Deferred<T> {
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
  constructor() {
    this.promise.catch(() => undefined);
  }
}

/** An unbounded single-reader queue; its producer is one agent process, which the shutdown ladder bounds. */
class EventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  push(item: T): void {
    if (this.#ended) return;
    this.#items.push(item);
    this.#wake?.();
  }
  end(): void {
    this.#ended = true;
    this.#wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.#items.length) {
        yield this.#items.shift()!;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = undefined;
    }
  }
}
