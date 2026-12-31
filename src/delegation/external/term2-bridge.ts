/**
 * Term2's end of the bridge an external agent reaches from inside its contained run (docs/plans/subagents/
 * acp-external-agents.md §6 Phase 4): the MCP server the agent spawns (term2-mcp-bridge.mjs) writes each tool call as
 * one line to the `in` FIFO, and this module answers on `out`. Both live in the run's private directory
 * (`<state>/runs/<id>/bridge/`), which is outside every writable root and unreadable to every other run; srt's
 * seccomp filter refuses Unix sockets inside the sandbox (E13), so the channel is a FIFO pair rather than a socket.
 *
 * Every line must carry the run's secret, which reaches the MCP server in its environment only. The bridge widens
 * nothing: progress is shown, and the search reads only what the session's `ExternalBridgeHost` allows (what a person
 * typed into the parent conversation and the parent model's replies, session/external/parent-search.ts).
 *
 * Anything in the sandbox can open the calls FIFO, without the secret, so what it writes must cost Term2 next to
 * nothing. Guards (guard-design):
 * - A line must start with the protocol's exact framing and the run's secret (`{"v":1,"secret":"<hex>",`, which is
 *   how term2-mcp-bridge.mjs serialises every call), compared in constant time before anything is parsed; an empty
 *   line or a stranger's line is refused with no other work.
 * - Input is handled in turns of TURN_BUDGET work units (one per line or chunk, one more per KiB handed to the
 *   parser), with the stream paused between turns and resumed on `setImmediate`, so whatever the lines hold, bridge
 *   input never holds the event loop for more than a turn (a newline flood held it for 11 s before).
 * - A line over 64 KiB is discarded as it arrives, in constant memory, up to its newline (calls are a few hundred
 *   bytes).
 * - Past REFUSED_LINES refused lines or REFUSED_BYTES refused bytes in a run, the bridge is closed for that run and
 *   logged once: the agent's own server never sends a refused line, so that much is abuse. The run continues
 *   without the bridge; the agent's calls fail with "Term2 closed the bridge".
 * - Calls are admitted at 5 per second with bursts of 20 (a refused call is answered "rate limited"); an answer is
 *   at most 16 KiB; answers stop being queued while more than 256 KiB wait unread, so a client that never reads
 *   cannot grow Term2's memory.
 */
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, mkdirSync, openSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExternalBridgeHost } from '../../session/external/external-agent-port.js';

const MAX_LINE = 65_536;
const MAX_ANSWER = 16_384;
const MAX_UNREAD = 262_144;
const RATE_PER_SECOND = 5;
const BURST = 20;
const OPEN = constants.O_RDWR | constants.O_NONBLOCK;
const TURN_BUDGET = 256;
const REFUSED_LINES = 1_000;
const REFUSED_BYTES = 4 * 1024 * 1024;

/** The MCP server as ACP's `session/new` names a stdio server; agy calls its tools `mcp_<name>_<tool>`. */
export type BridgeServer = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
};

/** A fresh server name for one run, `term2_<12 hex>`; the approval bridge approves calls to exactly this name. */
export function bridgeServerName(): string {
  return `term2_${randomBytes(6).toString('hex')}`;
}
export const BRIDGE_TOOLS = ['term2_report_progress', 'term2_search_session'] as const;
/** Each tool's input keys, as term2-mcp-bridge.mjs declares them. */
export const BRIDGE_TOOL_INPUTS: Readonly<Record<(typeof BRIDGE_TOOLS)[number], readonly string[]>> = {
  term2_report_progress: ['message'],
  term2_search_session: ['query', 'limit'],
};
/** The script the agent runs: plain JavaScript beside this module (copied into dist by scripts/build.mjs). */
export const BRIDGE_SCRIPT = fileURLToPath(new URL('./term2-mcp-bridge.mjs', import.meta.url));

export type Term2Bridge = { readonly server: BridgeServer; close(): void };

