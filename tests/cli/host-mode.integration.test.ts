// Step 14f: which host a built-CLI launch uses. Daemon mode is the default; `--in-process` is the
// escape hatch. Each world isolates HOME, XDG and the runtime directory, so the daemons here never
// meet the developer's own.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { connectOrStartDaemon, sendSingleRpc } from '../../src/app/daemon/daemon-bootstrap.js';
import { spawnTerminal } from '../helpers/terminal-e2e.js';
import { copyBuiltCli } from '../helpers/copy-built-cli.js';
import { integrationCliPath } from '../helpers/integration-cli.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  writeWorldSettings,
  type LoopbackProvider,
  type World,
} from '../helpers/loopback-chat-world.js';

const projectRoot = path.resolve(import.meta.dirname, '../..');
const ANSWER = 'HOST-MODE-ANSWER';

let world: World | undefined;
let provider: LoopbackProvider | undefined;
let oldDaemon: ChildProcess | undefined;

afterEach(async () => {
  oldDaemon?.kill('SIGKILL');
  oldDaemon = undefined;
  await provider?.close();
  provider = undefined;
  removeWorld(world);
  world = undefined;
});

async function prepare(): Promise<World> {
  world = createWorld('term2-host-mode');
  provider = await startLoopbackProvider({ turns: [{ text: ANSWER }, { text: ANSWER }] });
  writeWorldSettings(world, provider.baseUrl, { sandbox: { enabled: false } });
  return world;
}

function daemonStatus(env: NodeJS.ProcessEnv, cwd: string) {
  return runCli({ ...world!, env }, integrationCliPath(), ['daemon', 'status'], { cwd }).then((result) => {
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as {
      pid: number;
      daemonVersion: string;
      daemonBuildId?: string;
      activeSessionCount: number;
      attachedClientCount: number;
    };
  });
}

it('runs a headless turn in-process with --in-process and starts no daemon', { timeout: 60_000 }, async () => {
  const w = await prepare();
  const result = await runCli(w, integrationCliPath(), ['--in-process', '--profile', 'bare', 'Say something']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(ANSWER);
  expect(provider!.requests()).toHaveLength(1);
  // No daemon was started for this world: no socket or lock under its runtime directory.
  expect(fs.readdirSync(path.join(w.root, 'runtime'))).toEqual([]);
});

it(
  'replaces an idle daemon from another term2 version on the default store, which `term2 daemon status` finds, and closes the headless session',
  { timeout: 90_000 },
  async () => {
    const w = await prepare();
    // The default store (no TERM2_CONVERSATIONS_DIR): clients, `term2 serve` and `term2 daemon` must agree on one socket.
    const { TERM2_CONVERSATIONS_DIR: _store, ...rest } = w.env;
    // About the daemon itself, so an in-process run of the suite must not reach it.
    const env = { ...rest, TERM2_IN_PROCESS: '0' };
    const cwd = w.workspace;

    // An "older installation": the same build, but its package.json names another version.
    const oldRoot = path.join(w.root, 'old-install');
    copyBuiltCli(path.join(projectRoot, 'dist'), path.join(oldRoot, 'dist'));
    const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
      version: string;
    };
    fs.writeFileSync(path.join(oldRoot, 'package.json'), JSON.stringify({ ...manifest, version: '0.0.1-old' }));
    fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(oldRoot, 'node_modules'), 'dir');
    const oldEntry = path.join(oldRoot, 'dist', path.relative(path.join(projectRoot, 'dist'), integrationCliPath()));
    oldDaemon = spawn(process.execPath, [oldEntry, 'daemon'], { env, cwd, stdio: 'ignore' });
    const socket = path.join(w.root, 'runtime', 'term2-daemon', 'daemon.sock');
    await expect.poll(() => fs.existsSync(socket), { timeout: 20_000, interval: 50 }).toBe(true);

    const before = await daemonStatus(env, cwd);
    expect(before).toMatchObject({ pid: oldDaemon.pid, daemonVersion: '0.0.1-old' });

    const result = await runCli({ ...w, env }, integrationCliPath(), ['--profile', 'bare', 'Say something'], { cwd });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(ANSWER);
    // The client shut the idle old daemon down and started its own.
    await expect.poll(() => oldDaemon!.exitCode !== null, { timeout: 15_000, interval: 50 }).toBe(true);

    // The replacement is this installation's daemon, on the same socket; the run closed its session.
    const after = await daemonStatus(env, cwd);
    expect(after.daemonVersion).toBe(manifest.version);
    expect(after.pid).not.toBe(before.pid);
    // The idle close runs a turn of the event loop after the client leaves, so poll for it.
    await expect
      .poll(async () => (await daemonStatus(env, cwd)).activeSessionCount, { timeout: 10_000, interval: 100 })
      .toBe(0);
    const store = path.join(w.home, '.local', 'share', 'term2-nodejs', 'conversations-next');
    expect(fs.readdirSync(store).filter((name) => name.endsWith('.jsonl'))).toHaveLength(1);

    const stopped = await runCli({ ...w, env }, integrationCliPath(), ['daemon', 'stop'], { cwd });
    expect(stopped.status, stopped.stderr).toBe(0);
    await expect.poll(() => fs.existsSync(socket), { timeout: 10_000, interval: 50 }).toBe(false);
  },
);

