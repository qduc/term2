/**
 * The Term2 bridge (docs/plans/subagents/acp-external-agents.md §6 Phase 4) with real FIFOs and the real MCP server
 * script as the external agent would spawn it: a tool call crosses from MCP over the FIFO pair to the session's
 * bridge host and back, and a client without the run's secret, an oversized line or a flood gets nothing it should not.
 * Anything in the sandbox can open the calls FIFO, so an endless line must not grow Term2's memory.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, constants, mkdtempSync, openSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { bridgeServerName, openTerm2Bridge, type Term2Bridge } from '../../../src/delegation/external/term2-bridge.js';
import type { ExternalBridgeHost } from '../../../src/session/external/external-agent-port.js';

let root = '';
let bridge: Term2Bridge | undefined;
const children: ChildProcessWithoutNullStreams[] = [];
const sockets: net.Socket[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const socket of sockets.splice(0)) socket.destroy();
  bridge?.close();
  bridge = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

/** A bridge host that records what reached it. */
function recordingHost(snippet = 'the parent said: use pnpm') {
  const progress: string[] = [];
  const searches: { query: string; limit: number }[] = [];
  const host: ExternalBridgeHost = {
    progress: (message) => progress.push(message),
    searchSession: (query, limit) => {
      searches.push({ query, limit });
      return { results: [{ index: 3, kind: 'user', snippet }], total: 1 };
    },
  };
  return { host, progress, searches };
}

type BridgeOptions = Pick<Parameters<typeof openTerm2Bridge>[0], 'refusedLimits' | 'log'>;
/** No abuse limit: what a test of the line handling alone needs. */
const UNLIMITED: BridgeOptions = { refusedLimits: { lines: Infinity, bytes: Infinity } };

async function open(host: ExternalBridgeHost, options: BridgeOptions = {}) {
  root = mkdtempSync(path.join(os.tmpdir(), 'term2-bridge-'));
  bridge = await openTerm2Bridge({ runDirectory: root, name: bridgeServerName(), host, ...options });
  const env = Object.fromEntries(bridge.server.env.map(({ name, value }) => [name, value]));
  return { server: bridge.server, env };
}

/** The real MCP server, as an agent spawns it from the `session/new` entry. */
function mcpServer(server: Term2Bridge['server']) {
  const child = spawn(server.command, [...server.args], {
    env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    waiting.get(message['id'] as number)?.(message);
  });
  let next = 0;
  return (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = (next += 1);
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10_000);
      waiting.set(id, (message) => (clearTimeout(timer), resolve(message)));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
}

/** A process that opens the FIFOs itself, as a hostile client in the same sandbox could. */
function rawClient(env: Record<string, string>) {
  const writer = new net.Socket({
    fd: openSync(env['TERM2_BRIDGE_IN']!, constants.O_WRONLY | constants.O_NONBLOCK),
    readable: false,
    writable: true,
  });
  const reader = new net.Socket({
    fd: openSync(env['TERM2_BRIDGE_OUT']!, constants.O_RDONLY | constants.O_NONBLOCK),
    readable: true,
    writable: false,
  });
  sockets.push(writer, reader);
  const answers: Record<string, unknown>[] = [];
  readline.createInterface({ input: reader }).on('line', (line) => answers.push(JSON.parse(line)));
  return { write: (line: string) => writer.write(`${line}\n`), answers };
}

/**
 * Another process writing `unit` to the calls FIFO over and over for `ms`, as a hostile process in the sandbox could
 * (`yes '' > in`). Resolves with its exit code: 0 when it ran out its time, 3 when Term2 stopped reading (EPIPE).
 */
function flood(fifo: string, unit: string, ms: number): Promise<number | null> {
  const script = `
    const fs = require('node:fs');
    const fd = fs.openSync(process.argv[1], 'w');
    const unit = Buffer.from(process.argv[2]);
    const block = Buffer.concat(Array.from({ length: Math.max(1, Math.floor(65536 / unit.length)) }, () => unit));
    const end = Date.now() + Number(process.argv[3]);
    while (Date.now() < end) {
      try { fs.writeSync(fd, block); } catch { process.exit(3); }
    }`;
  const child = spawn(process.execPath, ['-e', script, fifo, unit, String(ms)], { stdio: 'ignore' });
  children.push(child as unknown as ChildProcessWithoutNullStreams);
  return new Promise((resolve) => child.on('exit', (code) => resolve(code)));
}

/** The longest the event loop was held while `work` ran, in ms. */
async function maxLoopDelay(work: () => Promise<unknown>): Promise<number> {
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  try {
    await work();
  } finally {
    histogram.disable();
  }
  return histogram.max / 1e6;
}

