import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { connectRemoteDirectHost } from '../../src/app/daemon/connect-daemon-host.js';
import { LOCAL_PRINCIPAL } from '../../src/app/application-workspaces.js';
import { controlDirectory } from '../../src/clients/control-socket/control-socket.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { reduceWireEvent } from '../../src/protocol/fold/index.js';
import { displaySessionId } from '../../src/protocol/session-id.js';
import type { WireEvent } from '../../src/protocol/wire.js';
import {
  HARNESS_IDLE_ENV,
  readHarnessIdleGeneration,
  sendLine,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import {
  createTestChildEnv,
  otherResult,
  spawnTerminal,
  testCliPath,
  type TerminalSession,
} from '../helpers/terminal-e2e.js';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const TIMEOUT_MS = 120_000;

type ScriptedProvider = {
  readonly baseUrl: string;
  readonly requests: () => Array<{ model?: string; messages: Array<{ role: string; content?: unknown }> }>;
  /** Answers the request held by `holdRequest`. */
  readonly release: () => void;
  readonly close: () => Promise<void>;
};

/** A text reply, or one function call (the provider sees its result in the next request). */
type ScriptedReply =
  | string
  | { readonly failure: string }
  | { readonly toolCall: { readonly id: string; readonly name: string; readonly args: object } };

async function startProvider(replies: readonly ScriptedReply[], holdRequest?: number): Promise<ScriptedProvider> {
  const requests: Array<{ model?: string; messages: Array<{ role: string; content?: unknown }> }> = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = (res: http.ServerResponse, index: number): void => {
    const reply = replies[index - 1] ?? `daemon-reply-${index}`;
    if (typeof reply !== 'string' && 'failure' in reply) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: reply.failure } }));
      return;
    }
    const id = `chatcmpl-${index}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (typeof reply === 'string') {
      res.write(`data: ${JSON.stringify({ id, choices: [{ delta: { role: 'assistant', content: reply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    } else {
      const call = {
        index: 0,
        id: reply.toolCall.id,
        type: 'function',
        function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) },
      };
      res.write(`data: ${JSON.stringify({ id, choices: [{ delta: { tool_calls: [call] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }, { id: 'mock-beta' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { model?: string; messages: Array<{ role: string; content?: unknown }> };
      requests.push(parsed);
      const index = requests.length;
      if (index === holdRequest) void held.then(() => answer(res, index));
      else answer(res, index);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => [...requests],
    release: () => release(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

type DaemonTuiFixture = {
  readonly root: string;
  readonly daemonCwd: string;
  readonly workspace: string;
  readonly stateDir: string;
  readonly runtimeDir: string;
  readonly socketPath: string;
  readonly conversationsDir: string;
  readonly settingsDir: string;
  readonly idlePath: string;
  readonly env: NodeJS.ProcessEnv;
};

function createFixture(baseUrl: string, prefix: string): DaemonTuiFixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
  const home = path.join(root, 'home');
  const daemonCwd = path.join(root, 'daemon-cwd');
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const runtimeDir = path.join(root, 'run');
  const conversationsDir = path.join(stateDir, 'conversations');
  const scratch = path.join(root, 'scratch', 'term2-nodejs');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(daemonCwd, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(conversationsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(scratch, { recursive: true });

  const socketPath = path.join(runtimeDir, 'daemon.sock');
  const idlePath = path.join(home, 'input-idle');
  const baseEnv: NodeJS.ProcessEnv = {
    HOME: home,
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: runtimeDir,
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: conversationsDir,
    TERM2_DAEMON_MODE: '1',
    TERM2_DAEMON_DIR: runtimeDir,
    TERM2_DAEMON_SOCKET: socketPath,
    TERM2_EXIT_CONFIRM_WINDOW_MS: '300',
    DISABLE_LOGGING: '1',
    [HARNESS_IDLE_ENV]: idlePath,
    CI: 'false',
    NODE_ENV: 'test',
  };
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env: createTestChildEnv(baseEnv) });
  fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      ui: { skin: 'classic' },
      agent: {
        retryAttempts: 0,
        modelSelection: { provider: 'mockprov', model: 'mock-alpha' },
      },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'secret-daemon-key' }],
      sandbox: { enabled: false },
      shell: { autoApproveMode: 'off' },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...baseEnv, TERM2_SETTINGS_DIR: settingsDir };
  return { root, daemonCwd, workspace, stateDir, runtimeDir, socketPath, conversationsDir, settingsDir, idlePath, env };
}

async function submitLine(session: TerminalSession, idlePath: string, text: string): Promise<void> {
  session.write(text);
  await waitForHarnessComposerValue(idlePath, text, { timeoutMs: 30_000 });
  // submit-ok: callers include /restart and /quit (process replaced or ended) and approval or menu prompts
  session.write('\r');
}

/**
 * Gate the first submit of `text` at the real Unix boundary, to forward it late or refuse it as the daemon would.
 * All other frames still flow.
 */
async function holdSubmit(socketPath: string, upstreamPath: string, text: string) {
  const incoming = new Set<net.Socket>();
  type Held = { readonly forward: () => void; readonly refuse: (message: string) => void };
  let gated = false;
  let expose = (_held: Held) => {};
  const held = new Promise<Held>((resolve) => {
    expose = resolve;
  });
  const server = net.createServer((client) => {
    incoming.add(client);
    const upstream = net.createConnection(upstreamPath);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => {
      incoming.delete(client);
      upstream.destroy();
    });
    upstream.pipe(client);
    const lines = createInterface({ input: client, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const frame = JSON.parse(line) as { id?: unknown; params?: { command?: { type: string; text?: string } } };
      const forward = () => upstream.write(`${line}\n`);
      const command = frame.params?.command;
      if (gated || command?.type !== 'submit' || !command.text?.includes(text)) {
        forward();
        return;
      }
      gated = true;
      expose({
        forward,
        refuse: (message) =>
          client.write(
            `${JSON.stringify({
              kind: 'response',
              id: frame.id,
              ok: false,
              error: { code: 'unavailable', message },
            })}\n`,
          ),
      });
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  return {
    held,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of incoming) client.destroy();
        server.close(() => resolve());
      }),
  };
}

/** The built standalone control client: it reaches the session only through the advertised socket. */
async function runControl(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, input = ''): Promise<string> {
  const child = spawn(process.execPath, [builtCli, 'control', ...args], { cwd, env: createTestChildEnv(env) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  expect(code, stderr).toBe(0);
  return stdout;
}

type ControlListing = {
  name: string;
  pid: number;
  socketPath: string;
  sessionId: string;
  discordInput?: boolean;
  cwd: string;
};

async function listControl(env: NodeJS.ProcessEnv, cwd: string): Promise<ControlListing[]> {
  const out = await runControl(['list', '--status'], env, cwd);
  return out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ControlListing);
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('Built CLI TUI over daemon (Step 14d)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        await fn?.();
      } catch {
        // Best-effort cleanup.
      }
    }
  });

  it(
    'puts the text and pasted image back in the composer when a send is refused',
    async () => {
      const provider = await startProvider(['after the refusal']);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 't2-refuse');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const bin = path.join(fixture.root, 'bin');
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=',
        'base64',
      );
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'pixel.png'), png);
      fs.writeFileSync(path.join(bin, 'xclip'), `#!/bin/sh\ncat '${path.join(bin, 'pixel.png')}'\n`, { mode: 0o755 });
      const env = createTestChildEnv(fixture.env);
      const peer = await connectRemoteDirectHost({
        clientKind: 'control',
        cliEntrypoint: builtCli,
        conversationsDir: fixture.conversationsDir,
        stateDir: fixture.stateDir,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env,
      });
      cleanups.push(async () => {
        await execFileAsync(process.execPath, [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath], {
          cwd: fixture.daemonCwd,
          env,
          timeout: 10_000,
        }).catch(() => undefined);
      });
      cleanups.push(() => peer.host.dispose());
      const proxyPath = path.join(fixture.runtimeDir, 'p.sock');
      const proxy = await holdSubmit(proxyPath, fixture.socketPath, 'REFUSED-DRAFT');
      cleanups.push(() => proxy.close());
      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: { ...fixture.env, PATH: `${bin}:${process.env.PATH}`, TERM2_DAEMON_SOCKET: proxyPath },
      });
      cleanups.push(() => tui.dispose());
      const idle = await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 30_000 });
      tui.write('REFUSED-DRAFT ');
      await waitForHarnessComposerValue(fixture.idlePath, 'REFUSED-DRAFT ', { timeoutMs: 30_000 });
      tui.write('\x16');
      await tui.waitForOutput('[Pasted Image #1]', 30_000);
      // submit-ok: the send is refused by the proxy; readiness is awaited below
      tui.write('\r');
      const { refuse } = await proxy.held;
      refuse('refused by the test');
      await tui.waitForOutput('Draft kept', 30_000);
      await waitForHarnessIdleGeneration(fixture.idlePath, { after: idle, timeoutMs: 30_000 });
      expect(provider.requests()).toHaveLength(0);
      // submit-ok: the reply below proves the restored draft was sent
      tui.write('\r');
      await tui.waitForOutput('after the refusal', 30_000);
      const sent = JSON.stringify(provider.requests()[0]!.messages);
      expect(sent.match(/REFUSED-DRAFT/g)).toHaveLength(1);
      expect(sent.split(`data:image/png;base64,${png.toString('base64')}`)).toHaveLength(2);
    },
    TIMEOUT_MS,
  );

  it.each(['complete', 'cancel'] as const)(
    'resolves a delayed steer after the target ends by %s across daemon attachments',
    async (ending) => {
      const provider = await startProvider(['original reply', 'late reply'], 1);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 't2-steer');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const env = createTestChildEnv(fixture.env);
      const peer = await connectRemoteDirectHost({
        clientKind: 'control',
        cliEntrypoint: builtCli,
        conversationsDir: fixture.conversationsDir,
        stateDir: fixture.stateDir,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env,
      });
      cleanups.push(async () => {
        await execFileAsync(process.execPath, [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath], {
          cwd: fixture.daemonCwd,
          env,
          timeout: 10_000,
        }).catch(() => undefined);
      });
      cleanups.push(() => peer.host.dispose());
      const proxyPath = path.join(fixture.runtimeDir, 'p.sock');
      const proxy = await holdSubmit(proxyPath, fixture.socketPath, 'late steer');
      cleanups.push(() => proxy.close());
      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: { ...fixture.env, TERM2_DAEMON_SOCKET: proxyPath },
      });
      cleanups.push(() => tui.dispose());
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 15_000 });
      const listed = await peer.host.listSessionsByCwd(fixture.workspace);
      expect(listed.sessions).toHaveLength(1);
      const sessionId = listed.sessions[0]!.id;
      const conn = await peer.host.connect(LOCAL_PRINCIPAL, sessionId);
      let live = conn.snapshot;
      const read = (async () => {
        for await (const event of conn.events) live = reduceWireEvent(live, event);
      })();
      cleanups.push(async () => {
        conn.close();
        await read;
      });
      await submitLine(tui, fixture.idlePath, 'original turn');
      await expect.poll(() => provider.requests().length).toBe(1);
      await expect.poll(() => live.activeTurnId).toEqual(expect.any(String));
      const turnId = live.activeTurnId!;
      await tui.waitForOutput('steer', 10_000);
      const send = sendLine(tui, fixture.idlePath, 'late steer');
      const { forward: release } = await Promise.race([
        proxy.held,
        send.then(() => {
          throw new Error('The TUI finished submitting before its submit was held');
        }),
      ]);
      if (ending === 'complete') provider.release();
      else {
        const cancelled = await conn.send({ type: 'cancel', target: { kind: 'foreground' }, expectedTurnId: turnId });
        expect(cancelled).toMatchObject({ ok: true, kind: 'abort', result: { kind: 'aborted', turnId } });
      }
      await expect
        .poll(() => live.turnResults?.find((turn) => turn.turnId === turnId))
        .toMatchObject({ outcome: ending === 'complete' ? 'completed' : 'cancelled' });
      release();
      await send;
      const expectedTurns = ending === 'complete' ? 2 : 1;
      expect(provider.requests()).toHaveLength(expectedTurns);
      await expect
        .poll(() => ({ queue: live.queueState, turnCount: live.turnResults?.length }))
        .toEqual({ queue: 'idle', turnCount: expectedTurns });
      expect(live.submissions).toHaveLength(expectedTurns);
      if (ending === 'cancel') await waitForHarnessComposerValue(fixture.idlePath, 'late steer', { timeoutMs: 2_000 });
      const reattached = await peer.host.connect(LOCAL_PRINCIPAL, sessionId);
      cleanups.push(() => reattached.close());
      const outcomes = (snapshot: typeof live) =>
        snapshot.turnResults?.map(({ turnId, outcome }) => ({ turnId, outcome }));
      expect(reattached.snapshot.queueState).toBe(live.queueState);
      expect(reattached.snapshot.submissions).toEqual(live.submissions);
      expect(outcomes(reattached.snapshot)).toEqual(outcomes(live));

      // A strict steer must not become a follow-up even when its target completed.
      await expect(
        reattached.send({
          type: 'submit',
          requestId: 'strict',
          text: 'do not follow up',
          delivery: 'steer',
          expectedSteerTurnId: turnId,
        }),
      ).resolves.toMatchObject({ kind: 'admitted', admission: { kind: 'rejected', reason: 'steer_target_stopped' } });
      if (ending === 'complete') {
        const followUp = live.submissions?.at(-1);
        expect(followUp).toMatchObject({ delivery: 'follow_up', stage: 'finished', outcome: 'completed' });
        const retry = {
          type: 'submit',
          requestId: followUp!.clientRequestId,
          text: 'late steer',
          delivery: 'steer',
          steerOrFollowUpTurnId: turnId,
          origin: { kind: 'tui' },
        } as const;
        await expect(reattached.send(retry)).resolves.toMatchObject({
          kind: 'admitted',
          admission: { kind: 'duplicate', original: followUp!.admission },
        });
        await expect(reattached.send({ ...retry, steerOrFollowUpTurnId: 'unknown-turn' })).resolves.toMatchObject({
          kind: 'admitted',
          admission: { kind: 'rejected', reason: 'request_conflict' },
        });
      }
      expect(provider.requests()).toHaveLength(expectedTurns);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves a running turn behind with /detach, lists it as running, and comes back to its answer',
    async () => {
      const provider = await startProvider(['finished while you were away'], 1);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 'term2-detach');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const launch = (args: readonly string[]) => {
        const session = spawnTerminal(process.execPath, [builtCli, ...args], {
          cwd: fixture.workspace,
          env: fixture.env,
          cols: 100,
          rows: 30,
        });
        cleanups.push(() => session.dispose());
        return session;
      };
      const listing = async () =>
        (
          await execFileAsync(process.execPath, [builtCli, '--resume', 'ls'], {
            cwd: fixture.workspace,
            env: fixture.env,
          })
        ).stdout;

      const first = launch([]);
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await submitLine(first, fixture.idlePath, 'start the long job');
      await expect.poll(() => provider.requests().length, { timeout: 30_000 }).toBe(1);
      await submitLine(first, fixture.idlePath, '/detach');
      expect((await first.waitForExit(30_000)).exitCode).toBe(0);
      expect(first.getVisibleOutput()).toContain('Still running in the background: a turn.');
      const id = /term2 --resume (\S+)/.exec(first.getVisibleOutput())?.[1];
      expect(id).toBeTruthy();
      expect(await listing()).toMatch(new RegExp(`${id}.*● running`));

      // A new terminal's resume menu marks it too.
      const other = launch([]);
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      other.write('/resume ');
      await other.waitForOutput('● running · Start the long job', 30_000);
      other.dispose();

      // The model answers with no terminal attached.
      provider.release();
      await expect.poll(listing, { timeout: 30_000 }).not.toContain('● running');
      const second = launch(['--resume', id!]);
      await second.waitForOutput('finished while you were away', 30_000);
      expect(provider.requests()).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'names the approval mode that gets back into a detached session running wider than the saved one',
    async () => {
      const provider = await startProvider(['wide-session-done'], 1);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 'term2-detach-wide');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const launch = (args: readonly string[]) => {
        const session = spawnTerminal(process.execPath, [builtCli, ...args], {
          cwd: fixture.workspace,
          env: fixture.env,
          cols: 100,
          rows: 30,
        });
        cleanups.push(() => session.dispose());
        return session;
      };

      const first = launch(['--approval-mode', 'always']);
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await submitLine(first, fixture.idlePath, 'start the wide job');
      await expect.poll(() => provider.requests().length, { timeout: 30_000 }).toBe(1);
      await submitLine(first, fixture.idlePath, '/detach');
      expect((await first.waitForExit(30_000)).exitCode).toBe(0);
      const id = /term2 --resume (\S+) --approval-mode always/.exec(first.getVisibleOutput())?.[1];
      expect(id).toBeTruthy();

      // The saved mode asks first, so a plain resume must not join; the refusal says what would.
      const plain = launch(['--resume', id!]);
      await plain.waitForOutput('resume with --approval-mode always', 30_000);

      const back = launch(['--resume', id!, '--approval-mode', 'always']);
      provider.release();
      await back.waitForOutput('wide-session-done', 30_000);
    },
    TIMEOUT_MS,
  );

  it(
    'keeps delayed terminal probe replies out of the composer',
    async () => {
      const fixture = createFixture('http://127.0.0.1:1/v1', 'term2-late-terminal-reply');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: { ...fixture.env, TERM2_DAEMON_MODE: '0' },
        answerDeviceAttributes: false,
      });
      cleanups.push(() => tui.dispose());
      await tui.waitFor(() => tui.getOutput().includes('\x1b[c'), 'DA1 query');
      // No DA1 response until the composer is live: startup must not depend on it.
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 10_000 });
      tui.write('\x1b[?62;22cbefore');
      await waitForHarnessComposerValue(fixture.idlePath, 'before', { timeoutMs: 2_000 });
      tui.write('\x1b[?62;');
      // sleep-ok: split the reply across Ink's incomplete escape flush; 80 ms crosses its 20 ms timer.
      // Waiting for a render here would wait for the bug: a correct client never exposes the first fragment.
      await new Promise((resolve) => setTimeout(resolve, 80));
      tui.write('22cafter');
      await waitForHarnessComposerValue(fixture.idlePath, 'beforeafter', { timeoutMs: 2_000 });
      // hc advertises capabilities rather than sending the short reply. Split its ST after Escape.
      tui.write('\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b');
      // sleep-ok: cross Ink's incomplete escape flush again; the held bytes must not reach it.
      await new Promise((resolve) => setTimeout(resolve, 80));
      tui.write('\\typed\\');
      await waitForHarnessComposerValue(fixture.idlePath, 'beforeaftertyped\\', { timeoutMs: 2_000 });
    },
    TIMEOUT_MS,
  );

  it.each(['daemon', 'in-process'])(
    'reports failed turns until another turn starts (%s)',
    async (mode) => {
      const provider = await startProvider([{ failure: 'status-test failure' }, 'status-recovered'], 2);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 'term2-failed-turn-status');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      if (mode === 'daemon') {
        cleanups.push(async () => {
          await execFileAsync(
            process.execPath,
            [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
            { cwd: fixture.daemonCwd, env: createTestChildEnv(fixture.env), timeout: 10_000 },
          ).catch(() => undefined);
        });
      }
      const tui = spawnTerminal(process.execPath, [builtCli, ...(mode === 'in-process' ? ['--in-process'] : [])], {
        cwd: fixture.workspace,
        env: fixture.env,
        programStatus: true,
      });
      cleanups.push(() => tui.dispose());
      const latestStatus = () => [...tui.getOutput().matchAll(/\x1b\]7501;state=([a-z]+)[^\x1b]*\x1b\\/g)].at(-1)?.[1];
      const idle = await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 30_000 });
      await submitLine(tui, fixture.idlePath, 'fail the first turn');
      await tui.waitFor(() => latestStatus() === 'error', 'failed-turn OSC error');
      await waitForHarnessIdleGeneration(fixture.idlePath, { after: idle, timeoutMs: 30_000 });
      expect(latestStatus()).toBe('error');
      await submitLine(tui, fixture.idlePath, 'start another turn');
      await tui.waitFor(() => latestStatus() === 'working', 'new-turn OSC working');
      provider.release();
      await tui.waitForOutput('status-recovered', 30_000);
      await tui.waitFor(() => latestStatus() === 'idle', 'completed-turn OSC idle');
    },
    TIMEOUT_MS,
  );

  it(
    'runs public hooks and reports OSC status from daemon sessions without polluting headless JSON',
    async () => {
      const provider = await startProvider(['interactive-status-reply', 'headless-status-reply'], 1);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 'term2-daemon-program-status');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const hooksDir = path.join(fixture.env.HOME!, '.term2', 'hooks');
      const hookLog = path.join(fixture.root, 'hooks.ndjson');
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(
        path.join(hooksDir, 'observe.mjs'),
        `
        import { appendFileSync } from 'node:fs';
        export default ({ on }) => {
          for (const type of ['session.start', 'turn.start', 'turn.end', 'session.end']) {
            on(type, ({ sessionId }) => appendFileSync(${JSON.stringify(hookLog)},
              JSON.stringify({ type, sessionId, pid: process.pid }) + '\\n'));
          }
        };
      `,
      );
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: createTestChildEnv(fixture.env), timeout: 10_000 },
        ).catch(() => undefined);
      });
      const options = { cwd: fixture.workspace, env: fixture.env, programStatus: true };
      const tui = spawnTerminal(process.execPath, [builtCli], options);
      cleanups.push(() => tui.dispose());
      const reported = (state: string) => `\x1b]7501;state=${state}:app=term2\x1b\\`;
      await tui.waitFor(() => tui.getOutput().includes(reported('idle')), 'idle OSC status');
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 30_000 });
      await submitLine(tui, fixture.idlePath, 'interactive status');
      await tui.waitFor(() => tui.getOutput().includes(reported('working')), 'working OSC status');
      provider.release();
      await tui.waitForOutput('interactive-status-reply', 30_000);
      await submitLine(tui, fixture.idlePath, '/quit');
      expect((await tui.waitForExit(20_000)).exitCode).toBe(0);
      expect(tui.getOutput()).toContain('\x1b]7501;state=clear\x1b\\');
      // absence-ok: waitForExit and the final OSC clear; the startup fallback notice would already be in the capture.
      expect(tui.getOutput()).not.toContain('running in-process');

      const jsonOutput = path.join(fixture.root, 'headless.ndjson');
      const headless = spawnTerminal(
        'sh',
        [
          '-c',
          'output=$1; shift; exec "$@" > "$output"',
          'sh',
          jsonOutput,
          process.execPath,
          builtCli,
          '--provider',
          'mockprov',
          '--model',
          'mock-alpha',
          'headless status',
          '--json',
        ],
        options,
      );
      cleanups.push(() => headless.dispose());
      expect((await headless.waitForExit(30_000)).exitCode).toBe(0);
      expect(headless.getOutput()).toContain(reported('working'));
      expect(headless.getOutput()).toContain(reported('done'));
      const json = fs.readFileSync(jsonOutput, 'utf8');
      expect(json).toContain('headless-status-reply');
      expect(json).not.toContain('\x1b');
      for (const line of json.trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
      const hooks = fs
        .readFileSync(hookLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const lifecycle = ['session.start', 'turn.start', 'turn.end', 'session.end'];
      expect(hooks.map((event) => event.type)).toEqual([...lifecycle, ...lifecycle]);
      for (const run of [hooks.slice(0, 4), hooks.slice(4)]) {
        expect(new Set(run.map((event) => event.sessionId)).size).toBe(1);
        expect(new Set(run.map((event) => event.pid)).size).toBe(1);
      }
      expect(hooks[0].pid).not.toBe(hooks[4].pid);
    },
    TIMEOUT_MS,
  );

  it(
    'runs TUI over an isolated daemon with second client sync, workspace-scoped skills, launch overrides, client-only /restart, and reconnect after daemon restart',
    async () => {
      const provider = await startProvider(['reply-one', 'reply-skill', 'reply-after-restart']);
      cleanups.push(() => provider.close());

      const fixture = createFixture(provider.baseUrl, 'term2-daemon-tui-e2e');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

      // Seed a project-level skill ONLY in `workspace`, not in `daemonCwd`.
      const skillDir = path.join(fixture.workspace, '.agents', 'skills', 'alpha-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        ['---', 'name: alpha-skill', 'description: Workspace daemon skill', '---', 'SKILL_BODY_MARKER_14D'].join('\n'),
      );

      // Start the daemon explicitly from `daemonCwd` (distinct from TUI launch workspace).
      const daemonEnv = createTestChildEnv(fixture.env);
      const daemonProc = spawn(
        process.execPath,
        [builtCli, 'daemon', 'start', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
        { cwd: fixture.daemonCwd, env: daemonEnv, detached: true, stdio: 'ignore' },
      );
      daemonProc.unref();
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 10_000 },
        ).catch(() => undefined);
      });

      let statusBefore: { daemonId: string; pid: number } | null = null;
      await expect
        .poll(
          async () => {
            try {
              const out = await execFileAsync(
                process.execPath,
                [builtCli, 'daemon', 'status', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
                { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 5_000 },
              );
              statusBefore = JSON.parse(out.stdout) as { daemonId: string; pid: number };
              return Boolean(statusBefore.daemonId);
            } catch {
              return false;
            }
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBe(true);
      expect(statusBefore).not.toBeNull();

      // Launch TUI with CLI model override (`mock-beta`), while global default stays `mock-alpha`.
      const tui = spawnTerminal(process.execPath, [builtCli, '--provider', 'mockprov', '--model', 'mock-beta'], {
        cwd: fixture.workspace,
        env: fixture.env,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => tui.dispose());

      let idleGen = await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await tui.waitForOutput('mock-beta', 30_000);

      // Attach a second independent client over the daemon Unix socket to the SAME session.
      const peer = await connectRemoteDirectHost({
        clientKind: 'control',
        conversationsDir: fixture.conversationsDir,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env: daemonEnv,
      });
      cleanups.push(() => peer.host.dispose());

      const listed = await peer.host.listSessionsByCwd(fixture.workspace);
      expect(listed.sessions.length).toBeGreaterThanOrEqual(1);
      const sessionId = listed.sessions[0]!.id;

      const peerConn = await peer.host.connect(LOCAL_PRINCIPAL, sessionId);
      const peerEvents: WireEvent[] = [];
      const peerLoop = (async () => {
        for await (const event of peerConn.events) {
          peerEvents.push(event);
        }
      })();
      cleanups.push(async () => {
        peerConn.close();
        await peerLoop.catch(() => undefined);
      });

      // Send turn 1 from TUI; assert both TUI and peer receive the reply and provider saw 1 request using mock-beta.
      await submitLine(tui, fixture.idlePath, 'hello daemon tui');
      await tui.waitForOutput('reply-one', 30_000);
      idleGen = await waitForHarnessIdleGeneration(fixture.idlePath, { after: idleGen, timeoutMs: 30_000 });
      await expect
        .poll(() => peerEvents.some((ev) => ev.type === 'turn_ended' && ev.payload.outcome === 'completed'), {
          timeout: 15_000,
        })
        .toBe(true);
      expect(provider.requests()).toHaveLength(1);
      expect(provider.requests()[0]!.model).toBe('mock-beta');

      // Global settings.json must still keep `mock-alpha` (launch override did not mutate global defaults).
      const savedAfterOverride = JSON.parse(
        fs.readFileSync(path.join(fixture.settingsDir, 'settings.json'), 'utf8'),
      ) as { agent: { modelSelection: { model: string } } };
      expect(savedAfterOverride.agent.modelSelection.model).toBe('mock-alpha');

      // Detach peer client mid-session and confirm TUI continues cleanly.
      peerConn.close();
      await peerLoop.catch(() => undefined);

      // Invoke workspace-scoped `/skills` resolved server-side by the daemon.
      // A menu accept that runs no command (picking a skill) does not end the harness line, so not sendLine here.
      await submitLine(tui, fixture.idlePath, '/skills alpha-skill');
      await tui.waitForOutput('Skill "alpha-skill" activated.', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });
      // sendLine returns once the turn has finished. Waiting for the idle generation here raced: `/skills` had
      // already moved it past the old baseline, so `/restart` could arrive mid-turn and be refused.
      await sendLine(tui, fixture.idlePath, 'inspect workspace');
      await tui.waitForOutput('reply-skill', 30_000);
      expect(provider.requests()).toHaveLength(2);
      const skillReqText = JSON.stringify(provider.requests()[1]!.messages);
      expect(skillReqText).toContain('SKILL_BODY_MARKER_14D');

      // Client-only `/restart`: TUI execve-replaces itself while daemon stays the exact same process/daemonId.
      await submitLine(tui, fixture.idlePath, '/restart');
      await tui.waitForOutput(`Resumed conversation: ${displaySessionId(sessionId)}`, 30_000);
      await expect.poll(() => readHarnessIdleGeneration(fixture.idlePath), { timeout: 30_000 }).toBe(1);
      idleGen = 1;
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 30_000 });
      const statusAfterClientRestart = JSON.parse(
        (
          await execFileAsync(
            process.execPath,
            [builtCli, 'daemon', 'status', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
            { cwd: fixture.daemonCwd, env: daemonEnv },
          )
        ).stdout,
      ) as { daemonId: string; pid: number };
      expect(statusAfterClientRestart.daemonId).toBe(statusBefore!.daemonId);
      expect(statusAfterClientRestart.pid).toBe(statusBefore!.pid);

      // Stop the daemon while TUI stays open; TUI reconnects by auto-starting a fresh daemon on the same session.
      await execFileAsync(
        process.execPath,
        [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
        { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 15_000 },
      );

      let newDaemonId = '';
      await expect
        .poll(
          async () => {
            try {
              const out = await execFileAsync(
                process.execPath,
                [builtCli, 'daemon', 'status', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
                { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 5_000 },
              );
              const parsed = JSON.parse(out.stdout) as { daemonId: string; activeSessionCount: number };
              newDaemonId = parsed.daemonId;
              return parsed.daemonId !== statusBefore!.daemonId && parsed.activeSessionCount >= 1;
            } catch {
              return false;
            }
          },
          { timeout: 25_000, interval: 150 },
        )
        .toBe(true);
      expect(newDaemonId).toMatch(/^dmn_/);
      expect(newDaemonId).not.toBe(statusBefore!.daemonId);
      // Wait for Ink to clear the transient Connection closed state and re-arm the composer.
      idleGen = await waitForHarnessIdleGeneration(fixture.idlePath, { after: idleGen, timeoutMs: 30_000 });

      // Submit a turn after daemon restart and verify TUI continues seamlessly on the same session.
      await submitLine(tui, fixture.idlePath, 'after daemon restart');
      await tui.waitForOutput('reply-after-restart', 30_000);
      await waitForHarnessIdleGeneration(fixture.idlePath, { after: idleGen, timeoutMs: 30_000 });
      expect(provider.requests()).toHaveLength(3);

      // Quit TUI cleanly and verify daemon remains alive.
      await submitLine(tui, fixture.idlePath, '/quit');
      const exit = await tui.waitForExit(20_000);
      expect(exit.exitCode).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'saves nothing from a daemon TUI under a test runner, as in-process',
    async () => {
      const provider = await startProvider([]);
      cleanups.push(() => provider.close());

      const fixture = createFixture(provider.baseUrl, 'term2-daemon-tui-nopersist-e2e');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const daemonEnv = createTestChildEnv(fixture.env);
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 10_000 },
        ).catch(() => undefined);
      });
      const settingsFile = path.join(fixture.settingsDir, 'settings.json');
      const before = fs.readFileSync(settingsFile, 'utf8');

      // fixture.env is NODE_ENV=test: the TUI's own settings service does not persist, so it asks the daemon not to.
      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: fixture.env,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => tui.dispose());
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await tui.waitForOutput('mock-alpha', 30_000);

      await sendLine(tui, fixture.idlePath, '/settings ui.displayMode standard');
      // The settings command finished (the composer cleared; Esc out if its menu stayed open) ...
      await expect
        .poll(
          () => {
            const composerFile = `${fixture.idlePath}.composer`;
            if (!fs.existsSync(composerFile)) return '';
            const state = JSON.parse(fs.readFileSync(composerFile, 'utf8')) as { value: string };
            if (state.value !== '') tui.write('\x1b');
            return state.value;
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBe('');
      // ... and the file stays byte-for-byte as written, now and after the TUI has quit.
      expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);

      await submitLine(tui, fixture.idlePath, '/quit');
      expect((await tui.waitForExit(20_000)).exitCode).toBe(0);
      expect(fs.readFileSync(settingsFile, 'utf8')).toBe(before);
    },
    TIMEOUT_MS,
  );

  it(
    'supports /settings persistence, /model persistence, /mcp status, /resume switching, and redacted provider projections over daemon',
    async () => {
      const provider = await startProvider(['seed-session-reply', 'second-session-reply']);
      cleanups.push(() => provider.close());

      const fixture = createFixture(provider.baseUrl, 'term2-daemon-tui-ops-e2e');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      // This case checks real settings persistence; use the same production mode for both endpoints.
      const daemonEnv = createTestChildEnv({ ...fixture.env, NODE_ENV: 'production' });

      // Seed one prior workspace session headlessly through the daemon so /resume has a target.
      await execFileAsync(process.execPath, [builtCli, '--quiet', 'seed prior session'], {
        cwd: fixture.workspace,
        env: daemonEnv,
        timeout: 25_000,
      });
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 10_000 },
        ).catch(() => undefined);
      });

      const inspector = await connectRemoteDirectHost({
        clientKind: 'control',
        conversationsDir: fixture.conversationsDir,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env: daemonEnv,
      });
      cleanups.push(() => inspector.host.dispose());

      const seededList = await inspector.host.listSessionsByCwd(fixture.workspace);
      expect(seededList.sessions).toHaveLength(1);
      const seededSessionId = seededList.sessions[0]!.id;

      // Verify TUI settings projection redacts provider API keys.
      const rawSettings = await inspector.host.readSettings({ view: 'tui' });
      expect(JSON.stringify(rawSettings)).not.toContain('secret-daemon-key');

      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: daemonEnv,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => tui.dispose());

      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await tui.waitForOutput('mock-alpha', 30_000);

      // 1. /settings live write persists to daemon settings.json.
      await sendLine(tui, fixture.idlePath, '/settings ui.displayMode standard');
      await expect
        .poll(
          () => {
            const disk = JSON.parse(fs.readFileSync(path.join(fixture.settingsDir, 'settings.json'), 'utf8')) as {
              ui?: { displayMode?: string };
            };
            return disk.ui?.displayMode;
          },
          { timeout: 15_000 },
        )
        .toBe('standard');
      // Wait for the settings command to finish clearing the composer (or Esc out if the menu stayed open).
      await expect
        .poll(
          () => {
            const composerFile = `${fixture.idlePath}.composer`;
            if (!fs.existsSync(composerFile)) return '';
            const state = JSON.parse(fs.readFileSync(composerFile, 'utf8')) as { value: string };
            if (state.value !== '') tui.write('\x1b');
            return state.value;
          },
          { timeout: 15_000, interval: 100 },
        )
        .toBe('');

      // 2. /model switches live session AND persists new default to daemon settings.json.
      await sendLine(tui, fixture.idlePath, '/model mock-beta --provider=mockprov');
      await tui.waitForOutput('Set model to mock-beta (mockprov)', {
        timeoutMs: 30_000,
        failOn: otherResult('Set model to ', 'mock-beta (mockprov)'),
      });
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });
      await expect
        .poll(
          () => {
            const disk = JSON.parse(fs.readFileSync(path.join(fixture.settingsDir, 'settings.json'), 'utf8')) as {
              agent?: { modelSelection?: { model?: string; provider?: string } };
            };
            return disk.agent?.modelSelection;
          },
          { timeout: 15_000 },
        )
        .toEqual({ provider: 'mockprov', model: 'mock-beta' });

      // 3. /mcp queries daemon-owned MCP manager.
      await submitLine(tui, fixture.idlePath, '/mcp ');
      await tui.waitForOutput('No MCP servers are configured.', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });

      // 4. /goal set + /goal show reads WireGoal.text cleanly (never prints undefined).
      await sendLine(tui, fixture.idlePath, '/goal set Ship daemon TUI --criteria All gates pass');
      await tui.waitForOutput('Goal (active): Ship daemon TUI', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });
      const beforeGoalShow = tui.getVisibleOutput().length;
      await sendLine(tui, fixture.idlePath, '/goal show');
      await expect
        .poll(() => tui.getVisibleOutput().slice(beforeGoalShow), { timeout: 30_000 })
        .toContain('Goal (active): Ship daemon TUI');
      expect(tui.getVisibleOutput().slice(beforeGoalShow)).toContain('Success criteria: All gates pass');
      expect(tui.getVisibleOutput().slice(beforeGoalShow)).not.toContain('Goal (active): undefined');
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });

      // 5. /resume waits for the async resume picker list before Enter so it never races under parallel load.
      const resumeCmd = `/resume ${displaySessionId(seededSessionId)}`;
      tui.write(resumeCmd);
      await waitForHarnessComposerValue(fixture.idlePath, resumeCmd, { timeoutMs: 30_000 });
      await tui.waitForOutput('Seed prior session', 30_000);
      tui.write('\r');
      await tui.waitForOutput('seed-session-reply', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });

      // 6. Explicit session.close from a peer client is terminal: TUI reports the closed error and does NOT re-open it.
      // The session the TUI left on /resume closes once idle with no client (worth-revisiting item 12), so after
      // this close none stays live.
      await inspector.host.closeSession!(LOCAL_PRINCIPAL, seededSessionId);
      await tui.waitForOutput('Session closed.', 30_000);
      await expect
        .poll(async () => (await inspector.host.status()).activeSessionCount, { timeout: 15_000, interval: 100 })
        .toBe(0);

      // Exit cleanly with double Ctrl+C across separate PTY reads (composer is disabled on a terminal session error).
      let exited: { exitCode: number } | null = null;
      const exitPromise = tui.waitForExit(20_000).then((res) => {
        exited = res;
        return res;
      });
      await expect
        .poll(
          () => {
            if (!exited) tui.write('\x03');
            return exited !== null;
          },
          { timeout: 10_000, interval: 80 },
        )
        .toBe(true);
      const exit = await exitPromise;
      expect(exit.exitCode).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'refuses /resume of a session another client holds live with a headless --auto-approve policy, and asks the person once it is released',
    async () => {
      const touch = (file: string) => ({
        toolCall: {
          id: `call_${file}`,
          name: 'shell',
          args: { command: `touch ${file}`, description: 'Create a file' },
        },
      });
      // The headless run's second request (after its refused tool call) is held so a second client can attach.
      const provider = await startProvider([touch('seed.txt'), 'seed-done', touch('tui.txt'), 'tui-done'], 2);
      cleanups.push(() => provider.close());
      const fixture = createFixture(provider.baseUrl, 'term2-daemon-tui-resume-posture-e2e');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const daemonEnv = createTestChildEnv(fixture.env);
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 10_000 },
        ).catch(() => undefined);
      });

      // A headless --auto-approve run, with a second client attached to its session before the run ends. An explicit
      // `off` keeps --auto-approve from raising the saved mode to `auto` (D014), so with no reviewer the headless
      // policy refuses on its own. An idle session closes when its last client leaves (D013, item 12), so the
      // attached client is what keeps it live in the daemon, with that policy, when the run exits.
      const seedRun = execFileAsync(
        process.execPath,
        [builtCli, '--quiet', '--auto-approve', '--approval-mode', 'off', 'seed auto session'],
        {
          cwd: fixture.workspace,
          env: daemonEnv,
          timeout: 25_000,
        },
      );
      await expect.poll(() => provider.requests().length, { timeout: 25_000, interval: 50 }).toBe(2);
      expect(JSON.stringify(provider.requests()[1]?.messages.at(-1))).toContain('No person is available');
      const inspector = await connectRemoteDirectHost({
        clientKind: 'control',
        conversationsDir: fixture.conversationsDir,
        protocolVersion: '1.1',
        minSupportedVersion: '1.1',
        env: daemonEnv,
      });
      cleanups.push(() => inspector.host.dispose());
      const [seeded] = (await inspector.host.listSessionsByCwd(fixture.workspace)).sessions;
      const holder = await inspector.host.connect(LOCAL_PRINCIPAL, seeded!.id);
      const holderLoop = (async () => {
        for await (const event of holder.events) void event;
      })();
      cleanups.push(async () => {
        holder.close();
        await holderLoop.catch(() => undefined);
      });
      provider.release();
      await seedRun;
      expect((await inspector.host.status()).activeSessionCount).toBe(1);

      const tui = spawnTerminal(process.execPath, [builtCli], {
        cwd: fixture.workspace,
        env: fixture.env,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => tui.dispose());
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      const resumeCmd = `/resume ${displaySessionId(seeded!.id)}`;
      const resume = async (): Promise<void> => {
        const mark = tui.getVisibleOutput().length;
        tui.write(resumeCmd);
        await waitForHarnessComposerValue(fixture.idlePath, resumeCmd, { timeoutMs: 30_000 });
        await expect
          .poll(() => tui.getVisibleOutput().slice(mark), { timeout: 30_000 })
          .toContain('❯ Seed auto session ·');
        tui.write('\r');
      };

      // While the other client holds it live, the session keeps the headless run's policy, which is wider than this
      // terminal asks for, and it cannot be reopened: the resume is refused instead of joining that policy (item 18).
      const beforeRefusal = await waitForHarnessIdleGeneration(fixture.idlePath);
      await resume();
      await tui.waitForOutput('still live with a wider approval posture', 30_000);
      await waitForHarnessIdleGeneration(fixture.idlePath, { after: beforeRefusal });
      expect(tui.getOutput()).not.toContain('seed-done');
      // The terminal's own fresh session and the held one.
      expect((await inspector.host.status()).activeSessionCount).toBe(2);

      // Released, the idle session closes (item 12), and the resume reopens it from disk with this terminal's posture.
      holder.close();
      await holderLoop.catch(() => undefined);
      await expect
        .poll(async () => (await inspector.host.status()).activeSessionCount, { timeout: 15_000, interval: 100 })
        .toBe(1);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });
      await resume();
      await tui.waitForOutput('seed-done', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });

      // The terminal asks its person, rather than the headless run's policy refusing on its own.
      await submitLine(tui, fixture.idlePath, 'create the tui file');
      const approvalReady = `${fixture.idlePath}.approval`;
      await expect
        .poll(() => fs.existsSync(approvalReady) || provider.requests().length > 3, { timeout: 30_000 })
        .toBe(true);
      expect(provider.requests()).toHaveLength(3);
      expect(fs.existsSync(approvalReady)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'hosts the TUI control socket in the daemon: control and Discord reach the session through it, /clear moves it, a killed TUI releases it, and /restart hands it over',
    async () => {
      // The model reads the session's Discord authority through `discord_send` (a run_code script tool).
      const provider = await startProvider([
        {
          toolCall: {
            id: 'call_discord_status',
            name: 'run_code',
            args: {
              code: "return await tools.discord_send({ action: 'status', requestId: 'probe-1' });",
              description: 'Check Discord delivery',
            },
          },
        },
        'control-reply',
      ]);
      cleanups.push(() => provider.close());

      const fixture = createFixture(provider.baseUrl, 'term2-daemon-control-e2e');
      cleanups.push(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const daemonEnv = createTestChildEnv(fixture.env);
      cleanups.push(async () => {
        await execFileAsync(
          process.execPath,
          [builtCli, 'daemon', 'stop', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
          { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 10_000 },
        ).catch(() => undefined);
      });
      // The script tool runs without an approval prompt.
      const settingsFile = path.join(fixture.settingsDir, 'settings.json');
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { shell: { autoApproveMode: string } };
      settings.shell.autoApproveMode = 'always';
      fs.writeFileSync(settingsFile, JSON.stringify(settings));
      // An empty Discord endpoint directory: with live send authority the tool answers `not_mapped` (no bridge
      // running); without it, a bare `unavailable` and no attempt.
      fs.mkdirSync(path.join(fixture.runtimeDir, 'term2-discord'), { mode: 0o700 });

      // The TUI auto-starts the daemon; the startup flag that used to force in-process mode now leases the socket.
      const tui = spawnTerminal(process.execPath, [builtCli, '--control-socket=coord', '--discord-input'], {
        cwd: fixture.workspace,
        env: fixture.env,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => tui.dispose());
      let idleGen = await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await tui.waitForOutput('Control socket on: coord', 30_000);

      const daemonStatus = async () =>
        JSON.parse(
          (
            await execFileAsync(
              process.execPath,
              [builtCli, 'daemon', 'status', '--socket', fixture.socketPath, '--state-dir', fixture.stateDir],
              { cwd: fixture.daemonCwd, env: daemonEnv, timeout: 5_000 },
            )
          ).stdout,
        ) as { daemonId: string; pid: number; activeSessionCount: number };
      const daemon = await daemonStatus();

      // The daemon, not the TUI, owns the socket, in the same private place an in-process TUI uses.
      const [listed, ...others] = await listControl(fixture.env, fixture.workspace);
      expect(others).toEqual([]);
      expect(listed).toMatchObject({ name: 'coord', pid: daemon.pid, discordInput: true, cwd: fixture.workspace });
      const sessionTopic = JSON.parse(
        await runControl(['get', 'coord', 'session', '--json'], fixture.env, fixture.workspace),
      ) as { workspaceRoot: string | null };
      expect(sessionTopic.workspaceRoot).toBe(fixture.workspace);
      expect(listed!.socketPath).toBe(path.join(controlDirectory(fixture.runtimeDir), 'coord.sock'));
      expect(fs.statSync(listed!.socketPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(listed!.socketPath)).mode & 0o777).toBe(0o700);
      const firstSession = listed!.sessionId;

      // A standalone control submit reaches the TUI's session through the daemon-owned socket.
      const receipt = JSON.parse(
        await runControl(
          ['submit', 'coord', '--id', 'daemon-control-1', '--json'],
          fixture.env,
          fixture.workspace,
          'hello from control',
        ),
      ) as { delivery: string };
      expect(receipt.delivery).toBe('started');
      await tui.waitForOutput('control-reply', 30_000);
      idleGen = await waitForHarnessIdleGeneration(fixture.idlePath, { after: idleGen, timeoutMs: 30_000 });
      expect(provider.requests()).toHaveLength(2);
      expect(JSON.stringify(provider.requests()[0]!.messages)).toContain('hello from control');
      // Discord send keeps the in-process TUI's behaviour: the session's tool resolves the socket bound to it.
      const toolResult = provider.requests()[1]!.messages.find((message) => message.role === 'tool');
      expect(String(toolResult?.content)).toContain('not_mapped');
      expect(String(toolResult?.content)).toContain('probe-1');

      // `/clear` starts a new session; the socket follows it (session.control.rebind).
      await sendLine(tui, fixture.idlePath, '/clear');
      let clearedSession = '';
      await expect
        .poll(
          async () => {
            clearedSession = (await listControl(fixture.env, fixture.workspace))[0]?.sessionId ?? '';
            return clearedSession !== '' && clearedSession !== firstSession;
          },
          { timeout: 30_000, interval: 200 },
        )
        .toBe(true);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });

      // A killed TUI (EOF, no handoff) releases the socket. Its idle session, now without a client, closes in the
      // daemon (worth-revisiting item 12); the daemon itself keeps running.
      const beforeKill = await daemonStatus();
      expect(beforeKill.activeSessionCount).toBeGreaterThanOrEqual(1);
      tui.dispose();
      await expect.poll(() => fs.existsSync(listed!.socketPath), { timeout: 15_000, interval: 100 }).toBe(false);
      expect(await listControl(fixture.env, fixture.workspace)).toEqual([]);
      const afterKill = await daemonStatus();
      expect(afterKill.daemonId).toBe(daemon.daemonId);
      await expect
        .poll(async () => (await daemonStatus()).activeSessionCount, { timeout: 15_000, interval: 100 })
        .toBe(0);

      // The released name binds again from a new TUI.
      fs.rmSync(fixture.idlePath, { force: true });
      const second = spawnTerminal(process.execPath, [builtCli, '--control-socket=coord'], {
        cwd: fixture.workspace,
        env: fixture.env,
        cols: 100,
        rows: 30,
      });
      cleanups.push(() => second.dispose());
      await waitForHarnessIdleGeneration(fixture.idlePath, { timeoutMs: 60_000 });
      await second.waitForOutput('Control socket on: coord', 30_000);
      await waitForHarnessComposerValue(fixture.idlePath, '', { timeoutMs: 15_000 });
      const [rebound] = await listControl(fixture.env, fixture.workspace);
      expect(rebound).toMatchObject({ name: 'coord', pid: daemon.pid });
      expect(rebound!.discordInput).toBeUndefined();

      // `/restart` replaces that TUI process; the daemon keeps the same socket paused for it (pauseForHandoff).
      // Inode plus change time: a socket released and bound again could reuse the inode, not the ctime.
      const socketIdentity = () => {
        const stat = fs.statSync(listed!.socketPath, { bigint: true });
        return `${stat.ino}:${stat.ctimeNs}`;
      };
      const socketBeforeRestart = socketIdentity();
      await submitLine(second, fixture.idlePath, '/restart');
      await expect
        .poll(() => countOccurrences(second.getVisibleOutput(), 'Control socket on: coord'), { timeout: 30_000 })
        .toBe(2);
      await expect.poll(() => readHarnessIdleGeneration(fixture.idlePath), { timeout: 30_000 }).toBe(1);
      expect(second.getVisibleOutput()).not.toContain('Control socket off');
      expect(socketIdentity()).toBe(socketBeforeRestart);
      const [afterRestart] = await listControl(fixture.env, fixture.workspace);
      expect(afterRestart).toMatchObject({ name: 'coord', pid: daemon.pid, sessionId: rebound!.sessionId });

      // The replacement now holds the lease: killing it releases the socket too.
      second.dispose();
      await expect.poll(() => fs.existsSync(listed!.socketPath), { timeout: 15_000, interval: 100 }).toBe(false);
      expect((await daemonStatus()).daemonId).toBe(daemon.daemonId);
    },
    TIMEOUT_MS,
  );
});