it('replaces a same-version rebuild only after the last other client leaves', { timeout: 60_000 }, async () => {
  const w = await prepare();
  const env = { ...w.env, TERM2_IN_PROCESS: '0' };
  const cwd = w.workspace;
  const installation = path.join(w.root, 'installation');
  const dist = path.join(installation, 'dist');
  copyBuiltCli(path.join(projectRoot, 'dist'), dist);
  fs.copyFileSync(path.join(projectRoot, 'package.json'), path.join(installation, 'package.json'));
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(installation, 'node_modules'), 'dir');
  const entry = path.join(dist, 'cli.js');
  const receipt = path.join(dist, '.term2-build-provenance.json');
  const original = fs.readFileSync(receipt, 'utf8');
  const build = JSON.parse(original) as { daemonBuildId: string };
  expect(build.daemonBuildId).toMatch(/^[a-f0-9]{64}$/);
  const previous = 'a'.repeat(64);
  fs.writeFileSync(receipt, JSON.stringify({ ...build, daemonBuildId: previous }));
  const launch = () => runCli({ ...w, env }, entry, ['--profile', 'bare', 'Say something']);
  const held = await connectOrStartDaemon({ env, clientKind: 'tui', cliEntrypoint: entry, allowIdleUpgrade: false });
  const before = await daemonStatus(env, cwd);
  try {
    expect(held.welcome.daemonBuildId).toBe(previous);
    // Simulate rebuilding in place. The running process must keep its startup identity.
    fs.writeFileSync(receipt, original);
    const busy = await launch();
    expect(busy.status, busy.stderr).toBe(0);
    expect(busy.stderr).toContain('different build');
    expect(await daemonStatus(env, cwd)).toMatchObject({ pid: before.pid, daemonBuildId: previous });
    expect((await sendSingleRpc(held.socket, 'still-here', 'protocol.ping', {})).ok).toBe(true);
  } finally {
    held.socket.destroy();
  }
  // Status itself must not trigger an upgrade.
  expect(await daemonStatus(env, cwd)).toMatchObject({ pid: before.pid, attachedClientCount: 1 });
  const upgraded = await launch();
  expect(upgraded.status, upgraded.stderr).toBe(0);
  expect(upgraded.stdout).toContain(ANSWER);
  const after = await daemonStatus(env, cwd);
  expect(after).toMatchObject({ daemonVersion: before.daemonVersion, daemonBuildId: build.daemonBuildId });
  expect(after.pid).not.toBe(before.pid);
  const again = await launch();
  expect(again.status, again.stderr).toBe(0);
  expect((await daemonStatus(env, cwd)).pid).toBe(after.pid);
});

it(
  'exits an auto-start daemon after its idle window and removes its socket and pointer',
  { timeout: 60_000 },
  async () => {
    const w = await prepare();
    // The default store, as an auto-started daemon uses.
    const { TERM2_CONVERSATIONS_DIR: _store, ...rest } = w.env;
    const env = { ...rest, TERM2_IN_PROCESS: '0' };
    const cwd = w.workspace;
    const socket = path.join(w.root, 'runtime', 'term2-daemon', 'daemon.sock');

    // The flag the auto-start path passes (with 600000); one second here keeps the case fast.
    const idleDaemon = spawn(process.execPath, [integrationCliPath(), 'daemon', '--idle-exit-ms', '1000'], {
      env,
      cwd,
      stdio: 'ignore',
    });
    oldDaemon = idleDaemon;
    await expect.poll(() => fs.existsSync(socket), { timeout: 20_000, interval: 50 }).toBe(true);
    // A client attaches and leaves: the daemon is idle again from that moment, not from its start.
    const before = await daemonStatus(env, cwd);
    expect(before.pid).toBe(idleDaemon.pid);

    await expect.poll(() => idleDaemon.exitCode !== null, { timeout: 15_000, interval: 100 }).toBe(true);
    expect(idleDaemon.exitCode).toBe(0);
    expect(fs.existsSync(socket)).toBe(false);
    const leftovers = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory()
          ? leftovers(full)
          : /daemon\.(sock|json)$|socket-path/.test(entry.name)
          ? [full]
          : [];
      });
    expect(leftovers(w.root)).toEqual([]);
  },
);

