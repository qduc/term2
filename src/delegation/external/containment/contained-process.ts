/**
 * Runs one external agent as one contained process and implements the session layer's `ExternalAgentRunner` port
 * (docs/plans/subagents/acp-external-agents.md §4.3, §4.6), whatever protocol the agent speaks. It owns the process
 * lifecycle: the environment allowlist, the containment launch and its placeholder bookkeeping, the newest-prompt
 * tracking that steering needs, cancellation, and the shutdown ladder. The protocol (ACP for agy, the Claude Agent SDK
 * for Claude Code) is a `connect` function that is handed a synchronous `spawn` and returns an `AgentConnection`; what
 * the agent may do is decided by the host's `approve`.
 *
 * Guards (guard-design; values from §4.7): spawn to session ready 60 s (slowest observed 2.6 s); waiting for a
 * cancel to settle 10 s; shutdown 5 s after closing stdin, 5 s after SIGTERM, then SIGKILL of the namespace root;
 * waiting for another run to release a shared placeholder 15 min (containment-sweep.ts). Each ends only the run it
 * guards and reports why. No guard limits how long a turn may run.
 */
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { SANDBOX_TEMP_DIR } from '../../../shared/utils/shell/temp-dir.js';
import type {
  ExternalAgentEvent,
  ExternalAgentExit,
  ExternalAgentHost,
  ExternalAgentLaunch,
  ExternalAgentRun,
  ExternalAgentRunner,
  ExternalStop,
} from '../../../session/external/external-agent-port.js';
import { redactAgentTokens } from '../../../shared/lib/agent-token-redaction.js';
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
import { Deferred, EventQueue } from '../../../shared/lib/async-primitives.js';

const READY_TIMEOUT_MS = 60_000;
const CANCEL_SETTLE_MS = 10_000;
const SHUTDOWN_STEP_MS = 5_000;

/** Variables an agent process inherits; everything else (keys, tokens, proxies) stays with Term2. */
export const ENV_ALLOWLIST = [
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
] as const;

/** How one prompt ended, as the protocol reports it; `usage` is that prompt's own. */
export type PromptOutcome = {
  readonly stop: ExternalStop;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedReadTokens: number;
    readonly thoughtTokens: number;
  };
};

/** One protocol session over the agent process. */
export type AgentConnection = {
  /** Resolves once the session can take a prompt; the session it names, if the protocol knows it by then. */
  open(): Promise<{ readonly sessionId: string; readonly agentVersion: string; readonly tier?: string } | undefined>;
  /** Sends one prompt; settles when that prompt has ended (a rejection's `code`, if numeric, is reported). */
  prompt(text: string): Promise<PromptOutcome>;
  /** Cancels the running prompt; pending requests are answered as cancelled. */
  cancel(): void;
  /** Stops reading; the shutdown ladder follows. */
  close(): void;
  /** After the process has exited, before the run directory is removed: release what `open` made there. */
  dispose?(): void;
};

export type ConnectIo = {
  readonly launch: ExternalAgentLaunch;
  readonly host: ExternalAgentHost;
  /** The allowlisted environment plus the runner's `env`, and the contained run's TMPDIR. */
  readonly env: Readonly<Record<string, string>>;
  /** The contained run's private directory (agy's Term2 bridge puts its FIFOs there); absent when supervised. */
  readonly runDirectory?: string;
  /**
   * Starts the agent process, contained when the launch is: synchronous, and at most once per run. `env` replaces the
   * environment above (a protocol library may add its own variables to it).
   */
  spawn(argv: readonly string[], env?: Readonly<Record<string, string>>): ChildProcess;
  /** The ladder's SIGTERM for this process (see `terminate`). */
  terminate(child: ChildProcess): void;
  /** A port event the agent reported (text, thought, tool and session events). */
  emit(event: ExternalAgentEvent): void;
  /** The last part of the process's stderr, redacted. */
  stderrTail(): string;
};

