/**
 * Runs an external ACP agent as one contained process and implements the session layer's `ExternalAgentRunner`
 * port (docs/plans/subagents/acp-external-agents.md §4.3, §4.6). It owns the process lifecycle: the environment
 * allowlist, the containment launch and its placeholder bookkeeping, the newest-prompt tracking that steering
 * needs, cancellation, and the shutdown ladder. What the agent may do is decided by the host's `approve`.
 *
 * Guards (guard-design; values from §4.7): spawn to session ready 60 s (slowest observed 2.6 s); waiting for a
 * cancel to settle 10 s; shutdown 5 s after closing stdin, 5 s after SIGTERM, then SIGKILL of the namespace root;
 * waiting for another run to release a shared placeholder 15 min (containment-sweep.ts). Each ends only the run it guards and reports why. No guard limits how long a turn may run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { redactGoogleTokens } from './token-redaction.js';
import os from 'node:os';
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
import { openTerm2Bridge, type Term2Bridge } from './term2-bridge.js';
import { createGrantChannel, type GrantChannel } from './grant-channel.js';
import {
  CONTROL_FD,
  composeContainmentPolicy,
  containedCommand,
  privateRuns,
  grantPattern,
  parseRefusedConnection,
  prepareProfilePaths,
  type ContainmentPolicyOptions,
  type ContainmentProfile,
} from './containment.js';
import {
  ContainedRunStates,
  placeholderCandidates,
  placeholderDenies,
  writableRootContaining,
  writableRoots,
  writeDenies,
  type ContainedRunState,
} from './containment-sweep.js';
import { describeRestoredLink, guardedLinks, type RestoredLink } from './link-guard.js';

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
  /** A shared-filesystem directory holding `stateDirectory` that must stay private to this user (containment-sweep.ts). */
  readonly privateRoot?: string;
  /** Agent-specific `_meta` for the session (the system-prompt extension). */
  readonly sessionMeta?: (launch: ExternalAgentLaunch) => Readonly<Record<string, unknown>> | undefined;
  readonly env?: Readonly<Record<string, string>>;
  readonly clientVersion: string;
  readonly readyTimeoutMs?: number;
  /**
   * Reads an agent-specific outcome out of how a prompt ended and the text it streamed since it was sent (agy's
   * quota message is an ordinary `end_turn`; its sign-in failure a `-32000` error). Absent: the stop as reported.
   */
  readonly classifyEnd?: (stop: ExternalStop, text: string) => ExternalStop;
  /**
   * Told of every protected link a run replaced and Term2 put back (link-guard.ts), a crashed run's on the next start
   * included, for the log. A run's own are also on its exit (`tampering`).
   */
  readonly onRestored?: (restored: readonly RestoredLink[]) => void;
};

