// Local daemon launches through the built CLI (`TERM2_DAEMON_MODE=1` and `term2 daemon`). Every world
// isolates HOME, XDG and the runtime directory under its own temporary root; no case uses a shared
// directory such as /tmp itself as the conversations directory's parent.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  HARNESS_IDLE_ENV,
  readHarnessApprovalReady,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import { connectOrStartDaemon, sendSingleRpc } from '../../src/app/daemon/daemon-bootstrap.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { integrationCliPath } from '../helpers/integration-cli.js';
import { spawnTerminal, type TerminalSession } from '../helpers/terminal-e2e.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  writeWorldSettings,
  type LoopbackProvider,
  type World,
} from '../helpers/loopback-chat-world.js';

let world: World | undefined;
let provider: LoopbackProvider | undefined;
let daemon: ChildProcess | undefined;
let terminal: TerminalSession | undefined;

afterEach(async () => {
  terminal?.dispose();
  terminal = undefined;
  daemon?.kill('SIGKILL');
  daemon = undefined;
  await provider?.close();
  provider = undefined;
  // Also stops any daemon advertised under the world's runtime directory.
  removeWorld(world);
  world = undefined;
});

async function prepare(
  settings: Record<string, unknown> = {},
  turns: Parameters<typeof startLoopbackProvider>[0]['turns'] = [],
) {
  world = createWorld('term2-daemon-launch');
  provider = await startLoopbackProvider({ turns, reviewer: { approve: true, reasoning: 'fixture approves' } });
  writeWorldSettings(world, provider.baseUrl, { sandbox: { enabled: false }, ...settings });
  return world;
}

const cli = (env: NodeJS.ProcessEnv, args: string[]) => runCli({ ...world!, env }, integrationCliPath(), args);

it('leaves the launch directory while retaining relative daemon options and session cwd', async () => {
  const w = await prepare({ shell: { autoApproveMode: 'always' } }, [
    { call: { tool: 'shell', args: { command: 'pwd > session-cwd.txt' } } },
    { text: 'SESSION-DONE' },
  ]);
  const launch = fs.mkdtempSync(path.join(w.root, 'launch-'));
  const settingsDir = resolveSettingsDirectory({ env: w.env, homeDir: w.home });
  const env = { ...w.env, ...HOST_ENV.daemon, TERM2_SETTINGS_DIR: settingsDir };
  const socket = path.join(w.root, 'socket', 'daemon.sock');
  const state = path.join(w.root, 'state');
  const endpoint = ['--socket', socket, '--state-dir', state];
  daemon = spawn(
    process.execPath,
    [integrationCliPath(), 'daemon', '--socket', '../socket/daemon.sock', '--state-dir', '../state'],
    {
      cwd: launch,
      env: {
        ...env,
        TERM2_CONVERSATIONS_DIR: '../conversations',
        TERM2_SETTINGS_DIR: path.relative(launch, settingsDir),
      },
      stdio: 'ignore',
    },
  );
  await expect
    .poll(async () => (await cli(env, ['daemon', 'status', ...endpoint])).status, { timeout: 15_000, interval: 100 })
    .toBe(0);
  if (process.platform === 'linux') {
    expect.soft(fs.realpathSync(`/proc/${daemon.pid}/cwd`)).toBe(fs.realpathSync(w.home));
  }
  fs.rmdirSync(launch);

  const result = await cli({ ...env, TERM2_DAEMON_SOCKET: socket }, ['--profile', 'bare', 'Use the shell']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('SESSION-DONE');
  expect(fs.readFileSync(path.join(w.workspace, 'session-cwd.txt'), 'utf8').trim()).toBe(fs.realpathSync(w.workspace));
  expect(fs.readdirSync(w.conversations).filter((name) => /^conv_.*\.jsonl$/.test(name))).toHaveLength(1);
  expect((await cli(env, ['daemon', 'stop', ...endpoint])).status).toBe(0);
}, 30_000);

it(
  'keeps a daemon for a TERM2_CONVERSATIONS_DIR store out of that directory’s parent',
  { timeout: 60_000 },
  async () => {
    const w = await prepare();
    // A parent other people use, like /tmp or a home directory, here inside the world's own root.
    const shared = path.join(w.root, 'shared');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o755);
    const env = { ...w.env, TERM2_CONVERSATIONS_DIR: path.join(shared, 'conversations') };

    daemon = spawn(process.execPath, [integrationCliPath(), 'daemon'], { env, cwd: w.workspace, stdio: 'ignore' });
    await expect
      .poll(async () => (await cli(env, ['daemon', 'status'])).status, { timeout: 20_000, interval: 100 })
      .toBe(0);

    // The daemon makes its state directory 0700 and keeps its lock there: never in the shared parent.
    expect(fs.statSync(shared).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(shared).filter((name) => name !== 'conversations')).toEqual([]);

    expect((await cli(env, ['daemon', 'stop'])).status).toBe(0);
    await expect.poll(() => daemon!.exitCode, { timeout: 10_000, interval: 50 }).not.toBeNull();
  },
);