/** Create the FIFO pair in `runDirectory` and answer calls on it until `close()`. */
export async function openTerm2Bridge(options: {
  readonly runDirectory: string;
  /** The run's server name (`bridgeServerName`). */
  readonly name: string;
  readonly host: ExternalBridgeHost;
  readonly log?: (message: string, data?: Record<string, unknown>) => void;
  /** The abuse limits (defaults REFUSED_LINES, REFUSED_BYTES); a test raises them to watch the turns alone. */
  readonly refusedLimits?: { readonly lines: number; readonly bytes: number };
}): Promise<Term2Bridge> {
  const directory = path.join(options.runDirectory, 'bridge');
  mkdirSync(directory, { mode: 0o700 });
  const callsPath = path.join(directory, 'in');
  const answersPath = path.join(directory, 'out');
  await mkfifo(callsPath);
  await mkfifo(answersPath);
  // Read-write ends: opening never blocks, and neither pipe reads end-of-file while the agent's server comes and goes.
  const calls = new net.Socket({ fd: openSync(callsPath, OPEN), readable: true, writable: false });
  let answers: net.Socket;
  try {
    answers = new net.Socket({ fd: openSync(answersPath, OPEN), readable: false, writable: true });
  } catch (error) {
    calls.destroy();
    throw error;
  }
  calls.on('error', () => undefined);
  answers.on('error', () => undefined);
  const secret = randomBytes(32);
  const framing = Buffer.from(`{"v":1,"secret":"${secret.toString('hex')}",`);
  const limits = options.refusedLimits ?? { lines: REFUSED_LINES, bytes: REFUSED_BYTES };
  let tokens = BURST;
  let refilled = Date.now();
  let refusedLines = 0;
  let refusedBytes = 0;
  let closed = false;
  const close = (): void => {
    closed = true;
    calls.destroy();
    answers.destroy();
  };
  const answer = (body: Record<string, unknown>): void => {
    if (answers.destroyed || answers.writableLength > MAX_UNREAD) return;
    answers.write(`${JSON.stringify(body)}\n`);
  };
  const refuse = (lines: number, bytes: number): void => {
    // No answer, so a stranger learns nothing; the first refusal and the closing are logged, once each per run.
    if (!refusedLines && lines) options.log?.('Term2 bridge refused a line', { bytes });
    refusedLines += lines;
    refusedBytes += bytes;
    if (closed || (refusedLines <= limits.lines && refusedBytes <= limits.bytes)) return;
    options.log?.('Term2 bridge closed for this run after refused input', { refusedLines, refusedBytes });
    close();
  };
  const onLine = (line: Buffer): void => {
    if (line.length < framing.length || !timingSafeEqual(line.subarray(0, framing.length), framing))
      return refuse(1, line.length);
    const call = parseCall(line.toString('utf8'), secret);
    if (!call) return refuse(1, line.length);
    const now = Date.now();
    tokens = Math.min(BURST, tokens + ((now - refilled) / 1000) * RATE_PER_SECOND);
    refilled = now;
    if (tokens < 1) return answer({ id: call.id, ok: false, error: 'rate limited; wait before calling again' });
    tokens -= 1;
    try {
      answer({ id: call.id, ok: true, text: run(call, options.host) });
    } catch (error) {
      answer({ id: call.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const reader = lineReader(framing.length, MAX_LINE, {
    closed: () => closed,
    line: (line) => {
      // Nothing a line does may reach the process: an exception here would be an uncaught one in Term2.
      try {
        onLine(line);
      } catch (error) {
        options.log?.('Term2 bridge failed on a line', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    dropped: (bytes, started) => refuse(started ? 1 : 0, bytes),
  });
  let scheduled = false;
  const turn = (): void => {
    scheduled = false;
    if (closed) return;
    let more: boolean;
    try {
      more = reader.drain(TURN_BUDGET);
    } catch {
      return close();
    }
    if (closed) return;
    if (more) schedule();
    else calls.resume();
  };
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(turn);
  };
  calls.on('data', (chunk: Buffer) => {
    calls.pause();
    reader.push(chunk);
    schedule();
  });
  return {
    server: {
      name: options.name,
      command: process.execPath,
      args: [BRIDGE_SCRIPT],
      env: [
        { name: 'TERM2_BRIDGE_IN', value: callsPath },
        { name: 'TERM2_BRIDGE_OUT', value: answersPath },
        { name: 'TERM2_BRIDGE_SECRET', value: secret.toString('hex') },
      ],
    },
    close,
  };
}

type Call = {
  readonly id: number;
  readonly tool: (typeof BRIDGE_TOOLS)[number];
  readonly args: Record<string, unknown>;
};

/** A line that is exactly a call of the protocol with this run's secret; anything else is undefined. */
function parseCall(line: string, secret: Buffer): Call | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { v, secret: given, id, tool, args } = value as Record<string, unknown>;
  if (v !== 1 || typeof given !== 'string' || !/^[0-9a-f]{64}$/.test(given)) return undefined;
  if (!timingSafeEqual(Buffer.from(given, 'hex'), secret)) return undefined;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return undefined;
  if (!BRIDGE_TOOLS.includes(tool as Call['tool'])) return undefined;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  return { id, tool: tool as Call['tool'], args: args as Record<string, unknown> };
}

/**
 * Newline-delimited input handled in bounded turns. `drain(budget)` handles lines until `budget` work units are spent
 * (one per line or chunk, one more per KiB of a line handed on) and reports whether input is left. It never holds
 * more than `max` bytes of a line: a line that passes `max` before its newline is reported to `dropped` (with
 * `started` true once per line) and discarded up to its newline. Held pieces are copied, so none pins a larger chunk.
 */
function lineReader(
  min: number,
  max: number,
  sink: { closed(): boolean; line(line: Buffer): void; dropped(bytes: number, started: boolean): void },
): { push(chunk: Buffer): void; drain(budget: number): boolean } {
  const pending: Buffer[] = [];
  let offset = 0;
  let held: Buffer[] = [];
  let length = 0;
  let discarding = false;
  return {
    push: (chunk) => void pending.push(chunk),
    drain(budget) {
      // Closing the FIFO does not discard the rest of an already buffered chunk.
      while (pending.length && budget > 0 && !sink.closed()) {
        const chunk = pending[0]!;
        const start = offset;
        const end = chunk.indexOf(0x0a, start);
        offset = end + 1;
        if (end === -1 || offset === chunk.length) {
          pending.shift();
          offset = 0;
        }
        // Charge even an empty line against the turn, but don't allocate Buffer views
        // or arrays for a flood of lines too short to contain the protocol framing.
        if (end !== -1 && !discarding && length === 0 && end - start < min) {
          sink.dropped(end - start, true);
          budget -= 1;
          continue;
        }
        const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
        if (discarding) sink.dropped(piece.length, false);
        else if (length + piece.length > max) {
          sink.dropped(length + piece.length, true);
          held = [];
          length = 0;
          discarding = true;
        }
        if (end === -1) {
          if (!discarding && piece.length) {
            held.push(Buffer.from(piece));
            length += piece.length;
          }
          budget -= 1;
          continue;
        }
        const line = discarding ? undefined : held.length ? Buffer.concat([...held, piece]) : piece;
        held = [];
        length = 0;
        discarding = false;
        budget -= 1 + (line ? line.length >> 10 : 0);
        if (line) sink.line(line);
      }
      return pending.length > 0;
    },
  };
}

function run(call: Call, host: ExternalBridgeHost): string {
  if (call.tool === 'term2_report_progress') {
    const message = call.args['message'];
    if (typeof message !== 'string' || !message.trim()) throw new Error('message must be a non-empty string');
    host.progress(message);
    return 'Shown.';
  }
  const query = call.args['query'];
  const limit = call.args['limit'];
  if (typeof query !== 'string' || !query.trim()) throw new Error('query must be a non-empty string');
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit)))
    throw new Error('limit must be an integer');
  const found = host.searchSession(query, (limit as number | undefined) ?? 5);
  // Fit the answer: drop the weakest results until it is small enough.
  const results = [...found.results];
  for (;;) {
    const text = JSON.stringify({ results, total: found.total });
    if (text.length <= MAX_ANSWER || !results.length) return text.slice(0, MAX_ANSWER);
    results.pop();
  }
}

function mkfifo(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('mkfifo', ['-m', '600', target], { timeout: 10_000 }, (error, _stdout, stderr) =>
      error ? reject(new Error(`mkfifo failed: ${(stderr || error.message).trim()}`)) : resolve(),
    );
  });
}
