/**
 * The scripted ACP agent (tests/fixtures/acp-agent/fake-acp-agent.mjs) behind the real containment launcher, for
 * the external-agent integration tests (docs/plans/subagents/acp-external-agents.md §6 Phase 1).
 *
 * Each world is an isolated temp root: a fake HOME holding agy's data directory (the only place the contained agent
 * may write besides its workspace), a workspace, and the runner's state directory. The real agy profile's policy
 * is composed over it, so the deny and placeholder paths are the ones a real run gets.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpRunner } from '../../src/delegation/external/acp-runner.js';
import { ANTIGRAVITY_CONTAINMENT } from '../../src/delegation/external/antigravity.js';
import type {
  ExternalAgentEvent,
  ExternalAgentHost,
  ExternalAgentLaunch,
  ExternalAgentRun,
  ExternalAgentRunner,
} from '../../src/session/external/external-agent-port.js';

export const FAKE_ACP_AGENT = fileURLToPath(new URL('../fixtures/acp-agent/fake-acp-agent.mjs', import.meta.url));

export type FakeAgentWorld = {
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly stateDirectory: string;
  /** The fixture's JSON-lines log, in agy's (writable) data directory. */
  readonly logFile: string;
  runner(): ExternalAgentRunner;
  launch(prompt: string, overrides?: Partial<ExternalAgentLaunch>): ExternalAgentLaunch;
  log(): readonly Record<string, unknown>[];
  dispose(): Promise<void>;
};

export async function fakeAgentWorld(prefix = 'term2-fake-acp-'): Promise<FakeAgentWorld> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const stateDirectory = path.join(root, 'state');
  const dataDirectory = path.join(home, '.gemini', 'antigravity-cli');
  await mkdir(dataDirectory, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const logFile = path.join(dataDirectory, 'fake-acp.log');
  // Every run started here is closed on dispose, so a failed test leaves no process or scratch directory behind.
  const runs: ExternalAgentRun[] = [];
  return {
    root,
    home,
    workspace,
    stateDirectory,
    logFile,
    runner: () => {
      const runner = createAcpRunner({
        profile: ANTIGRAVITY_CONTAINMENT,
        argv: () => [process.execPath, FAKE_ACP_AGENT],
        policy: () => ({ home }),
        stateDirectory,
        env: { FAKE_ACP_LOG: logFile },
        clientVersion: 'integration',
      });
      return {
        start: (launch, host) => {
          const run = runner.start(launch, host);
          runs.push(run);
          return run;
        },
      };
    },
    launch: (prompt, overrides = {}) => ({
      agentId: 'antigravity',
      role: 'agent',
      prompt,
      systemAppend: 'Fixture role framing.',
      cwd: workspace,
      write: true,
      config: {},
      confined: true,
      ...overrides,
    }),
    log: () =>
      existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
    dispose: async () => {
      await Promise.all(runs.map((run) => run.close().catch(() => undefined)));
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** A host that approves every request as a person would, and answers questions with `answer`. */
export function approvingHost(
  signal: AbortSignal,
  answer: Record<string, string> = {},
): ExternalAgentHost & { readonly approvals: string[] } {
  const approvals: string[] = [];
  return {
    signal,
    approvals,
    approve: async (request) => {
      approvals.push(request.agentCallId);
      return { decision: 'approve', by: 'person' };
    },
    ask: async () => answer,
  };
}

/** Read events until `until` matches (that event included) or the stream ends. */
export async function readUntil(
  run: ExternalAgentRun,
  until: (event: ExternalAgentEvent) => boolean,
  seen: ExternalAgentEvent[] = [],
): Promise<ExternalAgentEvent[]> {
  const iterator = run.events[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done) return seen;
    seen.push(next.value);
    if (until(next.value)) return seen;
  }
}

/** Whether a host PID is a running (not zombie) process. */
export function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

/** The host PIDs whose argv is exactly `argv` (a /proc scan; the fixture's grandchild has a unique marker). */
export function pidsWithArgv(argv: readonly string[]): number[] {
  const wanted = `${argv.join('\0')}\0`;
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8') === wanted && alive(Number(entry))) found.push(Number(entry));
    } catch {
      // exited meanwhile
    }
  }
  return found;
}

/** The launcher PID of the one run recorded in `stateDirectory`, once the runner has recorded it. */
export async function recordedLauncher(stateDirectory: string): Promise<number> {
  await eventually(() => recordedLaunchers(stateDirectory).length === 1, 'the launcher PID to be recorded', 5_000);
  return recordedLaunchers(stateDirectory)[0]!;
}

/** The PID of the fixture's `setsid sleep <marker>` grandchild, once it has exec'd `sleep`. */
export async function grandchildPid(marker: string): Promise<number> {
  await eventually(() => pidsWithArgv(['sleep', marker]).length === 1, `the grandchild sleep ${marker}`, 5_000);
  return pidsWithArgv(['sleep', marker])[0]!;
}

/** The launcher PIDs recorded in the runner's state files (one per live contained run). */
export function recordedLaunchers(stateDirectory: string): number[] {
  if (!existsSync(stateDirectory)) return [];
  return readdirSync(stateDirectory)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      const state = JSON.parse(readFileSync(path.join(stateDirectory, name), 'utf8')) as { launcherPid?: number };
      return state.launcherPid ? [state.launcherPid] : [];
    });
}

/** Poll a condition with a hard deadline (no fixed sleeps standing in for an event). */
export async function eventually(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25)); // sleep-ok: 25 ms poll of /proc or the log; the caller's deadline bounds the wait
  }
}

export function writeText(filePath: string, text: string): void {
  writeFileSync(filePath, text);
}