export function createAcpRunner(options: AcpRunnerOptions): ExternalAgentRunner {
  const states = new ContainedRunStates(options.stateDirectory, undefined, options.privateRoot);
  // Runs whose launcher died with an earlier Term2 left their placeholders and possibly replaced links; no such
  // launcher can still be alive.
  const swept = states
    .sweepStale()
    .then((cleanup) => cleanup.restored.length && options.onRestored?.(cleanup.restored))
    .catch(() => undefined);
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
  // Short, so srt's socket paths in the run directory stay inside sun_path (108 bytes).
  const runId = randomBytes(8).toString('hex');
  const runsDirectory = path.join(options.stateDirectory, 'runs');
  // srt's own TMPDIR: its proxy sockets (`srt-mux-1-0.sock`, `claude-http-<id>.sock`) go here. Every contained srt is
  // PID 1 of its namespace, so runs sharing a TMPDIR replaced each other's mux socket (407, 502). It lies outside every
  // run's writable roots and every run's policy denies reading `runs/`; srt binds the run's own bridge socket in.
  const runDirectory = path.join(runsDirectory, runId);
  // The agent's TMPDIR (srt hands it CLAUDE_CODE_TMPDIR), inside the sandbox's writable scratch root.
  const scratch = path.join(SANDBOX_TEMP_DIR, `external-${runId}`);
  let child: ChildProcess | undefined;
  let acp: AcpSession | undefined;
  let state: ContainedRunState | undefined;
  let grants: GrantChannel | undefined;
  let bridge: Term2Bridge | undefined;
  let stderrTail = '';
  let stderrPartial = '';
  // Each refused destination is reported once per run: the agent may retry it many times, and a grant ends them.
  const refusedTargets = new Set<string>();
  let latest = 0;
  // The text streamed since the newest prompt was sent, for `classifyEnd`; bounded, since only a short reply is read.
  let promptText = '';
  let inFlight: Promise<unknown> = Promise.resolve();
  let ended = false;
  let closing: Promise<ExternalAgentExit> | undefined;
  // Aborted by close(); a launch still on its way checks it before each step that leaves state, and gives up.
  const closer = new AbortController();
  // Settles once the launch has spawned its process and recorded it, or given up: close() waits for it, so a launch
  // that finishes after close() began can never leave a state file, directory or process behind (N1).
  const launched = new Deferred<void>();
  let cancelTimer: NodeJS.Timeout | undefined;
  const exited = new Deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const ready = new Deferred<void>();

  const endPrompt = (result: ExternalStop): void => {
    if (ended) return;
    ended = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    const end = {
      type: 'prompt_ended' as const,
      prompt: latest,
      result: options.classifyEnd?.(result, promptText) ?? result,
    };
    // After this turn of the event loop's I/O: srt logs a refused connection before the agent hears of it, but a
    // stdout read handled first would settle the run before the stderr line read in the same turn is seen.
    setImmediate(() => events.push(end));
  };
  // Only the newest prompt's end is reported: a steer supersedes the prompt before it, which ends early. Every
  // prompt's usage is reported, a superseded one's included: it was spent.
  const send = (text: string): Promise<void> => {
    if (!acp) return Promise.reject(new Error('The external agent is not ready'));
    const ticket = (latest += 1);
    ended = false;
    promptText = '';
    const session = acp;
    inFlight = session.prompt(text).then(
      (result) => {
        if (result.usage) events.push(usageEvent(result, ticket));
        if (ticket === latest) endPrompt(stopFor(result));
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

  const stillWanted = (): void => {
    if (closer.signal.aborted) throw new Error('The external agent run was closed before it started');
    host.signal.throwIfAborted();
  };
  const launchProcess = async (): Promise<void> => {
    await swept;
    stillWanted();
    await states.createRun(runId);
    const argv = [...options.argv(launch)];
    const env: Record<string, string> = {};
    for (const key of ENV_ALLOWLIST) if (process.env[key] !== undefined) env[key] = process.env[key]!;
    Object.assign(env, options.env ?? {});
    let command: string;
    let args: string[];
    if (launch.confined) {
      if (path.join(runDirectory, `claude-socks-${'0'.repeat(16)}.sock`).length > 107)
        throw new Error(`The state directory path is too long for srt's proxy sockets: ${options.stateDirectory}`);
      const base = { ...options.policy(launch), profile: options.profile, cwd: launch.cwd, write: launch.write };
      await prepareProfilePaths(options.profile, base.home ?? os.homedir());
      const compose = (granted: readonly string[]) =>
        privateRuns(composeContainmentPolicy({ ...base, grantedDomains: granted }), runsDirectory, runDirectory);
      const policy = compose(base.grantedDomains ?? []);
      // Before the spawn, a grant's write throws, and the grant is reported as not applied.
      const write = (line: string) => void (child!.stdio[CONTROL_FD] as Writable).write(line);
      grants = await createGrantChannel({ granted: base.grantedDomains ?? [], policy: compose, write });
      // The private `runs/` (N2) and the state files are only private while no run can write them.
      const exposing = writableRootContaining(policy, options.stateDirectory);
      if (exposing)
        throw new Error(`The writable root ${exposing} contains the state directory ${options.stateDirectory}`);
      const policyPath = path.join(runDirectory, 'policy.json');
      await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      env.TMPDIR = runDirectory;
      env.CLAUDE_CODE_TMPDIR = scratch;
      // In the run's private directory, so close() removes it with the run (closed first).
      if (host.bridge && launch.bridgeServer)
        bridge = await openTerm2Bridge({ runDirectory, name: launch.bridgeServer, host: host.bridge });
      stillWanted();
      // Waits while another live run holds a placeholder this run would share (B1); the record follows the check.
      state = await states.admit(
        runId,
        placeholderDenies(policy, launch.cwd),
        () => ({
          ownerPid: process.pid,
          roots: writableRoots(policy),
          candidates: placeholderCandidates(policy, launch.cwd),
          scratch,
          // srt cannot protect a link in a writable directory; it is checked and put back after the run.
          links: guardedLinks(writeDenies(policy, launch.cwd), writableRoots(policy)),
        }),
        AbortSignal.any([host.signal, closer.signal]),
        (held) =>
          events.push({
            type: 'waiting',
            message: `Waiting for another ${launch.agentId} run to release ${held.join(', ')}`,
          }),
      );
      ({ command, args } = containedCommand(policyPath, argv));
    } else {
      // Supervised mode (§1, item 6): no containment; a person decides every request.
      [command, ...args] = argv as [string, ...string[]];
    }
    stillWanted();
    child = spawn(command, args, {
      cwd: launch.cwd,
      env,
      stdio: launch.confined ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    });
    if (state && child.pid) {
      state = { ...state, launcherPid: child.pid };
      await states.record(runId, state);
    }
    launched.resolve();
    // srt gone: a grant's write fails (EPIPE) instead of throwing into the process, and the grant is not applied.
    child.stdio[CONTROL_FD]?.on('error', () => grants?.close());
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const lines = (stderrPartial + chunk).split('\n');
      stderrPartial = lines.pop() ?? '';
      // Bounded: an unterminated line past 64 KiB is no refusal, and its start goes to the tail as it is.
      if (stderrPartial.length > 65_536) {
        lines.push(stderrPartial.slice(0, 4000));
        stderrPartial = '';
      }
      for (const line of lines) {
        // srt's debug output (`-d`) is not the agent's: only a refused connection is read out of it.
        if (!line.startsWith('[SandboxDebug]')) stderrTail = redactGoogleTokens(`${stderrTail}${line}\n`).slice(-4000);
        grants?.observe(line);
        const refused = parseRefusedConnection(line);
        const target =
          refused && !options.profile.unaskedHosts?.includes(refused.host.toLowerCase()) && grantPattern(refused);
        if (!target || refusedTargets.has(target)) continue;
        refusedTargets.add(target);
        // A host srt cannot allow (`myhost`, `example.com.`) is shown, not asked: no grant could follow a yes.
        if (grants?.accepts(target) === false)
          events.push({
            type: 'sandbox_violation',
            kind: 'network',
            target: `${target} (not a host the sandbox can allow)`,
          });
        else events.push({ type: 'sandbox_violation', kind: 'network', target, destination: refused });
      }
    });
    child.on('error', (error) => {
      stderrTail += `\n${error.message}`;
      exited.resolve({ code: null, signal: null });
    });
    child.on('exit', (code, signal) => exited.resolve({ code, signal }));
    acp = connectAcpSession(child.stdin!, child.stdout!, launch.cwd, {
      event: (event) => {
        if (event.type === 'text' && promptText.length < 4000) promptText += event.delta;
        events.push(event);
      },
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
        ...(bridge ? { mcpServers: [bridge.server] } : {}),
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
    launched.resolve();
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
      closer.abort();
      host.signal.removeEventListener('abort', onAbort);
      if (cancelTimer) clearTimeout(cancelTimer);
      // The launch is past its last state-leaving step (spawned and recorded) or has given up; either way nothing it
      // does from here leaves state behind, and `child` and `state` are final.
      await launched.promise;
      let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
      if (child && child.exitCode === null && child.signalCode === null) {
        acp?.close();
        child.stdin?.end();
        exit =
          (await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (terminate(child, launch.confined), await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (child.kill('SIGKILL'), await exited.promise);
      } else if (child) exit = await exited.promise;
      // After the launcher has exited: no process of the run is left to replace a link again.
      const restored = state ? (await states.finish(runId, state).catch(() => undefined))?.restored ?? [] : [];
      if (restored.length) options.onRestored?.(restored);
      bridge?.close();
      grants?.close();
      await rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      events.end();
      return {
        ...exit,
        stderrTail: stderrTail.slice(-2000),
        ...(restored.length ? { tampering: restored.map(describeRestoredLink) } : {}),
      };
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
    grantNetwork: (domains) => grants?.grant(domains) ?? Promise.resolve(false),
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

function usageEvent(result: AcpPromptResult, prompt: number): ExternalAgentEvent {
  const usage = result.usage!;
  return {
    type: 'usage',
    prompt,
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
