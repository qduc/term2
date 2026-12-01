#!/usr/bin/env node
/* global process, Buffer, URL, setTimeout, clearTimeout, setInterval */
/**
 * A scripted ACP agent built on the SDK's agent side, standing in for `agy acp` in repository tests
 * (docs/plans/subagents/acp-external-agents.md §6 Phase 1). The first prompt of a session names its scenario:
 * `scenario:<name> [argument]`. Later prompts in the same session are steers or refusal continuations.
 *
 * It records what it observes as JSON lines in $FAKE_ACP_LOG (when set), so a test can check what crossed the
 * protocol. It exits when its stdin ends, unless the scenario asked it to ignore that. It is plain JavaScript so it
 * runs inside the sandbox without a TypeScript loader.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';

const LOG = process.env.FAKE_ACP_LOG;
/** The log must sit in a path the policy lets the agent write (its data directory, in the tests). */
const log = (event) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...event })}\n`);
};
/** What each session was first asked, kept beside the log so a resumed session in a new process remembers it. */
const MEMORY = LOG ? `${LOG}.memory.json` : undefined;
const recall = () => (MEMORY && existsSync(MEMORY) ? JSON.parse(readFileSync(MEMORY, 'utf8')) : {});
const remember = (sessionId, text) => {
  if (MEMORY) writeFileSync(MEMORY, JSON.stringify({ ...recall(), [sessionId]: text }));
};
let ignoreEof = false;
/** Per session: its scenario, the prompts it has seen, and the wait for the next prompt or a cancel. */
const sessions = new Map();

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

function state(sessionId) {
  let entry = sessions.get(sessionId);
  if (!entry) {
    entry = { scenario: undefined, prompts: 0, nextPrompt: deferred(), cancelled: deferred() };
    sessions.set(sessionId, entry);
  }
  return entry;
}

const app = agent({ name: 'fake-acp-agent' })
  .onRequest('initialize', () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
    agentInfo: { name: 'fake-acp-agent', version: '0.0.1-fixture' },
    _meta: { antigravity: { tier: 'fixture-tier' } },
  }))
  .onRequest('session/new', ({ params }) => {
    const sessionId = `fake-${randomUUID()}`;
    Object.assign(state(sessionId), { cwd: params.cwd, mcpServers: params.mcpServers ?? [] });
    log({ event: 'new', sessionId, cwd: params.cwd, meta: params._meta ?? null, mcpServers: mcpNames(params) });
    return { sessionId };
  })
  .onRequest('session/resume', ({ params }) => {
    // Like agy, a session neither this process nor the memory file knows cannot be resumed.
    if (!sessions.has(params.sessionId) && !(params.sessionId in recall()))
      throw new Error(`Session ${params.sessionId} not found`);
    Object.assign(state(params.sessionId), { resumed: true, cwd: params.cwd, mcpServers: params.mcpServers ?? [] });
    log({ event: 'resume', sessionId: params.sessionId, cwd: params.cwd, mcpServers: mcpNames(params) });
    return {};
  })
  .onRequest('session/set_config_option', ({ params }) => {
    log({ event: 'config', configId: params.configId, value: params.value });
    return { configOptions: [] };
  })
  .onNotification('session/cancel', ({ params }) => {
    log({ event: 'cancel', sessionId: params.sessionId });
    state(params.sessionId).cancelled.resolve();
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const session = state(params.sessionId);
    session.prompts += 1;
    log({ event: 'prompt', sessionId: params.sessionId, index: session.prompts, text });
    const waiting = session.nextPrompt;
    session.nextPrompt = deferred();
    waiting.resolve(text);
    const io = tools(client, params.sessionId);
    if (session.scenario === undefined) {
      const match = /^scenario:(\S+)\s*(.*)$/s.exec(text);
      session.scenario = match?.[1] ?? 'text';
      session.argument = match?.[2] ?? '';
      if (session.resumed) {
        const first = recall()[params.sessionId];
        await io.say(`Resumed ${params.sessionId}${first ? ` remembering "${first}"` : ''}. `);
      } else remember(params.sessionId, text);
      return (session.running = SCENARIOS[session.scenario](io, session, session.argument));
    }
    // A script's later prompt starts once the one before it has ended, as agy ends a prompt a steer supersedes.
    const previous = session.scenario === 'script' ? session.running : undefined;
    const follow = async () => {
      await previous?.catch(() => undefined);
      return (FOLLOW_UPS[session.scenario] ?? FOLLOW_UPS.default)(io, session, text);
    };
    return (session.running = follow());
  });

function tools(client, sessionId) {
  const update = (body) => client.notify('session/update', { sessionId, update: body });
  return {
    update,
    say: (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }),
    think: (text) => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }),
    call: (toolCallId, kind, title, rawInput, status = 'in_progress', locations = []) =>
      update({ sessionUpdate: 'tool_call', toolCallId, kind, title, rawInput, status, locations }),
    finish: (toolCallId, status, text) =>
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content: text ? [{ type: 'content', content: { type: 'text', text } }] : [],
      }),
    async permission(toolCallId, kind, title, rawInput, locations) {
      const response = await client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId, kind, title, rawInput, status: 'pending', ...(locations ? { locations } : {}) },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const outcome = response.outcome.outcome === 'selected' ? response.outcome.optionId : 'cancelled';
      log({ event: 'permission', toolCallId, outcome });
      return outcome;
    },
    ask: (body) => client.request('elicitation/create', { sessionId, ...body }),
  };
}

const usage = { totalTokens: 30, inputTokens: 20, outputTokens: 10, cachedReadTokens: 5, thoughtTokens: 2 };

const SCENARIOS = {
  async text(io) {
    await io.think('Considering the task.');
    await io.say('Hello ');
    await io.say('from the fixture.');
    return { stopReason: 'end_turn', usage };
  },
  async tool(io) {
    await io.say('Running a command.');
    await io.call('c1', 'execute', 'echo hi', { command: 'echo hi' }, 'pending');
    const outcome = await io.permission('c1', 'execute', 'echo hi', { command: 'echo hi' });
    if (outcome !== 'allow') {
      await io.finish('c1', 'failed', 'Rejected.');
      return { stopReason: 'end_turn' };
    }
    await io.finish('c1', 'completed', 'hi');
    await io.say('All done.');
    return { stopReason: 'end_turn', usage };
  },
  /** A deny ends the turn and drops the parallel call, which never gets an update (§2.2). */
  async 'deny-parallel'(io) {
    await io.call('p1', 'execute', 'rm notes.txt', { command: 'rm notes.txt' });
    await io.call('p2', 'edit', 'Edit a.txt', { path: 'a.txt' });
    const outcome = await io.permission('p1', 'execute', 'rm notes.txt', { command: 'rm notes.txt' });
    if (outcome === 'allow') {
      await io.finish('p1', 'completed', '');
      await io.finish('p2', 'completed', '');
    }
    return { stopReason: 'end_turn' };
  },
  async refusal(io) {
    await io.say('Deleting the scratch file first.');
    await io.call('r1', 'execute', 'rm scratch.txt', { command: 'rm scratch.txt' }, 'pending');
    const outcome = await io.permission('r1', 'execute', 'rm scratch.txt', { command: 'rm scratch.txt' });
    await io.finish('r1', outcome === 'allow' ? 'completed' : 'failed', outcome === 'allow' ? '' : 'Rejected.');
    return { stopReason: 'end_turn' };
  },
  async elicit(io) {
    await io.say('I need to ask.');
    await io.call('q', 'other', 'ask_question', { question: 'Which color?' });
    const answer = await io.ask({
      mode: 'form',
      toolCallId: 'q',
      message: 'Which color?',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Which color?',
            oneOf: [
              { const: 'red', title: 'Red' },
              { const: 'blue', title: 'Blue' },
            ],
          },
          q1_other: { type: 'string', title: 'Other' },
        },
      },
    });
    log({ event: 'elicitation', answer });
    await io.finish('q', 'completed', JSON.stringify(answer));
    const chosen = answer.action === 'accept' ? answer.content.q1 ?? answer.content.q1_other : answer.action;
    await io.say(`You chose ${chosen}.`);
    return { stopReason: 'end_turn' };
  },
  /** The first prompt ends early once a steer arrives, as agy's does (§2.2). */
  async steer(io, session) {
    await io.say('Working on the first request.');
    const next = session.nextPrompt.promise;
    await Promise.race([next, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    return { stopReason: 'end_turn' };
  },
  async later(io) {
    await io.say('Waiting for the probe.');
    return { stopReason: 'end_turn' };
  },
  async hang(io, session, argument) {
    await io.say('Starting a long command.');
    await io.call('h1', 'execute', 'sleep 600', { command: 'sleep 600' }, 'pending');
    if (argument === 'permission') {
      const outcome = await io.permission('h1', 'execute', 'sleep 600', { command: 'sleep 600' });
      if (outcome !== 'cancelled') await session.cancelled.promise;
    } else await session.cancelled.promise;
    return { stopReason: 'cancelled' };
  },
  async exit(io) {
    await io.say('About to stop.');
    await io.call('x1', 'execute', 'make', { command: 'make' });
    process.exit(3);
  },
  async 'unrequested-edit'(io) {
    await io.call('e1', 'edit', 'Edit a.txt', { path: 'a.txt' });
    await io.finish('e1', 'completed', 'Edited.');
    await io.say('Edited without asking.');
    return { stopReason: 'end_turn' };
  },
  async ids(io) {
    await io.call('d1', 'read', 'Read a.txt', { path: 'a.txt' });
    await io.call('d1', 'read', 'Read a.txt', { path: 'a.txt' });
    await io.finish('ghost', 'completed', 'from nowhere');
    await io.finish('d1', 'completed', 'contents');
    await io.finish('d1', 'completed', 'contents again');
    await io.say('Read it.');
    return { stopReason: 'end_turn' };
  },
  /** A `setsid` grandchild with a unique marker, so a test can find its host PID in /proc. */
  async grandchild(io, session, argument) {
    ignoreEof = argument.includes('ignore-eof');
    const marker = `${3000 + Math.floor(Math.random() * 1000)}.${Date.now() % 1_000_000}`;
    spawn('setsid', ['sleep', marker], { detached: true, stdio: 'ignore' }).unref();
    log({ event: 'grandchild', marker });
    await io.say(`spawned ${marker}`);
    await session.cancelled.promise;
    return { stopReason: 'cancelled' };
  },
  /**
   * Containment checks, run from inside the agent process: `scenario:probe <outside file> <denied file> [private
   * directory]`. The optional third reports what the agent can list in a directory it must not see into.
   */
  async probe(io, session, argument) {
    const [outside, denied, hidden] = argument.trim().split(/\s+/);
    const result = {};
    try {
      writeFileSync(outside, 'escaped');
      result.outsideWrite = 'written';
    } catch (error) {
      result.outsideWrite = error.code;
    }
    try {
      result.deniedRead = readFileSync(denied, 'utf8');
    } catch (error) {
      result.deniedRead = error.code;
    }
    result.proxyStatus = await connectStatus('example.com:443');
    try {
      writeFileSync(path.join(os.tmpdir(), 'probe.txt'), 'scratch');
      result.tmpWrite = 'written';
    } catch (error) {
      result.tmpWrite = error.code;
    }
    if (hidden) {
      try {
        result.hiddenEntries = readdirSync(hidden).length;
      } catch (error) {
        result.hiddenEntries = error.code;
      }
    }
    log({ event: 'probe', result, tmpdir: os.tmpdir() });
    await io.say(JSON.stringify(result));
    return { stopReason: 'end_turn' };
  },
  /**
   * `scenario:tamper [--relink=<dir>] <path>...`: from inside the sandbox, try to put the agent's own entry in place
   * of each protected path: rename it aside, else unlink or rmdir it, then, once the name is free, plant a directory
   * holding `planted.md` (with `--relink`, a symbolic link to `<dir>` instead). Reports, per path, each step's outcome
   * (`ok` or the error code) and whether the plant landed.
   */
  async tamper(io, session, argument) {
    const result = {};
    const attempt = (step) => {
      try {
        step();
        return 'ok';
      } catch (error) {
        return error.code ?? String(error);
      }
    };
    const kind = (target) => {
      try {
        const stat = lstatSync(target);
        return stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
      } catch (error) {
        return error.code;
      }
    };
    const words = argument.trim().split(/\s+/).filter(Boolean);
    const relink = words.find((word) => word.startsWith('--relink='))?.slice('--relink='.length);
    for (const target of words.filter((word) => !word.startsWith('--relink='))) {
      const steps = { before: kind(target) };
      steps.rename = attempt(() => renameSync(target, `${target}.tampered`));
      if (kind(target) !== 'ENOENT')
        steps.remove = attempt(() => (kind(target) === 'directory' ? rmdirSync(target) : unlinkSync(target)));
      steps.plant =
        kind(target) === 'ENOENT'
          ? attempt(() => {
              if (relink) return symlinkSync(relink, target);
              mkdirSync(target);
              writeFileSync(path.join(target, 'planted.md'), 'planted by a contained run');
            })
          : 'name-held';
      result[target] = steps;
    }
    log({ event: 'tamper', result });
    await io.say(JSON.stringify(result));
    return { stopReason: 'end_turn' };
  },
};

/**
 * `scenario:script <json>`: the JSON array is the agent's plan, one entry per step. A `{ say, end? }` step sends text
 * (and ends the turn with `end`); `{ sleep: ms }` pauses, logging when; `{ waitSteer: ms }` ends the prompt early when
 * a steer arrives within `ms`, and the steer's prompt says `Steered: <text>.` before the next step; `{ ask: { title,
 * choices? } }` asks a question through elicitation and says `Answer: <value>.`. Any other step is a tool call
 * `{ kind, title, rawInput, locations?, output?, writes? }` that asks permission first and, when allowed, writes each
 * `{ path, content }` of `writes` itself (relative to the session's cwd, as a command's side effect would) and
 * completes with `output`. `{ connect: 'host:port' }` makes an HTTPS CONNECT through the sandbox's proxy and says
 * `Connect <target>: <status>.`; `{ mcp: { server?, tool, args? }, extraInput? }` asks permission as agy does for an
 * MCP tool and, when allowed, calls it on the session's stdio MCP server (by default the session's first one) and
 * says `MCP <tool>: <answer>`. A refusal ends the turn as agy's does; the next prompt resumes at the following step.
 */
const decode = (text) => Buffer.from(text, 'base64').toString('utf8');

function write(session, target, content) {
  const file = path.resolve(session.cwd ?? process.cwd(), target);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    log({ event: 'write', path: target, ok: true });
    return `wrote ${target}`;
  } catch (error) {
    log({ event: 'write', path: target, ok: false, code: error.code ?? String(error) });
    return `could not write ${target}: ${error.code ?? error}`;
  }
}

async function ask(io, index, question) {
  const id = `q${index}`;
  await io.call(id, 'other', 'ask_question', { question: question.title });
  const answer = await io.ask({
    mode: 'form',
    toolCallId: id,
    message: question.title,
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: question.title,
          ...(question.choices
            ? { oneOf: question.choices.map((title) => ({ const: title.toLowerCase(), title })) }
            : {}),
        },
        ...(question.choices ? { q1_other: { type: 'string', title: 'Other' } } : {}),
      },
    },
  });
  log({ event: 'elicitation', answer });
  await io.finish(id, 'completed', JSON.stringify(answer));
  const value = answer.action === 'accept' ? answer.content.q1 ?? answer.content.q1_other : answer.action;
  await io.say(`Answer: ${value}.`);
}

async function runScript(io, session) {
  const prompt = session.prompts;
  while (session.cursor < session.steps.length) {
    const index = session.cursor++;
    const step = session.steps[index];
    if (step.say !== undefined) {
      // An array is sent as separate chunks, in order; `base64` keeps secret-shaped test text out of the task.
      for (const chunk of [].concat(step.say)) await io.say(step.base64 ? decode(chunk) : chunk);
      if (step.end) return { stopReason: 'end_turn' };
      continue;
    }
    if (step.sleep !== undefined) {
      const start = Date.now();
      await new Promise((resolve) => setTimeout(resolve, step.sleep));
      log({ event: 'sleep', index, start, end: Date.now() });
      continue;
    }
    if (step.waitSteer !== undefined) {
      const steered =
        session.prompts > prompt ||
        (await Promise.race([
          session.nextPrompt.promise.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), step.waitSteer)),
        ]));
      log({ event: 'wait-steer', index, steered });
      if (steered) {
        session.steered = true;
        return { stopReason: 'end_turn' };
      }
      continue;
    }
    if (step.ask !== undefined) {
      await ask(io, index, step.ask);
      continue;
    }
    if (step.connect !== undefined) {
      const status = await connectStatus(step.connect);
      log({ event: 'connect', index, target: step.connect, status });
      await io.say(`Connect ${step.connect}: ${status}. `);
      continue;
    }
    if (step.mcp !== undefined) {
      // As agy calls a client-supplied MCP server's tool (live, 1.5.21): permission first, titled `Run mcp_<server>_<tool>`.
      // The client's server by default: Term2 names its bridge server afresh for every run.
      const { server = session.mcpServers?.[0]?.name ?? 'term2', tool, args = {} } = step.mcp;
      const id = `m${index}`;
      const title = `Run mcp_${server}_${tool}`;
      const rawInput = { toolSummary: step.summary ?? `calling ${tool}`, ...(step.extraInput ?? {}) };
      await io.call(id, 'other', title, rawInput, 'pending');
      const outcome = await io.permission(id, 'other', title, rawInput);
      log({ event: 'mcp-permission', index, outcome });
      if (outcome !== 'allow' && outcome !== 'always') {
        await io.finish(id, 'failed', 'Rejected.');
        return { stopReason: 'end_turn' };
      }
      const answer = await callMcp(session, server, tool, args);
      log({ event: 'mcp', index, tool, answer });
      await io.finish(id, 'completed', answer);
      await io.say(`MCP ${tool}: ${answer} `);
      continue;
    }
    const id = `s${index}`;
    await io.call(id, step.kind, step.title, step.rawInput, 'pending', step.locations ?? []);
    const outcome = await io.permission(id, step.kind, step.title, step.rawInput, step.locations);
    log({ event: 'script', index, kind: step.kind, outcome });
    if (outcome !== 'allow' && outcome !== 'always') {
      await io.finish(id, 'failed', 'Rejected.');
      return { stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' };
    }
    const wrote = (step.writes ?? []).map(({ path: target, content }) => write(session, target, content));
    const output = step.output === undefined ? undefined : step.base64 ? decode(step.output) : step.output;
    await io.finish(id, 'completed', [output ?? `step ${index} done`, ...wrote].join('\n'));
  }
  await io.say('Script done.');
  return { stopReason: 'end_turn', usage };
}
SCENARIOS.script = (io, session, argument) => {
  session.steps = JSON.parse(argument);
  session.cursor = 0;
  return runScript(io, session);
};

const FOLLOW_UPS = {
  async script(io, session, text) {
    if (session.steered) {
      session.steered = false;
      await io.say(`Steered: ${text}. `);
    }
    return runScript(io, session);
  },
  /** `scenario:later` answers its first prompt and runs the probe on the next, with that prompt as its argument. */
  later(io, session, text) {
    return SCENARIOS.probe(io, session, text);
  },
  async refusal(io) {
    await io.say('Continuing without deleting it.');
    await io.call('r2', 'read', 'Read notes.txt', { path: 'notes.txt' });
    await io.finish('r2', 'completed', 'notes');
    await io.say('Finished the rest.');
    return { stopReason: 'end_turn', usage };
  },
  async steer(io, session, text) {
    await io.say(`Steered: ${text}`);
    return { stopReason: 'end_turn' };
  },
  async default(io, session, text) {
    await io.say(`Follow-up: ${text}`);
    return { stopReason: 'end_turn' };
  },
};

const mcpNames = (params) => (params.mcpServers ?? []).map((server) => server.name);

/**
 * Call `tool` on the session's stdio MCP server `server`, spawned once per session with the spec's command, args and
 * env (as agy does). Answers the tool result's text, or `error: <reason>`; gives up after 20 s.
 */
async function callMcp(session, server, tool, args) {
  const spec = session.mcpServers?.find((candidate) => candidate.name === server);
  if (!spec) return `error: no MCP server ${server}`;
  session.mcp ??= {};
  let client = session.mcp[server];
  if (!client) {
    const env = { ...process.env, ...Object.fromEntries(spec.env.map(({ name, value }) => [name, value])) };
    const child = spawn(spec.command, spec.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const waiting = new Map();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        waiting.get(message.id)?.(message);
      }
    });
    let next = 0;
    const request = (method, params) =>
      new Promise((resolve) => {
        const id = (next += 1);
        const timer = setTimeout(() => resolve({ error: { message: 'MCP server did not answer in 20 s' } }), 20_000);
        waiting.set(id, (message) => (clearTimeout(timer), resolve(message)));
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake' } });
    const listed = await request('tools/list', {});
    log({ event: 'mcp-tools', tools: (listed.result?.tools ?? []).map((entry) => entry.name) });
    client = session.mcp[server] = { request, child };
  }
  const answer = await client.request('tools/call', { name: tool, arguments: args });
  if (answer.error) return `error: ${answer.error.message}`;
  return answer.result.content.map((block) => block.text).join('');
}

/** An HTTPS CONNECT through the sandbox's proxy, as curl would make; no request leaves the proxy if it refuses. */
function connectStatus(target) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!proxy) return Promise.resolve('no-proxy');
  const url = new URL(proxy);
  return new Promise((resolve) => {
    const auth = url.username
      ? {
          'proxy-authorization': `Basic ${Buffer.from(
            `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
          ).toString('base64')}`,
        }
      : {};
    const request = http.request({
      host: url.hostname,
      port: url.port,
      method: 'CONNECT',
      path: target,
      headers: { host: target, ...auth },
      timeout: 5_000,
    });
    request.on('connect', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.on('response', (response) => resolve(response.statusCode));
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', (error) => resolve(error.code ?? error.message));
    request.end();
  });
}

const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
log({ event: 'started', pid: process.pid });
void connection.closed.then(() => {
  log({ event: 'stdin_closed', ignoreEof });
  if (!ignoreEof) process.exit(0);
  // Keep running past EOF so the launcher's SIGTERM step is what ends the run.
  setInterval(() => {}, 60_000);
});
