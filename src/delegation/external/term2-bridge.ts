/**
 * Term2's end of the bridge an external agent reaches from inside its contained run (docs/plans/subagents/
 * acp-external-agents.md §6 Phase 4): the MCP server the agent spawns (term2-mcp-bridge.mjs) writes each tool call as
 * one line to the `in` FIFO, and this module answers on `out`. Both live in the run's private directory
 * (`<state>/runs/<id>/bridge/`), which is outside every writable root and unreadable to every other run; srt's
 * seccomp filter refuses Unix sockets inside the sandbox (E13), so the channel is a FIFO pair rather than a socket.
 *
 * Every line must carry the run's secret, which reaches the MCP server in its environment only. The bridge widens
 * nothing: progress is shown, and the search reads only what the session's `ExternalBridgeHost` allows (the parent
 * conversation's user and assistant messages, session/external/parent-search.ts).
 *
 * Guards (guard-design): a line over 64 KiB is discarded (calls are a few hundred bytes); calls are admitted at 5 per
 * second with bursts of 20, enough for any agent's use and small enough that a flood costs nothing (a refused call is
 * answered "rate limited"); an answer is at most 16 KiB; answers stop being queued while more than 256 KiB wait
 * unread, so a client that never reads cannot grow Term2's memory. Each ends only the call it guards.
 */
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, mkdirSync, openSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ExternalBridgeHost } from '../../session/external/external-agent-port.js';

const MAX_LINE = 65_536;
const MAX_ANSWER = 16_384;
const MAX_UNREAD = 262_144;
const RATE_PER_SECOND = 5;
const BURST = 20;
const OPEN = constants.O_RDWR | constants.O_NONBLOCK;

/** The MCP server as ACP's `session/new` names a stdio server; agy calls its tools `mcp_term2_<tool>`. */
export type BridgeServer = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
};

export const BRIDGE_SERVER_NAME = 'term2';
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
  readonly host: ExternalBridgeHost;
  readonly log?: (message: string, data?: Record<string, unknown>) => void;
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
  let tokens = BURST;
  let refilled = Date.now();
  let refusedLines = 0;
  const answer = (body: Record<string, unknown>): void => {
    if (answers.destroyed || answers.writableLength > MAX_UNREAD) return;
    answers.write(`${JSON.stringify(body)}\n`);
  };
  const lines = readline.createInterface({ input: calls, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const call = parseCall(line, secret);
    if (!call) {
      // Unauthenticated or malformed: no answer, so a stranger learns nothing; logged once per run.
      if ((refusedLines += 1) === 1) options.log?.('Term2 bridge refused a line', { bytes: line.length });
      return;
    }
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
  });
  return {
    server: {
      name: BRIDGE_SERVER_NAME,
      command: process.execPath,
      args: [BRIDGE_SCRIPT],
      env: [
        { name: 'TERM2_BRIDGE_IN', value: callsPath },
        { name: 'TERM2_BRIDGE_OUT', value: answersPath },
        { name: 'TERM2_BRIDGE_SECRET', value: secret.toString('hex') },
      ],
    },
    close() {
      lines.close();
      calls.destroy();
      answers.destroy();
    },
  };
}

type Call = {
  readonly id: number;
  readonly tool: (typeof BRIDGE_TOOLS)[number];
  readonly args: Record<string, unknown>;
};

/** A line that is exactly a call of the protocol with this run's secret; anything else is undefined. */
function parseCall(line: string, secret: Buffer): Call | undefined {
  if (line.length > MAX_LINE) return undefined;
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