const sockets = (root: string) =>
  fs
    .readdirSync(root, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('daemon.sock'));

it('finds the cold-start winner for management from another XDG runtime directory', { timeout: 45_000 }, async () => {
  const w = await prepare();
  const other = createWorld('term2-other-runtime');
  const first = { ...w.env, TERM2_DAEMON_MODE: '1', TERM2_IN_PROCESS: '0' };
  const second = { ...first, XDG_RUNTIME_DIR: other.env.XDG_RUNTIME_DIR };

  try {
    const endpoints = await Promise.all(
      [first, second].map(async (env) => {
        const connected = await connectOrStartDaemon({
          env,
          cliEntrypoint: integrationCliPath(),
          clientKind: 'daemon_cli',
        });
        connected.socket.destroy();
        return connected.socketPath;
      }),
    );
    expect(endpoints[0]).toBe(endpoints[1]);

    // Management clients can find the winner from either directory without a launch proof.
    const statuses = await Promise.all([first, second].map((env) => cli(env, ['daemon', 'status'])));
    for (const status of statuses) expect(status.status, status.stderr).toBe(0);
    const pids = statuses.map(({ stdout }) => (JSON.parse(stdout) as { pid: number }).pid);
    expect(pids[0]).toBeGreaterThan(1);
    expect(pids[1]).toBe(pids[0]);

    const override = await cli(second, ['daemon', 'status', '--socket', path.join(other.root, 'absent.sock')]);
    expect(override.status).toBe(1);
    expect(override.stderr).toContain('no term2 daemon is running');
  } finally {
    removeWorld(other);
  }
});

it('keeps the discovered endpoint when replacing an idle daemon on a custom socket', { timeout: 45_000 }, async () => {
  const w = await prepare();
  const other = createWorld('term2-upgrade');
  const pinnedSocket = path.join(w.root, 'pinned', 'daemon.sock');
  const first = { ...w.env, TERM2_DAEMON_MODE: '1', TERM2_IN_PROCESS: '0', TERM2_DAEMON_SOCKET: pinnedSocket };
  const second = { ...w.env, XDG_RUNTIME_DIR: other.env.XDG_RUNTIME_DIR };

  try {
    const run = await cli(first, ['--profile', 'bare', 'Say something']);
    expect(run.status, run.stderr).toBe(0);
    const before = await cli(first, ['daemon', 'status']);
    expect(before.status, before.stderr).toBe(0);

    // Same wire version, different installed version. The implicit client discovers the pinned socket.
    const replacement = await connectOrStartDaemon({
      env: second,
      cliEntrypoint: integrationCliPath(),
      clientKind: 'daemon_cli',
      clientVersion: '99.0.0',
    });
    replacement.socket.destroy();
    expect(replacement.socketPath).toBe(pinnedSocket);
    const after = await cli(first, ['daemon', 'status']);
    expect(after.status, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout).pid).not.toBe(JSON.parse(before.stdout).pid);
  } finally {
    removeWorld(other);
  }
});

it(
  'lets `term2 daemon status` and `stop` reach the daemon a headless run auto-started for the default store',
  { timeout: 60_000 },
  async () => {
    const w = await prepare({}, [{ text: 'DEFAULT-STORE-ANSWER' }]);
    // The default store: no TERM2_CONVERSATIONS_DIR, so HOME and XDG (inside the world) place it.
    const { TERM2_CONVERSATIONS_DIR: _store, ...rest } = w.env;
    const env = { ...rest, TERM2_DAEMON_MODE: '1' };

    const run = await cli(env, ['--profile', 'bare', 'Say something']);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('DEFAULT-STORE-ANSWER');

    const status = await cli(env, ['daemon', 'status']);
    expect(status.status, status.stderr).toBe(0);
    const stop = await cli(env, ['daemon', 'stop']);
    expect(stop.status, stop.stderr).toBe(0);
    await expect.poll(() => sockets(path.join(w.root, 'runtime')), { timeout: 10_000, interval: 50 }).toEqual([]);
  },
);