it(
  'resuming a session whose log has a corrupt line names the file and reason in headless and in the TUI, not "not found"',
  { timeout: 120_000 },
  async () => {
    const w = await prepare();
    const seeded = await runCli(w, integrationCliPath(), ['--profile', 'bare', 'Say something']);
    expect(seeded.status, seeded.stderr).toBe(0);
    const [logName] = fs.readdirSync(w.conversations).filter((name) => name.endsWith('.jsonl'));
    expect(logName).toBeDefined();
    const logFile = path.join(w.conversations, logName!);
    const id = logName!.replace(/\.jsonl$/, '');
    const lines = fs.readFileSync(logFile, 'utf8').split('\n');
    lines.splice(1, 0, '{bad');
    fs.writeFileSync(logFile, lines.join('\n'));
    const corrupted = fs.readFileSync(logFile, 'utf8');
    const reason = `${logFile}:2: invalid JSON`;

    const headless = await runCli(w, integrationCliPath(), ['--profile', 'bare', '--resume', id, 'Again']);
    expect(headless.status, headless.stderr).toBe(1);
    expect(headless.stderr).toContain(reason);
    expect(headless.stderr).not.toContain('not found');

    const tui = spawnTerminal(process.execPath, [integrationCliPath(), '--resume', id], {
      cwd: w.workspace,
      env: w.env,
      cols: 200,
      rows: 30,
    });
    try {
      const exit = await tui.waitForExit(60_000);
      expect(exit.exitCode).not.toBe(0);
      const shown = tui.getOutput().replace(/\r?\n\s*/g, '');
      expect(shown).toContain(reason);
      expect(shown).not.toContain('not found');
    } finally {
      tui.dispose();
    }
    expect(fs.readFileSync(logFile, 'utf8'), 'resume rewrote the log').toBe(corrupted);
    expect(provider!.requests()).toHaveLength(1);
  },
);

it('stays daemon-backed when local hook discovery fails', { timeout: 120_000 }, async () => {
  const w = await prepare();
  // A file where the user hooks directory belongs: discovery reports "not a directory" as a
  // diagnostic with no files (running as root, chmod 000 would not stop the read).
  fs.mkdirSync(path.join(w.home, '.term2'), { recursive: true });
  fs.writeFileSync(path.join(w.home, '.term2', 'hooks'), 'not a directory');
  const env = { ...w.env, TERM2_IN_PROCESS: '0' };
  const run = await runCli({ ...w, env }, integrationCliPath(), ['--profile', 'bare', 'Say something']);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).not.toContain('running in-process');
  expect(fs.readdirSync(path.join(w.root, 'runtime'))).not.toEqual([]);
});

it(
  'accepts TERM2_IN_PROCESS=true and says no daemon is running when `daemon status` finds none',
  { timeout: 60_000 },
  async () => {
    const w = await prepare();
    const viaTrue = await runCli({ ...w, env: { ...w.env, TERM2_IN_PROCESS: 'true' } }, integrationCliPath(), [
      '--profile',
      'bare',
      'Say something',
    ]);
    expect(viaTrue.status, viaTrue.stderr).toBe(0);
    expect(fs.readdirSync(path.join(w.root, 'runtime'))).toEqual([]);

    const status = await runCli({ ...w, env: { ...w.env, TERM2_IN_PROCESS: '0' } }, integrationCliPath(), [
      'daemon',
      'status',
    ]);
    expect(status.status).toBe(1);
    expect(status.stderr).toContain('no term2 daemon is running');
    expect(status.stderr).not.toContain('ECONNREFUSED');
    expect(fs.readdirSync(path.join(w.root, 'runtime'))).toEqual([]);
  },
);