export type ContainedRunnerOptions = {
  /** The run's containment profile; per launch, since a profile may name launch-specific paths. */
  readonly profile: (launch: ExternalAgentLaunch) => ContainmentProfile;
  /** The sandboxed shell's read inputs for this session (readPolicy, allowReadExtra, granted domains, home). */
  readonly policy: (launch: ExternalAgentLaunch) => Omit<ContainmentPolicyOptions, 'profile' | 'cwd' | 'write'>;
  /** Where each run's policy and placeholder record live; stale records are swept when the runner is created. */
  readonly stateDirectory: string;
  /** A shared-filesystem directory holding `stateDirectory` that must stay private to this user (containment-sweep.ts). */
  readonly privateRoot?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly readyTimeoutMs?: number;
  /**
   * Reads an agent-specific outcome out of how a prompt ended and the text it streamed since it was sent (agy's
   * quota message is an ordinary `end_turn`; its sign-in failure a `-32000` error). Absent: the stop as reported.
   */
  readonly classifyEnd?: (stop: ExternalStop, text: string) => ExternalStop;
  /** Told, for the log, of each protected link a run (or a crashed one) replaced and Term2 put back (link-guard.ts). */
  readonly onRestored?: (restored: readonly RestoredLink[]) => void;
  /** The protocol session over the process. */
  readonly connect: (io: ConnectIo) => AgentConnection;
  /** The agent carries on after a policy refusal within its turn (`ExternalAgentRun.continuesAfterRefusal`). */
  readonly continuesAfterRefusal?: true;
};

export function createContainedRunner(options: ContainedRunnerOptions): ExternalAgentRunner {
  const states = new ContainedRunStates(options.stateDirectory, undefined, options.privateRoot, options.onRestored);
  // Runs whose launcher died with an earlier Term2 left their placeholders and possibly replaced links.
  const swept = states.sweepStale().catch(() => undefined);
  return { start: (launch, host) => startRun(options, states, swept, launch, host) };
}

