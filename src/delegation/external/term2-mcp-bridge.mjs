#!/usr/bin/env node
/* global process, setTimeout, clearTimeout, Buffer */
/**
 * The Term2 bridge's MCP server (docs/plans/subagents/acp-external-agents.md §6 Phase 4). An external agent (agy)
 * spawns it inside its contained run, from the `mcpServers` entry of `session/new`, and calls its tools over stdio.
 * Each call goes to Term2 as one line on a FIFO pair in the run's private directory; Term2 answers on the other
 * (term2-bridge.ts). A Unix socket cannot be used: srt's seccomp filter refuses every `socket(AF_UNIX)` inside the
 * sandbox and ignores `allowUnixSockets` on Linux (E13), while a FIFO is opened as a file.
 *
 * It holds no authority of its own: Term2 checks the per-run secret on every line and decides what each tool may read
 * or show. Plain JavaScript with Node built-ins only, so the sandbox runs it without a loader or `node_modules`.
 *
 * Environment (never argv, which any process can read): TERM2_BRIDGE_IN (calls to Term2), TERM2_BRIDGE_OUT
 * (answers), TERM2_BRIDGE_SECRET. Guards: anything in the sandbox can write the answers FIFO, so a line over 64 KiB
 * is dropped as it arrives, in constant memory, and a line that does not start as Term2's answers do is skipped
 * before parsing; a call Term2 does not answer within 30 s fails with that reason (Term2 answers from memory, in
 * milliseconds). Once Term2 has closed the bridge for the run (on abuse of its FIFO), every call fails at once.
 */
import fs from 'node:fs';
import net from 'node:net';

const IN = process.env.TERM2_BRIDGE_IN;
const OUT = process.env.TERM2_BRIDGE_OUT;
const SECRET = process.env.TERM2_BRIDGE_SECRET;
delete process.env.TERM2_BRIDGE_SECRET;
const MAX_LINE = 65_536;
const CALL_TIMEOUT_MS = 30_000;

const TOOLS = [
  {
    name: 'term2_report_progress',
    description:
      'Show a short progress line to the person who delegated this task through Term2. Use it at milestones of a long task, not for every step.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'One line, at most 500 characters.' } },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'term2_search_session',
    description:
      'Search the Term2 conversation that delegated this task (what the person typed and the assistant replied) for whitespace-separated terms, any of which may match. Read-only. Use it when the task refers to something said earlier in that conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Distinctive words to look for.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Most results to return (default 5).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
];

/** A newline splitter holding at most `max` bytes; a longer line is discarded up to its newline (term2-bridge.ts). */
function splitLines(max, onLine) {
  let held = [];
  let length = 0;
  let discarding = false;
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(0x0a, start); ; end = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (!discarding && length + piece.length > max) {
        held = [];
        length = 0;
        discarding = true;
      }
      if (end === -1) {
        if (!discarding && piece.length) {
          held.push(Buffer.from(piece));
          length += piece.length;
        }
        return;
      }
      const line = discarding ? undefined : Buffer.concat([...held, piece]).toString('utf8');
      held = [];
      length = 0;
      discarding = false;
      start = end + 1;
      if (line !== undefined) onLine(line);
    }
  };
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pending = new Map();
let nextId = 0;
let channel;
// Set once Term2 has closed the bridge for this run (it does so on abuse of the FIFO): every call fails at once.
let closed;

function fail(reason) {
  closed ??= reason;
  for (const [id, waiting] of pending) {
    pending.delete(id);
    waiting({ ok: false, error: closed });
  }
}

/** The FIFO pair, opened on the first call; Term2 holds both ends open, so neither open blocks. */
function open() {
  if (channel) return channel;
  const writer = new net.Socket({
    fd: fs.openSync(IN, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK),
    readable: false,
    writable: true,
  });
  const reader = new net.Socket({
    fd: fs.openSync(OUT, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK),
    readable: true,
    writable: false,
  });
  // EPIPE on a write, or end of the answers: Term2 no longer reads this run's bridge.
  const gone = () => fail('Term2 closed the bridge for this run');
  writer.on('error', gone);
  reader.on('error', gone);
  reader.on('end', gone);
  const split = splitLines(MAX_LINE, (line) => {
    // Term2 writes every answer as `{"id":…`; anything else is skipped before it is parsed.
    if (!line.startsWith('{"id":')) return;
    let answer;
    try {
      answer = JSON.parse(line);
    } catch {
      return;
    }
    // An answer for another call (another reader of the same pipe, or one that timed out) is not ours.
    const waiting = pending.get(answer?.id);
    if (!waiting) return;
    pending.delete(answer.id);
    waiting(answer);
  });
  reader.on('data', split);
  writer.unref();
  reader.unref();
  channel = { writer };
  return channel;
}

function callTerm2(tool, args) {
  return new Promise((resolve) => {
    let line;
    const id = (nextId += 1);
    try {
      line = `${JSON.stringify({ v: 1, secret: SECRET, id, tool, args })}\n`;
      if (!IN || !OUT || !SECRET) throw new Error('the Term2 bridge is not configured');
      if (closed) throw new Error(closed);
      if (line.length > MAX_LINE) throw new Error('the call is too large');
      open().writer.write(line);
    } catch (error) {
      resolve({ ok: false, error: `Term2 is not reachable: ${error.message ?? error}` });
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'Term2 did not answer within 30 s' });
    }, CALL_TIMEOUT_MS);
    pending.set(id, (answer) => {
      clearTimeout(timer);
      resolve(answer);
    });
  });
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize')
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'term2', version: '1' },
      },
    });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const name = params?.name;
    if (!TOOLS.some((tool) => tool.name === name))
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } });
    const answer = await callTerm2(name, params?.arguments ?? {});
    const text = answer?.ok ? String(answer.text ?? '') : `Error: ${answer?.error ?? 'no answer'}`;
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: !answer?.ok } });
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (id !== undefined && id !== null)
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const input = splitLines(MAX_LINE, (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  void handle(message);
});
process.stdin.on('data', input);
process.stdin.on('end', () => process.exit(0));
