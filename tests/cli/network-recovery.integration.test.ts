import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { integrationCliPath } from '../helpers/integration-cli.js';
import { createWorld, removeWorld, runCli, writeWorldSettings } from '../helpers/loopback-chat-world.js';

/**
 * Network hiccups on the provider stream, through the built CLI (headless, --json) against a loopback
 * chat-completions server that misbehaves on purpose. Each scenario breaks the stream the way a real
 * network or gateway does once the response has started (a socket reset, a stall, an in-band error
 * frame, a garbled frame), then answers normally, and requires the turn to finish with the retried
 * answer and every tool call executed exactly once.
 *
 * Before these were recoverable, each ended the whole turn: a reset or stall after the first streamed
 * character, reasoning delta or tool-argument fragment counted as committed output, and in-band
 * `overloaded` frames and malformed frames were not retryable at all. A clean close at the same point
 * was already rolled back and retried; these now take the same path.
 */

type Step = {
  readonly deltas?: readonly string[];
  readonly reasoning?: string;
  readonly call?: { readonly tool: string; readonly args: Record<string, unknown> };
  /** Send this many frames, then reset the socket. */
  readonly resetAfter?: number;
  /** Send this many frames, then go silent with the socket open. */
  readonly stallAfter?: number;
  /** Send this many frames, then an in-band `overloaded` error frame. */
  readonly errorAfter?: number;
  /** Send a frame that is not JSON before frame `garbageAt`. */
  readonly garbageAt?: number;
};

const frame = (n: number, delta: unknown, finish?: string) =>
  `data: ${JSON.stringify({
    id: `c${n}`,
    choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
  })}\n\n`;

function frames(step: Step, n: number): string[] {
  const out: string[] = [];
  if (step.reasoning) out.push(frame(n, { role: 'assistant', reasoning_content: step.reasoning }));
  for (const text of step.deltas ?? []) out.push(frame(n, { role: 'assistant', content: text }));
  if (step.call) {
    const args = JSON.stringify(step.call.args);
    // Two argument fragments, so a reset can land between them.
    out.push(
      frame(n, {
        tool_calls: [
          {
            index: 0,
            id: `call_${n}`,
            type: 'function',
            function: { name: step.call.tool, arguments: args.slice(0, 8) },
          },
        ],
      }),
      frame(n, { tool_calls: [{ index: 0, function: { arguments: args.slice(8) } }] }),
    );
  }
  out.push(frame(n, {}, step.call ? 'tool_calls' : 'stop'), 'data: [DONE]\n\n');
  return out;
}

/** Agent request n answers with `plan[n - 1]`, or `after` once the plan runs out. */
async function startFaultyProvider(plan: readonly Step[], after: Step = { deltas: ['DONE'] }) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    req.resume();
    req.on('end', async () => {
      const n = ++requests;
      const step = plan[n - 1] ?? after;
      const all = frames(step, n);
      const cut = step.resetAfter ?? step.stallAfter ?? step.errorAfter ?? all.length;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < all.length; i++) {
        if (i === cut) {
          if (step.resetAfter !== undefined) {
            // sleep-ok: a reset discards bytes the client has not read yet, so this window lets the CLI read
            // the frames already written; loopback delivery takes well under a millisecond, and a slow read
            // only turns the scenario into the (also recovered) no-output case, never a false pass.
            await new Promise((resolve) => setTimeout(resolve, 50));
            req.socket.destroy();
            return;
          }
          if (step.stallAfter !== undefined) return;
          const error = { message: 'Overloaded', type: 'overloaded_error', code: 'overloaded' };
          res.end(`data: ${JSON.stringify({ error })}\n\n`);
          return;
        }
        if (step.garbageAt === i) res.write('data: {"id": not json\n\n');
        res.write(all[i]);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

type Event = { type: string; finalText?: string; message?: string; toolName?: string };

async function run(
  plan: readonly Step[],
  options: { after?: Step; agent?: Record<string, unknown>; plain?: boolean } = {},
) {
  const world = createWorld('term2-net');
  const provider = await startFaultyProvider(plan, options.after);
  try {
    writeWorldSettings(world, provider.baseUrl, {
      sandbox: { enabled: false },
      agent: { retryAttempts: 2, ...options.agent },
    });
    const args = [...(options.plain ? [] : ['--json']), '--approval-mode', 'always', 'go'];
    const result = await runCli(world, integrationCliPath(), args);
    const events: Event[] = options.plain
      ? []
      : result.stdout
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line) as Event);
    return {
      ...result,
      requests: provider.requests(),
      finalText: events.find((event) => event.type === 'completed')?.finalText,
      error: events.find((event) => event.type === 'error')?.message,
      toolStarts: events.filter((event) => event.type === 'tool_started').length,
      report: `exit ${result.status}\nstdout:\n${result.stdout.slice(-3000)}\nstderr:\n${result.stderr.slice(-2000)}`,
    };
  } finally {
    await provider.close();
    removeWorld(world);
  }
}