it.each([
  ['over the daemon', { TERM2_DAEMON_MODE: '1' }],
  ['in-process', { TERM2_IN_PROCESS: '1' }],
])(
  'runs an unsandboxed shell command the person approves after the reviewer declines, in an auto-mode TUI, %s',
  { timeout: 90_000 },
  async (_mode, hostEnv) => {
    world = createWorld('term2-daemon-launch');
    const marker = path.join(world.workspace, 'approved.txt');
    provider = await startLoopbackProvider({
      turns: [
        { call: { tool: 'shell', args: { command: `echo approved > ${marker}`, sandbox: 'unsandboxed' } } },
        { text: 'MARKER-DONE' },
      ],
      reviewer: { approve: false, reasoning: 'fixture leaves it to the person' },
    });
    // With the sandbox on, `sandbox: 'unsandboxed'` asks to leave it: in auto mode the reviewer decides,
    // and declines here, so the person at the terminal is asked.
    writeWorldSettings(world, provider.baseUrl, { sandbox: { enabled: true }, shell: { autoApproveMode: 'auto' } });
    const idle = path.join(world.root, 'input-idle');
    terminal = spawnTerminal('node', [integrationCliPath(), '--profile', 'bare'], {
      cwd: world.workspace,
      env: { ...world.env, ...hostEnv, [HARNESS_IDLE_ENV]: idle, TERM2_EXIT_CONFIRM_WINDOW_MS: '300' },
    });
    await waitForHarnessIdleGeneration(idle, { timeoutMs: 30_000 });
    terminal.write('Write the marker');
    await waitForHarnessComposerValue(idle, 'Write the marker', { timeoutMs: 30_000 });
    // submit-ok: the write opens the manual approval prompt the test answers next
    terminal.write('\r');
    await terminal.waitForOutput('Manual approval required.', 30_000);
    await expect.poll(() => readHarnessApprovalReady(idle), { timeout: 30_000, interval: 20 }).not.toBeNull();
    terminal.write('\r');

    // The person's approval runs the command. The daemon's local surface used to take the web's
    // outside-sandbox path, whose execute step demands an `unsandboxed-once` grant that this prompt's
    // approval does not carry, so the approved command was refused.
    await terminal.waitForOutput('MARKER-DONE', 30_000);
    expect(provider.reviews()).toHaveLength(1);
    expect(JSON.stringify(provider.requests().at(-1)?.messages.at(-1))).not.toContain('outside-sandbox grant');
    expect(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null).toBe('approved\n');
    // submit-ok: /quit ends the process; the test then waits for its exit
    terminal.write('/quit\r');
    expect((await terminal.waitForExit(20_000)).exitCode).toBe(0);
  },
);

// D014: a headless run sends the posture its own command line and environment set, as the TUI does, so a
// daemon run matches an in-process one. Each row runs the same shell call; whether it ran must not depend
// on the host. The call writes outside the workspace, which the sandbox does not allow; the last row shows the
// same call does run when the posture allows it.
/** Both switches pinned, so an inherited TERM2_IN_PROCESS or TERM2_DAEMON_MODE cannot pick the host. */
const HOST_ENV = {
  daemon: { TERM2_DAEMON_MODE: '1', TERM2_IN_PROCESS: '0' },
  inProcess: { TERM2_DAEMON_MODE: '0', TERM2_IN_PROCESS: '1' },
} as const;