function startRun(
  options: ContainedRunnerOptions,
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
  const profile = options.profile(launch);
  let child: ChildProcess | undefined;
  let connection: AgentConnection | undefined;
  let state: ContainedRunState | undefined;
  let grants: GrantChannel | undefined;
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
  // The launcher's PID record; close() waits for it before it finishes the run's state.
  let recorded: Promise<unknown> = Promise.resolve();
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
    const read = options.classifyEnd?.(result, promptText) ?? result;
    // Every path's message (the agent's own error text, a rejection, the stderr tail) is redacted before Term2 keeps it.
    const said = 'message' in read && read.message !== undefined ? { message: redactAgentTokens(read.message) } : {};
    const end = { type: 'prompt_ended' as const, prompt: latest, result: { ...read, ...said } as ExternalStop };
    // After this turn of the event loop's I/O: srt logs a refused connection before the agent hears of it, but a
    // stdout read handled first would settle the run before the stderr line read in the same turn is seen.
    setImmediate(() => events.push(end));
  };
  const failure = (error: unknown): ExternalStop => {
    const tail = stderrTail.trim();
    const code = (error as { code?: unknown } | undefined)?.code;
    return {
      stop: 'error',
      message: `${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail.slice(-1500)}` : ''}`,
      ...(typeof code === 'number' ? { code } : {}),
    };
  };
  // Only the newest prompt's end is reported: a steer supersedes the prompt before it, which ends early. Every
  // prompt's usage is reported, a superseded one's included: it was spent.
  const send = (text: string): Promise<void> => {
    if (!connection) return Promise.reject(new Error('The external agent is not ready'));
    const ticket = (latest += 1);
    ended = false;
    promptText = '';
    inFlight = connection.prompt(text).then(
      (outcome) => {
        if (outcome.usage) events.push({ type: 'usage', prompt: ticket, ...outcome.usage });
        if (ticket === latest) endPrompt(outcome.stop);
      },
      (error: unknown) => {
        if (ticket === latest) endPrompt(failure(error));
      },
    );
    return Promise.resolve();
  };

  const onAbort = (): void => {
    // Pending requests are answered `cancelled` and the protocol's cancel goes out; the prompt then settles itself,
    // or the run is reported cancelled after CANCEL_SETTLE_MS and the driver's close() shuts the process down.
    connection?.cancel();
    cancelTimer ??= setTimeout(() => endPrompt({ stop: 'cancelled' }), CANCEL_SETTLE_MS);
    if (!connection) endPrompt({ stop: 'cancelled' });
  };

  const stillWanted = (): void => {
    if (closer.signal.aborted) throw new Error('The external agent run was closed before it started');
    host.signal.throwIfAborted();
  };
  const launchProcess = async (): Promise<void> => {
    await swept;
    stillWanted();
    await states.createRun(runId);
    const env: Record<string, string> = {};
    for (const key of ENV_ALLOWLIST) if (process.env[key] !== undefined) env[key] = process.env[key]!;
    Object.assign(env, options.env ?? {});
    let policyPath: string | undefined;
    if (launch.confined) {
      if (path.join(runDirectory, `claude-socks-${'0'.repeat(16)}.sock`).length > 107)
        throw new Error(`The state directory path is too long for srt's proxy sockets: ${options.stateDirectory}`);
      const base = { ...options.policy(launch), profile, cwd: launch.cwd, write: launch.write };
      await prepareProfilePaths(profile, base.home ?? os.homedir());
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
      policyPath = path.join(runDirectory, 'policy.json');
      await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      env.TMPDIR = runDirectory;
      env.CLAUDE_CODE_TMPDIR = scratch;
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
    }
    stillWanted();
    const spawn = (argv: readonly string[], spawnEnv?: Readonly<Record<string, string>>): ChildProcess => {
      if (child) throw new Error('The external agent process was already started');
      if (closer.signal.aborted || host.signal.aborted) throw new Error('The external agent run was closed');
      let command: string;
      let args: string[];
      if (policyPath) ({ command, args } = containedCommand(policyPath, argv));
      // Supervised mode (§1, item 6): no containment; a person decides every request.
      else [command, ...args] = argv as [string, ...string[]];
      const started = spawnProcess(command, args, {
        cwd: launch.cwd,
        env: { ...(spawnEnv ?? env) },
        stdio: launch.confined ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      });
      child = started;
      if (state && started.pid) {
        state = { ...state, launcherPid: started.pid };
        // A failed write fails the launch (awaited below): a crashed unrecorded launcher's placeholders would look held.
        recorded = states.record(runId, state);
        recorded.catch(() => undefined);
      }
      watch(started);
      return started;
    };
    connection = options.connect({
      launch,
      host,
      env,
      ...(policyPath ? { runDirectory } : {}),
      spawn,
      terminate: (process) => terminate(process, launch.confined),
      emit: (event) => {
        if (event.type === 'text' && promptText.length < 4000) promptText += event.delta;
        events.push(event);
      },
      stderrTail: () => stderrTail,
    });
    await recorded;
    launched.resolve();
    const opened = await withDeadline(connection.open(), options.readyTimeoutMs ?? READY_TIMEOUT_MS, exited.promise);
    if (opened)
      events.push({
        type: 'session',
        externalSessionId: opened.sessionId,
        agentVersion: opened.agentVersion,
        ...(opened.tier ? { tier: opened.tier } : {}),
      });
    ready.resolve();
    await send(launch.prompt);
  };

  const watch = (started: ChildProcess): void => {
    // srt gone: a grant's write fails (EPIPE) instead of throwing into the process, and the grant is not applied.
    started.stdio[CONTROL_FD]?.on('error', () => grants?.close());
    started.stderr?.setEncoding('utf8');
    started.stderr?.on('data', (chunk: string) => {
      const lines = (stderrPartial + chunk).split('\n');
      stderrPartial = lines.pop() ?? '';
      // Bounded: an unterminated line past 64 KiB is no refusal, and its start goes to the tail as it is.
      if (stderrPartial.length > 65_536) {
        lines.push(stderrPartial.slice(0, 4000));
        stderrPartial = '';
      }
      for (const line of lines) {
        // srt's debug output (`-d`) is not the agent's: only a refused connection is read out of it.
        if (!line.startsWith('[SandboxDebug]')) stderrTail = redactAgentTokens(`${stderrTail}${line}\n`).slice(-4000);
        grants?.observe(line);
        const refused = parseRefusedConnection(line);
        const target = refused && !profile.unaskedHosts?.includes(refused.host.toLowerCase()) && grantPattern(refused);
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
    started.on('error', (error) => {
      stderrTail += `\n${error.message}`;
      exited.resolve({ code: null, signal: null });
    });
    started.on('exit', (code, signal) => exited.resolve({ code, signal }));
  };

  host.signal.addEventListener('abort', onAbort, { once: true });
  void launchProcess().catch((error: unknown) => {
    launched.resolve();
    ready.reject(error);
    endPrompt(failure(error));
  });
  // Nothing more can arrive once the process has gone and its last prompt answer (or failure) is in.
  void exited.promise.then(async () => {
    connection?.close();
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
        connection?.close();
        child.stdin?.end();
        exit =
          (await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (terminate(child, launch.confined), await timeout(exited.promise, SHUTDOWN_STEP_MS)) ??
          (child.kill('SIGKILL'), await exited.promise);
      } else if (child) exit = await exited.promise;
      else connection?.close();
      await recorded.catch(() => undefined);
      // After the launcher has exited: no process of the run is left to replace a link again.
      const restored = state ? (await states.finish(runId, state).catch(() => undefined))?.restored ?? [] : [];
      if (restored.length) options.onRestored?.(restored);
      connection?.dispose?.();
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
    ...(options.continuesAfterRefusal ? { continuesAfterRefusal: true as const } : {}),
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