const write = { tool: 'create_file', args: { path: 'note.txt', content: 'hello\n' } };

describe.concurrent('provider stream faults after output', () => {
  it('a reset after streamed text retries and keeps only the retried answer', async () => {
    const r = await run([{ deltas: ['Hello ', 'wor', 'ld'], resetAfter: 2 }, { deltas: ['Hello world'] }]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Hello world');
    expect(r.requests, r.report).toBe(2);
  });

  it('a reset after reasoning only retries', async () => {
    const r = await run([{ reasoning: 'thinking', deltas: ['Hi'], resetAfter: 1 }, { deltas: ['Hi there'] }]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Hi there');
  });

  it('a reset inside a tool call retries, and the call runs once', async () => {
    const r = await run([{ call: write, resetAfter: 1 }, { call: write }, { deltas: ['Wrote it.'] }]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Wrote it.');
    expect(r.toolStarts, r.report).toBe(1);
  });

  it('a reset in the continuation after a tool retries without running the tool again', async () => {
    const r = await run([{ call: write }, { deltas: ['All ', 'do', 'ne'], resetAfter: 2 }, { deltas: ['All done.'] }]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('All done.');
    expect(r.toolStarts, r.report).toBe(1);
    expect(r.requests, r.report).toBe(3);
  });

  it('a stalled stream retries after the idle window', async () => {
    const r = await run([{ deltas: ['Hel', 'lo'], stallAfter: 1 }, { deltas: ['Hello'] }], {
      agent: { maxModelStreamIdleMs: 1000 },
    });
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Hello');
  });

  it('a stream that stalls again on its retry fails instead of waiting out every retry', async () => {
    const r = await run([], { after: { stallAfter: 0 }, agent: { maxModelStreamIdleMs: 1000 } });
    expect(r.status, r.report).not.toBe(0);
    expect(r.requests, r.report).toBe(2);
    expect(r.error, r.report).toMatch(/^Model request stalled/);
  });

  it('an in-band overloaded error frame retries, before or after output', async () => {
    const r = await run([
      { deltas: ['x'], errorAfter: 0 },
      { deltas: ['Partial '], errorAfter: 1 },
      { deltas: ['Recovered'] },
    ]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Recovered');
    expect(r.requests, r.report).toBe(3);
  });

  it('a malformed frame retries', async () => {
    const r = await run([{ deltas: ['Hel', 'lo'], garbageAt: 1 }, { deltas: ['Hello'] }]);
    expect(r.status, r.report).toBe(0);
    expect(r.finalText, r.report).toBe('Hello');
  });

  it('a stream that keeps resetting fails after the configured retries, saying what happened', async () => {
    const r = await run([], { after: { deltas: ['Hel', 'lo'], resetAfter: 1 } });
    expect(r.status, r.report).not.toBe(0);
    expect(r.requests, r.report).toBe(3);
    expect(r.error, r.report).toMatch(/^The connection to the model provider dropped while the response was streaming/);
  });

  it('plain output ends the abandoned partial line and reports the restart on stderr', async () => {
    const r = await run([{ deltas: ['Hello ', 'wor', 'ld'], resetAfter: 2 }, { deltas: ['Hello world'] }], {
      plain: true,
    });
    expect(r.status, r.report).toBe(0);
    expect(r.stdout.split('\n').filter(Boolean), r.report).toEqual(['Hello wor', 'Hello world']);
    expect(r.stderr, r.report).toContain('[retry] The response was interrupted');
  });
});
