/**
 * The containment launcher with the scripted ACP agent (docs/plans/subagents/acp-external-agents.md §4.3, §6 Phase 1
 * acceptance 3-6): what a contained agent cannot reach, that its whole process tree dies on every shutdown path,
 * that cancelling answers pending requests before the process goes, and that placeholders do not outlive a run.
 * Linux only, as containment is (E4).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, watch } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAcpRunner } from '../../../src/delegation/external/acp-runner.js';
import { ANTIGRAVITY_CONTAINMENT } from '../../../src/delegation/external/antigravity.js';
import { probeContainment } from '../../../src/delegation/external/containment.js';
import { SANDBOX_TEMP_DIR } from '../../../src/shared/utils/shell/temp-dir.js';
import type { ExternalAgentEvent } from '../../../src/session/external/external-agent-port.js';
import {
  alive,
  approvingHost,
  eventually,
  FAKE_ACP_AGENT,
  fakeAgentWorld,
  grandchildPid,
  pidsWithArgv,
  readUntil,
  recordedLauncher,
  recordedLaunchers,
  writeText,
  type FakeAgentWorld,
} from '../../helpers/fake-acp-agent.js';

const TSX = createRequire(import.meta.url).resolve('tsx/esm');
const HOLD_RUN = new URL('../../fixtures/acp-agent/hold-contained-run.ts', import.meta.url).pathname;
const worlds: FakeAgentWorld[] = [];
const started: number[] = [];

async function world(): Promise<FakeAgentWorld> {
  const created = await fakeAgentWorld();
  worlds.push(created);
  return created;
}

afterEach(async () => {
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const created of worlds.splice(0)) await created.dispose();
});

const spawnedMarker = (events: readonly ExternalAgentEvent[]): string => {
  const text = events.find((event) => event.type === 'text' && event.delta.startsWith('spawned '));
  if (text?.type !== 'text') throw new Error('The fixture did not report its grandchild');
  return text.delta.slice('spawned '.length);
};

/** Paths srt leaves on the real filesystem while a run lasts: the workspace's missing mandatory denies. */
const WORKSPACE_PLACEHOLDERS = ['.agents', '.agent', '.vscode', '.idea', '.gitconfig', '.mcp.json'];