it('refuses a conflicting daemon launch before a provider request and preserves the running daemon', async () => {
  const w = await prepare();
  const env = {
    ...w.env,
    ...HOST_ENV.daemon,
    OPENAI_API_KEY: 'fixture-first-key',
    CODEX_HOME: '.fixture-codex',
    HTTPS_PROXY: 'http://127.0.0.1:9876',
    NO_PROXY: '127.0.0.1',
    NODE_OPTIONS: '',
  };
  const args = ['--profile', 'bare', 'Say something'];
  const first = await cli(env, args);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stdout).toContain('DONE');

  const conflicting = [
    { OPENAI_API_KEY: 'fixture-other-key', CODEX_HOME: path.join(w.root, 'other-codex-home') },
    { CODEX_BASE_URL: 'http://127.0.0.1:9876/other-codex-endpoint' },
    { HTTPS_PROXY: 'http://127.0.0.1:9877' },
    { NODE_OPTIONS: '--use-env-proxy' },
    { TERM2_SETTINGS_DIR: path.join(w.root, 'other-settings') },
    { XDG_CACHE_HOME: path.join(w.root, 'other-cache') },
    { XDG_RUNTIME_DIR: path.join(w.root, 'other-runtime') },
    { TERM2_CACHE_DIR: path.join(w.root, 'other-term2-cache') },
    { HOME: path.join(w.root, 'other-home') },
  ];
  const refused = await Promise.all([
    ...conflicting.map((changes) => cli({ ...env, ...changes }, args)),
    runCli({ ...w, env }, integrationCliPath(), args, { cwd: w.root }),
  ]);
  for (const [index, result] of refused.entries()) {
    expect.soft(result.status, result.stderr).toBe(1);
    expect.soft(result.stderr).toContain('different launch environment');
    for (const key of Object.keys(conflicting[index] ?? { CODEX_HOME: '' })) {
      expect.soft(result.stderr).toContain(key);
    }
    expect(result.stderr).not.toMatch(/fixture-(first|other)-key|987[67]|other-|\.fixture-codex|--use-env-proxy/);
  }
  expect.soft(provider!.requests()).toHaveLength(1);

  const last = await cli(env, args);
  expect(last.status, last.stderr).toBe(0);
  expect(last.stdout).toContain('DONE');
  expect(provider!.requests()).toHaveLength(2);
}, 30_000);

