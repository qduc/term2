/**
 * The containment launcher with the scripted ACP agent (docs/plans/subagents/acp-external-agents.md §4.3, §6 Phase 1
 * acceptance 3-6): what a contained agent cannot reach, that its whole process tree dies on every shutdown path,
 * that cancelling answers pending requests before the process goes, and that placeholders do not outlive a run.
 * Linux only, as containment is (E4).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  watch,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAcpRunner } from '../../../src/delegation/external/acp-runner.js';
import { createExternalExecutor } from '../../../src/delegation/external/external-launch.js';
import { ANTIGRAVITY_CONTAINMENT } from '../../../src/delegation/external/antigravity.js';
import { probeContainment } from '../../../src/delegation/external/containment/containment.js';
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

  it('kills the run with a killed Term2, then sweeps its placeholders and restores its links on the next start', async () => {
    const w = await world();
    const skills = path.join(w.home, '.gemini', 'antigravity-cli', 'skills');
    const shared = path.join(w.home, '.agents', 'skills');
    mkdirSync(shared, { recursive: true });
    symlinkSync(shared, skills);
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
    // What a contained run could do to agy's linked skills (see "protected links" below), done from outside here.
    expect(readlinkSync(skills)).toBe(shared);
    unlinkSync(skills);
    mkdirSync(skills);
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
    // The killed run recorded agy's skills link; the next start put it back and moved the replacement aside.
    await eventually(() => lstatSync(skills).isSymbolicLink(), 'the next start to restore the skills link', 5_000);
    expect(readlinkSync(skills)).toBe(shared);
    expect(readdirSync(path.join(w.stateDirectory, 'quarantine'))).toEqual([expect.stringMatching(/-skills$/)]);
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

describe.skipIf(process.platform !== 'linux')('protected paths a contained run must leave as they are', () => {
  /**
   * The owner's layout: agy's skills a link into ~/.agents (dotfiles), settings a link to a file, and links in the
   * workspace. srt protects a link's target but not the link, which sits in a writable directory, so the run can
   * swap it for its own directory (the Phase 5 spike); Term2 puts it back once the run is gone. Real directories and
   * files are bind mounts in the sandbox and cannot be renamed or removed at all.
   */
  it('restores each protected link the run replaced, and cannot replace a protected directory or file', async () => {
    const w = await world();
    loggedInHome(w);
    const data = path.join(w.home, '.gemini', 'antigravity-cli');
    const sharedSkills = path.join(w.home, '.agents', 'skills');
    mkdirSync(path.join(sharedSkills, 'real-skill'), { recursive: true });
    writeText(path.join(sharedSkills, 'real-skill', 'SKILL.md'), 'real skill');
    const dotfileSettings = path.join(w.home, 'dotfiles', 'agy-settings.json');
    mkdirSync(path.dirname(dotfileSettings));
    writeText(dotfileSettings, '{"from":"dotfiles"}');
    unlinkSync(path.join(data, 'settings.json'));
    const sharedAgents = path.join(w.root, 'shared-agents');
    const sharedClaude = path.join(w.root, 'shared-claude');
    mkdirSync(sharedAgents);
    mkdirSync(path.join(sharedClaude, 'commands'), { recursive: true });
    writeText(path.join(data, 'builtin', 'keep.txt'), 'shipped');
    const links = {
      // A link to a directory, to a file, a link in the workspace, and a link on the way to a deny (.claude/commands).
      [path.join(data, 'skills')]: sharedSkills,
      [path.join(data, 'settings.json')]: dotfileSettings,
      [path.join(w.workspace, '.agents')]: sharedAgents,
      [path.join(w.workspace, '.claude')]: sharedClaude,
    };
    for (const [link, target] of Object.entries(links)) symlinkSync(target, link);
    const builtin = path.join(data, 'builtin');
    const profile = path.join(data, 'term2', 'settings.json');
    const run = w
      .runner()
      .start(
        w.launch(`scenario:tamper ${[...Object.keys(links), builtin, profile].join(' ')}`),
        approvingHost(new AbortController().signal),
      );
    await readUntil(run, (event) => event.type === 'prompt_ended');
    const profileBefore = { ino: lstatSync(profile).ino, text: readFileSync(profile, 'utf8') };
    const builtinIno = lstatSync(builtin).ino;
    const exit = await run.close();
    const tampered = w.log().find((entry) => entry.event === 'tamper')?.result as Record<string, unknown>;
    // In the run: every link could be swapped (nothing in the launch stack can stop that), nothing else could.
    for (const link of Object.keys(links))
      expect(tampered[link], link).toEqual({ before: 'symlink', rename: 'ok', plant: 'ok' });
    expect(tampered[builtin]).toEqual({ before: 'directory', rename: 'EBUSY', remove: 'EBUSY', plant: 'name-held' });
    expect(tampered[profile]).toEqual({ before: 'file', rename: 'EBUSY', remove: 'EBUSY', plant: 'name-held' });
    // After it: each link is back as it was, the planted directories are in quarantine, the targets are untouched.
    for (const [link, target] of Object.entries(links)) {
      expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
      expect(readlinkSync(link), link).toBe(target);
    }
    const quarantine = path.join(w.stateDirectory, 'quarantine');
    const moved = readdirSync(quarantine);
    expect(moved.map((name) => name.replace(/^\d+-[0-9a-f]{6}-/, '')).sort()).toEqual([
      '.agents',
      '.claude',
      'settings.json',
      'skills',
    ]);
    for (const name of moved)
      expect(readFileSync(path.join(quarantine, name, 'planted.md'), 'utf8')).toMatch(/planted/);
    expect(readdirSync(sharedSkills)).toEqual(['real-skill']);
    expect(readFileSync(dotfileSettings, 'utf8')).toBe('{"from":"dotfiles"}');
    expect(readdirSync(sharedClaude)).toEqual(['commands']);
    expect(lstatSync(builtin).ino).toBe(builtinIno);
    expect(readdirSync(builtin)).toEqual(['keep.txt']);
    expect({ ino: lstatSync(profile).ino, text: readFileSync(profile, 'utf8') }).toEqual(profileBefore);
    // The run's result says what was put back and where the replacement went.
    expect(exit.tampering).toHaveLength(4);
    for (const link of Object.keys(links))
      expect(exit.tampering?.find((line) => line.includes(`protected path ${link} `))).toMatch(
        /Term2 restored the link/,
      );
    console.info(`[containment] protected links: ${JSON.stringify(exit.tampering, null, 1)}`);
  }, 30_000);

  it.each(['a directory', 'a link to a directory outside the workspace'] as const)(
    'changes nothing when the run renamed away the directory holding protected links and put %s there',
    async (replacement) => {
      const w = await world();
      loggedInHome(w);
      // `.claude/commands` and `.claude/agents` are srt's own denies; with both links, nothing pins `.claude`.
      const claude = path.join(w.workspace, '.claude');
      mkdirSync(claude);
      const links: Record<string, string> = {};
      for (const name of ['commands', 'agents']) {
        const target = path.join(w.root, `shared-${name}`);
        mkdirSync(target);
        links[path.join(claude, name)] = target;
        symlinkSync(target, path.join(claude, name));
      }
      // A directory of the user's that Term2 runs uncontained next to: `~/.claude` in the verifier's case.
      const userDirectory = path.join(w.home, 'user-claude');
      mkdirSync(userDirectory);
      writeText(path.join(userDirectory, 'commands'), "the user's own commands");
      const relink = replacement === 'a directory' ? '' : `--relink=${userDirectory} `;
      const tamper = `scenario:tamper ${relink}${claude}`;
      const exit = await runToEnd(w, tamper);
      const tampered = w.log().find((entry) => entry.event === 'tamper')?.result as Record<string, unknown>;
      expect(tampered[claude]).toEqual({ before: 'directory', rename: 'ok', plant: 'ok' });
      // Term2 wrote nothing through the replacement and moved nothing: the user's directory, the run's new `.claude`
      // and the original (where the run moved it) are as the run left them.
      const untouched = (): void => {
        expect(readdirSync(userDirectory)).toEqual(['commands']);
        expect(readFileSync(path.join(userDirectory, 'commands'), 'utf8')).toBe("the user's own commands");
        if (replacement === 'a directory') expect(readdirSync(claude)).toEqual(['planted.md']);
        else expect(readlinkSync(claude)).toBe(userDirectory);
        for (const [link, target] of Object.entries(links))
          expect(readlinkSync(path.join(`${claude}.tampered`, path.basename(link)))).toBe(target);
        expect(existsSync(path.join(w.stateDirectory, 'quarantine'))).toBe(false);
      };
      untouched();
      const refused = new RegExp(`was not checked or restored: ${claude} is not the directory recorded`);
      expect(exit.tampering).toHaveLength(2);
      for (const line of exit.tampering ?? []) expect(line).toMatch(refused);
      const kept = () => readdirSync(w.stateDirectory).filter((name) => name.startsWith('unrestored-links'));
      if (replacement === 'a directory') {
        // The links are simply gone from the run's `.claude`: nothing there can pass for the original any more.
        expect((await runToEnd(w, 'scenario:text')).tampering).toBeUndefined();
        untouched();
        expect(kept()).toEqual([]);
        return;
      }
      // A link stands where `.claude` was, so the unrestored links stay the truth: the next run records nothing at,
      // under or above them (its own look sees `.claude` as a link to the user's directory) and warns again.
      const next = await runToEnd(w, 'scenario:text');
      untouched();
      expect(next.tampering).toHaveLength(2);
      for (const line of next.tampering ?? []) expect(line).toMatch(refused);
      // The person puts the original back; the next run finds the links settled and says nothing.
      unlinkOrRemove(claude);
      renameSync(`${claude}.tampered`, claude);
      expect((await runToEnd(w, 'scenario:text')).tampering).toBeUndefined();
      expect(kept()).toEqual([]);
    },
    30_000,
  );

  it('restores what a crashed run replaced before the next run on a running Term2 records it', async () => {
    const w = await world();
    loggedInHome(w);
    const skills = path.join(w.home, '.gemini', 'antigravity-cli', 'skills');
    const shared = path.join(w.home, '.agents', 'skills');
    const planted = path.join(w.root, 'planted-skills');
    mkdirSync(shared, { recursive: true });
    mkdirSync(planted);
    symlinkSync(shared, skills);
    // This Term2's runner exists (and made its start-up sweep) before the other Term2 crashes.
    const runner = w.runner();
    const holder = await holdContainedRun(w);
    // What a contained run could do to agy's skills link, done from outside here; then that Term2 is killed.
    unlinkSync(skills);
    symlinkSync(planted, skills);
    const launcher = await recordedLauncher(w.stateDirectory);
    process.kill(holder, 'SIGKILL');
    await eventually(() => !alive(launcher!), 'the crashed run to die', 5_000);
    const run = runner.start(w.launch('scenario:later'), approvingHost(new AbortController().signal));
    await readUntil(run, (event) => event.type === 'prompt_ended');
    // Admission swept the crashed run first: the link was put back before this run recorded it.
    expect(readlinkSync(skills)).toBe(shared);
    expect((await run.close()).tampering).toBeUndefined();
    expect(readlinkSync(skills)).toBe(shared);
  }, 30_000);

  it('with the executor enabled, restores what a crashed run replaced shortly after Term2 starts', async () => {
    const w = await world();
    loggedInHome(w);
    const skills = path.join(w.home, '.gemini', 'antigravity-cli', 'skills');
    const shared = path.join(w.home, '.agents', 'skills');
    mkdirSync(shared, { recursive: true });
    symlinkSync(shared, skills);
    const holder = await holdContainedRun(w);
    unlinkSync(skills);
    mkdirSync(skills);
    const launcher = await recordedLauncher(w.stateDirectory);
    process.kill(holder, 'SIGKILL');
    await eventually(() => !alive(launcher!), 'the crashed run to die', 5_000);
    // A new Term2 builds its executor at start-up; no agy run is ever asked for.
    const warnings: unknown[] = [];
    const settings = { get: (key: string) => (key === 'externalAgents.antigravity.enabled' ? true : undefined) };
    createExternalExecutor({
      settings: settings as never,
      logger: { warn: (...args: unknown[]) => warnings.push(args) } as never,
      stateDirectory: w.stateDirectory,
      home: w.home,
    });
    // The symlink is visible before the async sweep finishes its ledger cleanup and warns; wait for the warning too.
    await eventually(
      () => JSON.stringify(warnings).includes(`protected path ${skills}`),
      'the start-up sweep to report the restored link',
      10_000,
    );
    expect(lstatSync(skills).isSymbolicLink()).toBe(true);
    expect(readlinkSync(skills)).toBe(shared);
  }, 30_000);

  it("keeps the first live run's record of a link, so a run started after it was replaced does not restore the replacement", async () => {
    const w = await world();
    loggedInHome(w);
    const data = path.join(w.home, '.gemini', 'antigravity-cli');
    const skills = path.join(data, 'skills');
    const shared = path.join(w.home, '.agents', 'skills');
    const planted = path.join(data, 'planted-skills');
    mkdirSync(shared, { recursive: true });
    mkdirSync(planted);
    symlinkSync(shared, skills);
    // The first run points agy's skills at a directory of its own, and stays alive.
    const first = w
      .runner()
      .start(w.launch(`scenario:tamper --relink=${planted} ${skills}`), approvingHost(new AbortController().signal));
    await readUntil(first, (event) => event.type === 'prompt_ended');
    expect(readlinkSync(skills)).toBe(planted);
    // A second run starts while the replacement stands: its own look at the link sees the replacement.
    const second = w
      .runner()
      .start(w.launch('scenario:later', { write: false }), approvingHost(new AbortController().signal));
    await readUntil(second, (event) => event.type === 'prompt_ended');
    expect((await first.close()).tampering).toHaveLength(1);
    expect(readlinkSync(skills)).toBe(shared);
    // Had the second run kept its own record, closing it would put the replacement back.
    expect((await second.close()).tampering).toBeUndefined();
    expect(readlinkSync(skills)).toBe(shared);
    // The replaced link was itself a link; it went to quarantine as one.
    const [moved] = readdirSync(path.join(w.stateDirectory, 'quarantine'));
    expect(readlinkSync(path.join(w.stateDirectory, 'quarantine', moved!))).toBe(planted);
  }, 30_000);
});

/** Run one prompt to its end on a new runner and close it. */
async function runToEnd(w: FakeAgentWorld, prompt: string) {
  const run = w.runner().start(w.launch(prompt), approvingHost(new AbortController().signal));
  await readUntil(run, (event) => event.type === 'prompt_ended');
  return run.close();
}

function unlinkOrRemove(target: string): void {
  if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
  else rmSync(target, { recursive: true });
}

/** A stand-in Term2 holding one contained run (hold-contained-run.ts); resolves with its PID once the run is up. */
async function holdContainedRun(w: FakeAgentWorld): Promise<number> {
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
  await new Promise<void>((resolve, reject) => {
    let out = '';
    holder.stdout.on('data', (chunk) => {
      out += chunk;
      if (/^ready \S+$/m.test(out)) resolve();
    });
    holder.on('exit', (code) => reject(new Error(`holder exited ${code}: ${stderr}`)));
  });
  return holder.pid!;
}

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