/** A collector run on demand, so a heap reading holds only what is still referenced. */
function collector(): () => void {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
}

/** Bytes of memory the process holds that a long line would occupy, after a full collection. */
function held(gc: () => void): number {
  gc();
  gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
}

const call = (secret: string, id: number, tool: string, args: Record<string, unknown>) =>
  JSON.stringify({ v: 1, secret, id, tool, args });

describe('Term2 bridge', () => {
  it('carries an MCP tool call to the session and back; the secret is passed in the environment only', async () => {
    const { host, progress, searches } = recordingHost();
    const { server } = await open(host);
    expect(server.args.join(' ')).not.toContain(server.env.find((v) => v.name === 'TERM2_BRIDGE_SECRET')!.value);
    const request = mcpServer(server);
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } });
    const listed = (await request('tools/list')) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual(['term2_report_progress', 'term2_search_session']);
    const found = (await request('tools/call', { name: 'term2_search_session', arguments: { query: 'pnpm' } })) as {
      result: { content: { text: string }[]; isError: boolean };
    };
    expect(found.result.isError).toBe(false);
    expect(JSON.parse(found.result.content[0]!.text)).toEqual({
      results: [{ index: 3, kind: 'user', snippet: 'the parent said: use pnpm' }],
      total: 1,
    });
    expect(searches).toEqual([{ query: 'pnpm', limit: 5 }]);
    const shown = (await request('tools/call', {
      name: 'term2_report_progress',
      arguments: { message: 'Half done' },
    })) as { result: { isError: boolean } };
    expect(shown.result.isError).toBe(false);
    expect(progress).toEqual(['Half done']);
    // A bad argument is the tool's error, not a crash.
    const bad = (await request('tools/call', { name: 'term2_search_session', arguments: { query: 7 } })) as {
      result: { content: { text: string }[]; isError: boolean };
    };
    expect(bad.result).toMatchObject({ isError: true });
    expect(bad.result.content[0]!.text).toContain('query must be a non-empty string');
  });

  it('answers nothing to a line without the secret, malformed or oversized, and still serves the run', async () => {
    const { host, searches } = recordingHost();
    const { env } = await open(host);
    const client = rawClient(env);
    const secret = env['TERM2_BRIDGE_SECRET']!;
    client.write(call('0'.repeat(64), 1, 'term2_search_session', { query: 'x' }));
    client.write(call(secret.slice(0, 62), 2, 'term2_search_session', { query: 'x' }));
    client.write('{not json');
    client.write(call(secret, 3, 'term2_shell', { command: 'id' }));
    client.write(call(secret, 4, 'term2_search_session', { query: 'x'.repeat(70_000) }));
    // A single write spans multiple drain turns. The saved chunk offset must
    // neither replay junk nor lose the first valid line after the short ones.
    client.write('x\n\n'.repeat(300) + call(secret, 5, 'term2_search_session', { query: 'real' }));
    // Lines are read in order: once the last one is answered, every earlier one has been handled.
    await expect.poll(() => client.answers.some((answer) => answer['id'] === 5)).toBe(true);
    expect(client.answers.map((answer) => answer['id'])).toEqual([5]);
    expect(searches).toEqual([{ query: 'real', limit: 5 }]);
  });

  it('drops an endless line in constant memory and serves the next call after its newline', async () => {
    const gc = collector();
    const { host, searches } = recordingHost();
    const { env } = await open(host, UNLIMITED);
    const client = rawClient(env);
    const before = held(gc);
    // 96 MiB with no newline, from another process, as `cat /dev/zero > in` inside the sandbox would write it.
    const fifo = openSync(env['TERM2_BRIDGE_IN']!, constants.O_WRONLY);
    const writer = spawn('head', ['-c', String(96 * 1024 * 1024), '/dev/zero'], { stdio: ['ignore', fifo, 'ignore'] });
    closeSync(fifo);
    const status = await new Promise<number | null>((resolve) => writer.on('exit', (code) => resolve(code)));
    expect(status).toBe(0);
    expect(held(gc) - before).toBeLessThan(16 * 1024 * 1024);
    client.write('');
    client.write(call(env['TERM2_BRIDGE_SECRET']!, 1, 'term2_search_session', { query: 'after' }));
    await expect.poll(() => client.answers.map((answer) => answer['id'])).toEqual([1]);
    expect(searches).toEqual([{ query: 'after', limit: 5 }]);
  }, 60_000);

  // A turn of the bridge is at most 256 short lines or a few 64 KiB ones, each refused on a constant-time prefix
  // compare: well under a millisecond. 250 ms leaves room for GC and for a loaded machine (parallel test workers and
  // the flooding process taking a core; a shared CI runner measured 114 ms) while staying ~30 times under the 7-11 s a flood held the loop for before.
  const LOOP_BOUND_MS = 250;

  it.each([
    ['empty lines', '\n'],
    ['short junk lines', 'x\n'],
    ['maximum-length junk lines', `${'j'.repeat(65_536)}\n`],
  ])(
    'keeps the event loop free during a flood of %s and still serves a call after it',
    async (_kind, unit) => {
      const { host, searches } = recordingHost();
      const { env } = await open(host, UNLIMITED);
      const client = rawClient(env);
      let status: number | null = null;
      const delay = await maxLoopDelay(async () => {
        status = await flood(env['TERM2_BRIDGE_IN']!, unit, 3_000);
      });
      expect(status).toBe(0);
      expect(delay).toBeLessThan(LOOP_BOUND_MS);
      client.write(call(env['TERM2_BRIDGE_SECRET']!, 1, 'term2_search_session', { query: 'after' }));
      await expect.poll(() => client.answers.map((answer) => answer['id']), { timeout: 10_000 }).toEqual([1]);
      expect(searches).toEqual([{ query: 'after', limit: 5 }]);
    },
    60_000,
  );

  it('closes the bridge for the run after too much refused input, and the agent’s calls then fail at once', async () => {
    const { host } = recordingHost();
    const logs: string[] = [];
    const { server, env } = await open(host, { log: (message) => logs.push(message) });
    const request = mcpServer(server);
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } });
    const first = (await request('tools/call', { name: 'term2_search_session', arguments: { query: 'q' } })) as {
      result: { isError: boolean };
    };
    expect(first.result.isError).toBe(false);
    let status: number | null = null;
    const delay = await maxLoopDelay(async () => {
      status = await flood(env['TERM2_BRIDGE_IN']!, '\n', 3_000);
    });
    // Term2 stopped reading long before the flood's time was up: the writer got EPIPE.
    expect(status).toBe(3);
    expect(delay).toBeLessThan(LOOP_BOUND_MS);
    expect(logs.filter((line) => line.startsWith('Term2 bridge closed'))).toHaveLength(1);
    const started = Date.now();
    const after = (await request('tools/call', { name: 'term2_search_session', arguments: { query: 'q' } })) as {
      result: { content: { text: string }[]; isError: boolean };
    };
    expect(after.result.isError).toBe(true);
    expect(after.result.content[0]!.text).toContain('Term2 closed the bridge for this run');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it('does not execute calls buffered behind the line that closes the bridge', async () => {
    const { host, progress } = recordingHost();
    const logs: string[] = [];
    const { env } = await open(host, {
      refusedLimits: { lines: 0, bytes: Infinity },
      log: (message) => logs.push(message),
    });
    const client = rawClient(env);
    client.write('x\n' + call(env['TERM2_BRIDGE_SECRET']!, 1, 'term2_report_progress', { message: 'late' }));
    await expect.poll(() => logs.some((line) => line.startsWith('Term2 bridge closed'))).toBe(true);
    expect(progress).toEqual([]);
  });

  it('rate-limits a flood: a burst is served, the rest are refused without reaching the session', async () => {
    const { host, searches } = recordingHost();
    const { env } = await open(host);
    const client = rawClient(env);
    const secret = env['TERM2_BRIDGE_SECRET']!;
    for (let id = 1; id <= 200; id += 1) client.write(call(secret, id, 'term2_search_session', { query: 'q' }));
    await expect.poll(() => client.answers.length).toBe(200);
    const served = client.answers.filter((answer) => answer['ok'] === true).length;
    expect(served).toBeGreaterThanOrEqual(20);
    expect(served).toBeLessThan(30);
    expect(searches).toHaveLength(served);
    expect(client.answers.find((answer) => answer['ok'] === false)).toMatchObject({
      error: 'rate limited; wait before calling again',
    });
  });

  it('fits a large answer under its cap by dropping the weakest results', async () => {
    const { host } = recordingHost('y'.repeat(9_000));
    const many: ExternalBridgeHost = {
      ...host,
      searchSession: () => ({
        results: Array.from({ length: 5 }, (_, index) => ({
          index,
          kind: 'assistant' as const,
          snippet: 'y'.repeat(9_000),
        })),
        total: 5,
      }),
    };
    const { env } = await open(many);
    const client = rawClient(env);
    client.write(call(env['TERM2_BRIDGE_SECRET']!, 1, 'term2_search_session', { query: 'q' }));
    await expect.poll(() => client.answers.length).toBe(1);
    const text = client.answers[0]!['text'] as string;
    expect(text.length).toBeLessThanOrEqual(16_384);
    expect(JSON.parse(text)).toMatchObject({ total: 5, results: [{ index: 0 }] });
  });
});