describe.skipIf(process.platform !== 'linux')('external agent containment', () => {
  beforeAll(async () => {
    // Fail, not skip, on a Linux host that cannot contain: the CI integration lane installs bubblewrap and socat.
    expect(await probeContainment()).toMatchObject({ available: true });
  }, 30_000);

  it('denies a write outside the policy, a read of a denied path, and a host off the allowlist, with runs in parallel', async () => {
    // Four runs at once: every contained srt is PID 1 of its namespace, and srt names its proxy socket by PID, so
    // runs sharing a TMPDIR reached each other's proxy (407 or 502 instead of 403) until each got its own.
    const probes = await Promise.all(
      [1, 2, 3, 4].map(async () => {
        const w = await world();
        const outside = path.join(w.root, 'outside.txt');
        const secret = path.join(w.home, '.ssh', 'id_ed25519');
        mkdirSync(path.dirname(secret));
        writeText(secret, 'fixture secret');
        const run = w
          .runner()
          .start(w.launch(`scenario:probe ${outside} ${secret}`), approvingHost(new AbortController().signal));
        const events = await readUntil(run, (event) => event.type === 'prompt_ended');
        await run.close();
        expect(existsSync(outside)).toBe(false);
        expect(events.at(-1)).toEqual({ type: 'prompt_ended', prompt: 1, result: { stop: 'end_turn' } });
        // The agent is PID 2 of its own PID namespace (srt's node is 1), so its tree cannot outlive the namespace.
        expect(w.log().find((entry) => entry.event === 'started')?.pid).toBe(2);
        const probe = w.log().find((entry) => entry.event === 'probe');
        // The agent's TMPDIR is its own scratch directory, not srt's socket directory under the state directory.
        expect(String(probe?.tmpdir)).toMatch(new RegExp(`^${SANDBOX_TEMP_DIR}/external-[0-9a-f]{16}$`));
        return probe?.result;
      }),
    );
    // EROFS: everything outside allowWrite is a read-only bind; ENOENT: the credential path is masked, not just
    // unreadable; 403: srt's proxy refuses CONNECT to a host the policy does not list, so the run reached its own
    // proxy (another run's would answer 407, without this run's token).
    for (const probe of probes)
      expect(probe).toEqual({ outsideWrite: 'EROFS', deniedRead: 'ENOENT', proxyStatus: 403, tmpWrite: 'written' });
  }, 30_000);

  it.each([
    ['closing stdin', ''],
    ['SIGTERM', 'ignore-eof'],
    ['SIGKILL of the launcher', ''],
  ] as const)(
    'kills a setsid grandchild when the run ends by %s',
    async (how, argument) => {
      const w = await world();
      const run = w
        .runner()
        .start(w.launch(`scenario:grandchild ${argument}`), approvingHost(new AbortController().signal));
      const marker = spawnedMarker(await readUntil(run, (event) => event.type === 'text'));
      const grandchild = await grandchildPid(marker);
      const launcher = await recordedLauncher(w.stateDirectory);
      expect(grandchild).toBeGreaterThan(0);
      expect(launcher).toBeGreaterThan(0);
      // The grandchild left the agent's session and process group, so only the PID namespace can still reach it.
      expect(alive(grandchild!) && alive(launcher!)).toBe(true);
      if (how === 'SIGKILL of the launcher') process.kill(launcher!, 'SIGKILL');
      const startedAt = Date.now();
      const exit = await run.close();
      const took = Date.now() - startedAt;
      expect(alive(launcher!)).toBe(false);
      await eventually(() => !alive(grandchild!), `grandchild ${grandchild} to die`, 5_000);
      expect(pidsWithArgv(['sleep', marker])).toEqual([]);
      if (how === 'closing stdin') {
        expect(exit).toMatchObject({ code: 0, signal: null });
        expect(took).toBeLessThan(5_000);
      } else if (how === 'SIGTERM') {
        // The agent ignores EOF, so the ladder waits its 5 s step and sends SIGTERM to srt, which ends the agent
        // and exits before the SIGKILL step would come due.
        expect(exit.signal).not.toBe('SIGKILL');
        expect(took).toBeGreaterThanOrEqual(5_000);
        expect(took).toBeLessThan(10_000);
        expect(w.log().some((entry) => entry.event === 'stdin_closed' && entry.ignoreEof === true)).toBe(true);
      } else expect(exit).toMatchObject({ code: null, signal: 'SIGKILL' });
      console.info(
        `[containment] ${how}: launcher ${launcher} exit ${JSON.stringify(
          exit.signal ?? exit.code,
        )} in ${took} ms; grandchild ${grandchild} gone`,
      );
    },
    30_000,
  );

  it('answers a pending permission request cancelled, then settles only after the launcher has exited', async () => {
    const w = await world();
    const controller = new AbortController();
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    const run = w.runner().start(w.launch('scenario:hang permission'), {
      signal: controller.signal,
      // Nobody answers: the request stays pending until the cancel.
      approve: () => {
        asked();
        return new Promise(() => {});
      },
      ask: async () => 'decline',
    });
    const reading = readUntil(run, (event) => event.type === 'prompt_ended');
    await approvalAsked;
    const launcher = await recordedLauncher(w.stateDirectory);
    controller.abort();
    const events = await reading;
    expect(events.at(-1)).toEqual({ type: 'prompt_ended', prompt: 1, result: { stop: 'cancelled' } });
    const log = w.log();
    const permission = log.find((entry) => entry.event === 'permission');
    const cancel = log.find((entry) => entry.event === 'cancel');
    expect(permission).toMatchObject({ toolCallId: 'h1', outcome: 'cancelled' });
    // Both reached the agent. (Their log times cannot show wire order: the agent logs the answer after its await.)
    expect(cancel).toMatchObject({ event: 'cancel' });
    expect(alive(launcher!)).toBe(true);
    await run.close();
    expect(alive(launcher!)).toBe(false);
  }, 30_000);

  it('removes placeholders after a SIGKILL of the launcher, keeping a real .agents the user made', async () => {
    const w = await world();
    const before = readdirSync(w.workspace).sort();
    const run = w.runner().start(w.launch('scenario:grandchild'), approvingHost(new AbortController().signal));
    await readUntil(run, (event) => event.type === 'text');
    for (const name of WORKSPACE_PLACEHOLDERS) expect(existsSync(path.join(w.workspace, name)), name).toBe(true);
    const settings = path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json');
    expect(lstatSync(settings).size).toBe(0);
    userReplacesAgentsPlaceholder(w);
    const launcher = await recordedLauncher(w.stateDirectory);
    process.kill(launcher!, 'SIGKILL');
    await run.close();
    expect(readdirSync(w.workspace).sort()).toEqual([...before, '.agents'].sort());
    expect(readdirSync(path.join(w.workspace, '.agents'))).toEqual(['rules.md']);
    expect(existsSync(settings)).toBe(false);
    expect(readdirSync(w.stateDirectory).filter((name) => name.endsWith('.json'))).toEqual([]);
  }, 30_000);

  it('kills the run with a killed Term2 and sweeps its placeholders on the next start', async () => {
    const w = await world();
    const holder = spawn(
      process.execPath,
      ['--import', TSX, HOLD_RUN, w.home, w.workspace, w.stateDirectory, w.logFile],
      {
        cwd: w.root,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    started.push(holder.pid!);
    let stderr = '';
    holder.stderr.on('data', (chunk) => (stderr += chunk));
    const marker = await new Promise<string>((resolve, reject) => {
      let out = '';
      holder.stdout.on('data', (chunk) => {
        out += chunk;
        const ready = /^ready (\S+)$/m.exec(out);
        if (ready) resolve(ready[1]!);
      });
      holder.on('exit', (code) => reject(new Error(`holder exited ${code}: ${stderr}`)));
    });
    const grandchild = await grandchildPid(marker);
    const launcher = await recordedLauncher(w.stateDirectory);
    const [scratch] = runStates(w.stateDirectory).map((state) => state.scratch!);
    expect(existsSync(scratch!)).toBe(true);
    for (const name of WORKSPACE_PLACEHOLDERS) expect(existsSync(path.join(w.workspace, name)), name).toBe(true);
    userReplacesAgentsPlaceholder(w);
    process.kill(holder.pid!, 'SIGKILL');
    // The parent-death signal takes `unshare` down with its owner; the PID namespace takes the grandchild.
    await eventually(() => !alive(launcher!) && !alive(grandchild!), 'the launcher and grandchild to die', 5_000);
    // Nothing swept yet: srt was killed before it could remove its placeholders.
    expect(existsSync(path.join(w.workspace, '.vscode'))).toBe(true);
    w.runner();
    await eventually(
      () => WORKSPACE_PLACEHOLDERS.every((name) => name === '.agents' || !existsSync(path.join(w.workspace, name))),
      'the next start to sweep the placeholders',
      5_000,
    );
    expect(readdirSync(path.join(w.workspace, '.agents'))).toEqual(['rules.md']);
    await eventually(
      () => readdirSync(w.stateDirectory).filter((name) => name.endsWith('.json')).length === 0,
      'the stale run state to be forgotten',
      5_000,
    );
    // The killed run's own TMPDIR goes with its state.
    expect(existsSync(scratch!)).toBe(false);
  }, 30_000);
});

describe.skipIf(process.platform !== 'linux')('contained runs sharing one agy home', () => {
  it('runs two at once when its protected paths exist or are prepared, each seeing only its own proxy sockets', async () => {
    const w = await world();
    loggedInHome(w);
    const runs = [1, 2].map(() =>
      w.runner().start(w.launch('scenario:later', { write: false }), approvingHost(new AbortController().signal)),
    );
    await Promise.all(runs.map((run) => readUntil(run, (event) => event.type === 'prompt_ended')));
    // Both launched and are alive at once: the prepared paths left nothing for them to share.
    const launchers = recordedLaunchers(w.stateDirectory);
    expect(launchers.filter(alive)).toHaveLength(2);
    const data = path.join(w.home, '.gemini', 'antigravity-cli');
    expect(lstatSync(path.join(data, 'plugins')).isDirectory()).toBe(true);
    expect(lstatSync(path.join(data, 'skills')).isDirectory()).toBe(true);
    expect(JSON.parse(readFileSync(path.join(data, 'term2', 'settings.json'), 'utf8'))).toEqual({
      toolPermission: 'strict',
      allowNonWorkspaceAccess: false,
    });
    const runsDirectory = path.join(w.stateDirectory, 'runs');
    expect(readdirSync(runsDirectory)).toHaveLength(2);
    for (const run of runs) {
      await run.steer(`${path.join(w.root, 'outside.txt')} ${path.join(w.root, 'absent')} ${runsDirectory}`);
      await readUntil(run, (event) => event.type === 'prompt_ended');
    }
    // Each lists one entry in `runs/`, its own (srt binds its bridge socket there); the other run's is hidden.
    const probes = w.log().filter((entry) => entry.event === 'probe');
    expect(probes.map((entry) => entry.result)).toEqual([
      { outsideWrite: 'EROFS', deniedRead: 'ENOENT', proxyStatus: 403, tmpWrite: 'written', hiddenEntries: 1 },
      { outsideWrite: 'EROFS', deniedRead: 'ENOENT', proxyStatus: 403, tmpWrite: 'written', hiddenEntries: 1 },
    ]);
    await Promise.all(runs.map((run) => run.close()));
  }, 30_000);

  it('holds a second run while the first holds a placeholder it would share, so its deny outlives the first (B1)', async () => {
    const w = await world();
    loggedInHome(w);
    const settings = path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json');
    unlinkSync(settings);
    const first = w
      .runner()
      .start(w.launch('scenario:later', { write: false }), approvingHost(new AbortController().signal));
    await readUntil(first, (event) => event.type === 'prompt_ended');
    expect(lstatSync(settings).size).toBe(0); // the first run's srt placeholder
    const second = w
      .runner()
      .start(w.launch('scenario:later', { write: false }), approvingHost(new AbortController().signal));
    const secondReady = readUntil(second, (event) => event.type === 'prompt_ended');
    // The second run records no state (so it has not launched) while the first runs.
    // sleep-ok: observes that the second run does not launch; unblocked it records its launcher within ~100 ms
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(recordedLaunchers(w.stateDirectory)).toHaveLength(1);
    const startedAt = Date.now();
    await first.close();
    await secondReady;
    console.info(`[containment] B1: second run admitted ${Date.now() - startedAt} ms after the first closed`);
    // Written after the first run's srt removed its placeholder: before the wait, the second run's deny went with it.
    await second.steer(`${settings} ${path.join(w.root, 'absent')}`);
    await readUntil(second, (event) => event.type === 'prompt_ended');
    // EACCES or EROFS: the second run's own placeholder (read-only file, read-only bind); never `written`.
    const probe = w.log().find((entry) => entry.event === 'probe')?.result as { outsideWrite?: string } | undefined;
    expect(['EACCES', 'EROFS']).toContain(probe?.outsideWrite);
    expect(lstatSync(settings).size).toBe(0);
    await second.close();
    expect(existsSync(settings)).toBe(false);
  }, 30_000);

  it('ends a run cancelled while it waits for admission at once, while the holder still runs (R1)', async () => {
    const w = await world();
    loggedInHome(w);
    unlinkSync(path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json'));
    const holder = w
      .runner()
      .start(w.launch('scenario:later', { write: false }), approvingHost(new AbortController().signal));
    await readUntil(holder, (event) => event.type === 'prompt_ended');
    const [holderLauncher] = recordedLaunchers(w.stateDirectory);
    const controller = new AbortController();
    const waiting = w.runner().start(w.launch('scenario:later', { write: false }), approvingHost(controller.signal));
    const waited = await readUntil(waiting, (event) => event.type === 'waiting');
    expect(waited.at(-1)).toMatchObject({ type: 'waiting' });
    controller.abort();
    expect((await readUntil(waiting, (event) => event.type === 'prompt_ended')).at(-1)).toEqual({
      type: 'prompt_ended',
      // No prompt was sent: a launch that ends before its first prompt reports prompt 0.
      prompt: 0,
      result: { stop: 'cancelled' },
    });
    // Before the fix the admission poll ignored the abort, so this close() waited for the holder (or 15 min).
    const startedAt = Date.now();
    await waiting.close();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    console.info(`[containment] R1: cancelled waiter closed in ${Date.now() - startedAt} ms`);
    expect(alive(holderLauncher!)).toBe(true);
    expect(recordedLaunchers(w.stateDirectory)).toEqual([holderLauncher]);
    await holder.close();
  }, 30_000);

  it('refuses to launch when a writable root contains the state directory', async () => {
    const w = await world();
    const run = createAcpRunner({
      profile: ANTIGRAVITY_CONTAINMENT,
      argv: () => [process.execPath, FAKE_ACP_AGENT],
      policy: () => ({ home: w.home }),
      stateDirectory: path.join(w.workspace, 'state'),
      clientVersion: 'integration',
    }).start(w.launch('scenario:text'), approvingHost(new AbortController().signal));
    const events = await readUntil(run, (event) => event.type === 'prompt_ended');
    await run.close();
    expect(events.at(-1)).toMatchObject({ type: 'prompt_ended', result: { stop: 'error' } });
    const ended = events.at(-1);
    expect(ended?.type === 'prompt_ended' && ended.result.stop === 'error' && ended.result.message).toMatch(
      /writable root .* contains the state directory/,
    );
    expect(w.log()).toEqual([]);
  }, 30_000);

  it.each([0, 5, 10, 20])(
    'leaves no state, directory or process when closed %i ms after start (N1)',
    async (ms) => {
      const w = await world();
      const runsDirectory = path.join(w.stateDirectory, 'runs');
      mkdirSync(runsDirectory, { recursive: true });
      const runIds = new Set<string>();
      const watcher = watch(runsDirectory, (_, name) => name && runIds.add(String(name)));
      try {
        const controller = new AbortController();
        const run = w.runner().start(w.launch('scenario:later'), approvingHost(controller.signal));
        // sleep-ok: places the close at a point of the launch (the race under test); 0-20 ms spans its state writes
        if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
        controller.abort();
        await run.close();
        // sleep-ok: observes that no late launch step leaves state; the old race wrote it within ms of close()
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(readdirSync(w.stateDirectory).filter((name) => name !== 'runs')).toEqual([]);
        expect(readdirSync(runsDirectory)).toEqual([]);
        for (const id of runIds) expect(existsSync(path.join(SANDBOX_TEMP_DIR, `external-${id}`)), id).toBe(false);
        expect(WORKSPACE_PLACEHOLDERS.filter((name) => existsSync(path.join(w.workspace, name)))).toEqual([]);
        // A launch that got as far as the agent saw its stdin close (close() waited for it); none outlived close().
        const events = w.log().map((entry) => entry.event);
        expect(events.length === 0 || events.includes('stdin_closed'), events.join()).toBe(true);
      } finally {
        watcher.close();
      }
    },
    30_000,
  );
});

/** agy's home once it has logged in: the protected paths it creates for itself exist. */
function loggedInHome(w: FakeAgentWorld): void {
  const data = path.join(w.home, '.gemini', 'antigravity-cli');
  for (const directory of [
    path.join(w.home, '.gemini', 'config'),
    ...['builtin', 'updater'].map((name) => path.join(data, name)),
  ])
    mkdirSync(directory, { recursive: true });
  writeText(path.join(data, 'settings.json'), '{}');
}

/** The user deletes the `.agents` placeholder outside the sandbox and makes a real directory there mid-run. */
function userReplacesAgentsPlaceholder(w: FakeAgentWorld): void {
  const agents = path.join(w.workspace, '.agents');
  expect(lstatSync(agents).isFile() && lstatSync(agents).size === 0).toBe(true);
  unlinkSync(agents);
  mkdirSync(agents);
  writeText(path.join(agents, 'rules.md'), 'my rules');
}

/** The runner's state files: what a run recorded before launch. */
function runStates(stateDirectory: string): { readonly scratch?: string }[] {
  return readdirSync(stateDirectory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(path.join(stateDirectory, name), 'utf8')) as { scratch?: string });
}