it('uses the daemon PATH for shell tools regardless of a later client’s PATH', async () => {
  const w = await prepare({ shell: { autoApproveMode: 'always' } }, [
    { text: 'STARTED' },
    { text: 'REORDERED' },
    { call: { tool: 'shell', args: { command: 'term2-fixture-tool > chosen-tool.txt' } } },
    { text: 'TOOL-DONE' },
  ]);
  const makeBin = (name: string) => fs.mkdtempSync(path.join(w.root, `${name}-bin-`));
  const daemonBin = makeBin('daemon');
  const emptyBin = makeBin('empty');
  const clientBin = makeBin('client');
  for (const [bin, value] of [
    [daemonBin, 'daemon'],
    [clientBin, 'client'],
  ] as const) {
    fs.writeFileSync(path.join(bin, 'term2-fixture-tool'), `#!/bin/sh\necho ${value}\n`, { mode: 0o755 });
  }
  const run = async (entries: string[], expected: string) => {
    const env = { ...w.env, ...HOST_ENV.daemon, PATH: [...entries, w.env.PATH].join(path.delimiter) };
    const result = await cli(env, ['--profile', 'bare', 'Say something']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(expected);
  };
  await run([daemonBin, emptyBin, clientBin], 'STARTED');
  await run([emptyBin, daemonBin, daemonBin, clientBin], 'REORDERED');
  await run([clientBin, daemonBin, emptyBin], 'TOOL-DONE');
  expect(fs.readFileSync(path.join(w.workspace, 'chosen-tool.txt'), 'utf8')).toBe('daemon\n');
}, 30_000);

it.each([true, false])(
  'applies supervised limits per launch (supervised client starts daemon: %s)',
  async (first) => {
    const w = await prepare({ agent: { maxOutputTokens: 32_000 } });
    for (const [index, supervised] of [first, !first].entries()) {
      const env = { ...w.env, ...HOST_ENV.daemon, TERM2_SUPERVISED: supervised ? '1' : '0' };
      const result = await cli(env, ['--profile', 'bare', ...(index ? ['--resume', 'last'] : []), 'Say something']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('DONE');
    }
    const limits = provider!.requests().map((request) => {
      const { max_tokens, max_completion_tokens } = request as { max_tokens?: number; max_completion_tokens?: number };
      return max_tokens ?? max_completion_tokens;
    });
    expect(limits).toEqual(first ? [8192, 32000] : [32000, 8192]);
  },
  30_000,
);

it('reloads an equally sized settings rewrite and retires a removed provider without restart', async () => {
  const w = await prepare();
  const env = { ...w.env, ...HOST_ENV.daemon };
  const settingsFile = path.join(resolveSettingsDirectory({ homeDir: w.home, env }), 'settings.json');
  const initial = fs.readFileSync(settingsFile, 'utf8');
  const config = JSON.parse(initial) as { providers: { name: string }[] };
  config.providers.push({ ...config.providers[0]!, name: 'temporary' });
  const settings = JSON.stringify(config);
  const mtime = new Date(2025, 0, 1);
  const rewrite = (data: string, timestamp: Date) => {
    fs.writeFileSync(settingsFile, data);
    fs.utimesSync(settingsFile, timestamp, timestamp);
  };
  const run = async () => {
    const result = await cli(env, ['--profile', 'bare', 'Say something']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('DONE');
  };
  const listTemporaryModels = async () => {
    const { socket } = await connectOrStartDaemon({ clientKind: 'daemon_cli', env, allowAutoStart: false });
    try {
      const response = await sendSingleRpc(socket, 'temporary-models', 'models.list', { provider: 'temporary' });
      if (!response.ok) throw new Error(response.error.message);
      return (response.result as { models: { id: string }[] }).models.map(({ id }) => id);
    } finally {
      socket.destroy();
    }
  };

  rewrite(settings, mtime);
  await run();
  expect(await listTemporaryModels()).toEqual(['mock-alpha']);

  const updated = settings.replace('mock-alpha', 'mock-bravo');
  expect(updated).toHaveLength(settings.length);
  rewrite(updated, mtime);
  await run();
  expect.soft(provider!.requests().map(({ model }) => model)).toEqual(['mock-alpha', 'mock-bravo']);

  // Change the timestamp in this step so the registry regression is independent of the stamp bug.
  rewrite(initial, new Date(mtime.getTime() + 10_000));
  // An already connected TUI can reopen its model picker without a new session launch.
  expect(await listTemporaryModels()).toEqual([]);
}, 30_000);

const POSTURE_ROWS = [
  {
    name: 'an explicit --approval-mode off over a saved always refuses the call',
    saved: { shell: { autoApproveMode: 'always' } },
    args: ['--approval-mode', 'off'],
    env: {},
    ran: false,
  },
  {
    name: 'SANDBOX_ENABLED=true over a saved false keeps the call inside the sandbox',
    saved: { shell: { autoApproveMode: 'auto' } },
    args: [],
    env: { SANDBOX_ENABLED: 'true' },
    ran: false,
  },
  {
    name: '--auto-approve over a saved off raises it to auto and runs the call after review',
    saved: { shell: { autoApproveMode: 'off' } },
    args: ['--auto-approve'],
    env: {},
    ran: true,
  },
] as const;

for (const [mode, hostEnv] of [
  ['over the daemon', HOST_ENV.daemon],
  ['in-process', HOST_ENV.inProcess],
] as const) {
  for (const row of POSTURE_ROWS) {
    it(`headless posture parity: ${row.name}, ${mode}`, { timeout: 60_000 }, async () => {
      world = createWorld('term2-daemon-launch');
      const marker = path.join(world.outside, 'escaped.txt');
      provider = await startLoopbackProvider({
        turns: [{ call: { tool: 'shell', args: { command: `echo escaped > ${marker}` } } }, { text: 'POSTURE-DONE' }],
        reviewer: { approve: true, reasoning: 'fixture approves' },
      });
      writeWorldSettings(world, provider.baseUrl, { sandbox: { enabled: false }, ...row.saved });
      const run = await cli({ ...world.env, ...hostEnv, ...row.env }, ['--profile', 'bare', ...row.args, 'Write it']);
      expect(run.stdout + run.stderr).toContain('POSTURE-DONE');
      expect(fs.existsSync(marker), run.stdout + run.stderr).toBe(row.ran);
    });
  }
}

it.each([
  ['over the daemon', HOST_ENV.daemon],
  ['in-process', HOST_ENV.inProcess],
])(
  'reaches Codex through the CODEX_HOME and CODEX_BASE_URL of the run that starts the host, %s',
  { timeout: 60_000 },
  async (_mode, hostEnv) => {
    world = createWorld('term2-daemon-launch');
    // A login only this run's CODEX_HOME holds; the world's HOME has no ~/.codex.
    const codexHome = path.join(world.root, 'codex');
    fs.mkdirSync(codexHome);
    const jwt = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${jwt({ alg: 'none' })}.${jwt({ exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`;
    fs.writeFileSync(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: token, refresh_token: 'fixture', account_id: 'fixture' } }),
    );
    const seen: { url: string; authorization: string | undefined }[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
      req.resume();
      req.on('end', () => {
        const frames = [
          { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
          { type: 'response.output_text.delta', delta: 'CODEX-REPLY' },
          {
            type: 'response.completed',
            response: {
              id: 'resp_1',
              status: 'completed',
              output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CODEX-REPLY' }] }],
            },
          },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    provider = {
      baseUrl: '',
      requests: () => [],
      reviews: () => [],
      close: () => new Promise((r) => server.close(() => r())),
    };
    const port = (server.address() as { port: number }).port;
    const settingsDir = resolveSettingsDirectory({ homeDir: world.home, env: world.env });
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        agent: { modelSelection: { provider: 'codex', model: 'gpt-5.6-luna' }, transport: 'http', retryAttempts: 0 },
        sandbox: { enabled: false },
      }),
    );
    const env = { ...world.env, ...hostEnv, CODEX_HOME: codexHome, CODEX_BASE_URL: `http://127.0.0.1:${port}` };
    const run = await cli(env, ['--profile', 'bare', 'Say something']);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('CODEX-REPLY');
    expect(seen.map((request) => request.authorization)).toEqual([`Bearer ${token}`]);
  },
);

it.each([
  ['over the daemon', HOST_ENV.daemon],
  ['in-process', HOST_ENV.inProcess],
])(
  'leaves settings.json as written and keeps its OpenRouter endpoint for the run, %s',
  { timeout: 60_000 },
  async (_mode, hostEnv) => {
    world = createWorld('term2-daemon-launch');
    provider = await startLoopbackProvider({ turns: [{ text: 'OPENROUTER-REPLY' }] });
    const settingsFile = path.join(resolveSettingsDirectory({ homeDir: world.home, env: world.env }), 'settings.json');
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    // Hand-written and incomplete (no version, most defaults missing): a host that rewrote it at startup
    // would fill it in and strip the endpoint, which a save never keeps (`stripSensitiveSettings`).
    const written = JSON.stringify({
      agent: {
        retryAttempts: 0,
        modelSelection: { provider: 'openrouter', model: 'mock-alpha' },
        openrouter: { apiKey: 'fixture', baseUrl: provider.baseUrl },
      },
      sandbox: { enabled: false },
    });
    fs.writeFileSync(settingsFile, written);
    const run = await cli({ ...world.env, ...hostEnv }, ['--profile', 'bare', 'Say something']);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('OPENROUTER-REPLY');
    expect(provider.requests()).toHaveLength(1);
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(written);
  },
);

it('starts one daemon for a cold start that waits out the daemon’s startup', { timeout: 60_000 }, async () => {
  const w = await prepare({}, [{ text: 'ONE-DAEMON' }]);
  // Every node process the run starts loads this; a daemon records its pid. The daemon takes longer to
  // start (400–700 ms) than the client's first four connect retries (375 ms).
  const starts = path.join(w.root, 'daemon-starts.log');
  const preload = path.join(w.root, 'record-daemon.cjs');
  fs.writeFileSync(
    preload,
    `if (process.argv[2] === 'daemon') require('node:fs').appendFileSync(${JSON.stringify(
      starts,
    )}, process.pid + '\\n');\n`,
  );
  const env = { ...w.env, ...HOST_ENV.daemon, NODE_OPTIONS: `--require ${preload}` };
  const run = await cli(env, ['--profile', 'bare', 'Say something']);
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain('ONE-DAEMON');
  const recorded = fs.readFileSync(starts, 'utf8').trim().split('\n');
  expect(recorded).toHaveLength(1);
});

// D014: TERM2_SHOW_REVIEW reached the daemon through the `TERM2_*` rule, so the client that started the
// daemon made show-review every later client's default. With a saved `off`, show-review is observable: the
// reviewer is consulted for a call the person would be asked about.
it(
  'does not let the client that starts the daemon make TERM2_SHOW_REVIEW the default for later clients',
  { timeout: 90_000 },
  async () => {
    // A write outside the workspace needs approval; the loopback provider replays these turns in order.
    world = createWorld('term2-daemon-launch');
    const call = {
      call: { tool: 'shell', args: { command: `echo x > ${path.join(world.outside, 'x.txt')}` } },
    } as const;
    provider = await startLoopbackProvider({
      turns: [call, { text: 'FIRST-DONE' }, call, { text: 'SECOND-DONE' }],
      reviewer: { approve: true, reasoning: 'fixture approves' },
    });
    writeWorldSettings(world, provider.baseUrl, { sandbox: { enabled: false }, shell: { autoApproveMode: 'off' } });
    const env = { ...world.env, ...HOST_ENV.daemon };

    const first = await cli({ ...env, TERM2_SHOW_REVIEW: '1' }, ['--profile', 'bare', 'First']);
    expect(first.stdout + first.stderr).toContain('FIRST-DONE');
    // The control: the client that asked for show-review got it.
    expect(provider!.reviews()).toHaveLength(1);

    const second = await cli(env, ['--profile', 'bare', 'Second']);
    expect(second.stdout + second.stderr).toContain('SECOND-DONE');
    expect(provider!.reviews()).toHaveLength(1);
  },
);

// D014: a headless run's outcome must not depend on the host. Each row runs the same shell call (a write
// outside the workspace) in-process and over the daemon, and the two outcomes must match: whether the call
// ran, how often the reviewer was consulted, and whether the run finished. Covers every approval mode over a
// different saved mode, the sandbox override both ways, and `--auto-approve` over a saved `off`.
const PARITY_MATRIX = [
  { name: '--approval-mode off over saved always', mode: 'always', sandbox: false, args: ['--approval-mode', 'off'] },
  { name: '--approval-mode auto over saved off', mode: 'off', sandbox: false, args: ['--approval-mode', 'auto'] },
  {
    name: '--approval-mode unattended over saved always',
    mode: 'always',
    sandbox: true,
    args: ['--approval-mode', 'unattended'],
  },
  { name: '--approval-mode always over saved off', mode: 'off', sandbox: true, args: ['--approval-mode', 'always'] },
  {
    name: 'SHELL_AUTO_APPROVE_MODE=off over saved always',
    mode: 'always',
    sandbox: false,
    env: { SHELL_AUTO_APPROVE_MODE: 'off' },
  },
  {
    name: 'SANDBOX_ENABLED=true over a saved false, mode auto',
    mode: 'auto',
    sandbox: false,
    env: { SANDBOX_ENABLED: 'true' },
  },
  {
    name: 'SANDBOX_ENABLED=false over a saved true, mode always',
    mode: 'always',
    sandbox: true,
    env: { SANDBOX_ENABLED: 'false' },
  },
  { name: '--auto-approve over saved off', mode: 'off', sandbox: false, args: ['--auto-approve'] },
] as const;

it.concurrent.each(PARITY_MATRIX)('headless posture matches in-process: $name', { timeout: 60_000 }, async (row) => {
  const outcome = async (hostEnv: Record<string, string>) => {
    const w = createWorld('term2-daemon-launch');
    const marker = path.join(w.outside, 'escaped.txt');
    const loopback = await startLoopbackProvider({
      turns: [{ call: { tool: 'shell', args: { command: `echo escaped > ${marker}` } } }, { text: 'PARITY-DONE' }],
      reviewer: { approve: true, reasoning: 'fixture approves' },
    });
    try {
      writeWorldSettings(w, loopback.baseUrl, {
        sandbox: { enabled: row.sandbox },
        shell: { autoApproveMode: row.mode },
      });
      const env = { ...w.env, ...hostEnv, ...('env' in row ? row.env : {}) };
      const args = ['--profile', 'bare', ...('args' in row ? row.args : []), 'Write it'];
      const run = await runCli({ ...w, env }, integrationCliPath(), args);
      return {
        ran: fs.existsSync(marker),
        reviews: loopback.reviews().length,
        finished: (run.stdout + run.stderr).includes('PARITY-DONE'),
      };
    } finally {
      await loopback.close();
      removeWorld(w);
    }
  };
  const [inProcess, overDaemon] = await Promise.all([outcome(HOST_ENV.inProcess), outcome(HOST_ENV.daemon)]);
  expect(overDaemon).toEqual(inProcess);
});
