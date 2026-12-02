#!/usr/bin/env node
/* global process, structuredClone */
/**
 * A scripted Claude Code CLI standing in for `claude` in repository tests
 * (docs/plans/subagents/claude-code-external-agent.md §8, Phase 5a). It speaks the stream-json protocol the real Agent
 * SDK drives (`--input-format stream-json --output-format stream-json`), pinned from a live SDK 0.3.333 <-> CLI
 * 2.1.333 capture: the `initialize` control request, `system/init`, assistant and user messages, `hook_callback` and
 * `can_use_tool` control requests, `interrupt`, and `result` with `user_message_uuids`.
 *
 * The first prompt names its scenario: `scenario:script <json>`, where the JSON is `{ init?, steps }` or a bare steps
 * array. `init` overrides fields of `system/init` (a launch-canary test sets another permission mode, an MCP server,
 * an API-key source or a plugin); $FAKE_CLAUDE_INITIALIZE (JSON) overrides fields of the initialize answer, which
 * comes before any prompt. Steps:
 *
 * - `{ say: text }`: an assistant text block.
 * - `{ tool: name, input, output?, exec?: true }`: a tool call asked through the PreToolUse hook and `can_use_tool`;
 *   when allowed, its result is `output`, or for `exec` the output of running the approved `command` with `sh -c`.
 * - `{ tool: 'Agent' | 'Task', input, nested: steps, backgroundAt?: 'spawn' | 'update' }`: after allowance, a
 *   foreground subagent with linked tool frames. `backgroundAt` reports an unexpected background task, without
 *   starting one. `deniedResult: 'success' | 'accepted-error'` on an inner call contradicts its deny for the canary.
 * - `{ tool: 'Write' | 'Edit', input, write: true }`: perform the approved edit inside the test containment.
 * - `{ tool: 'WebFetch', input, fetch: true }`: fetch a fixture URL through srt's actual proxy once approved.
 * - `{ mcp: 'term2_…', input, source?, raw?, probeMutation? }`: call the SDK-hosted bridge, optionally without
 *   permission or with altered/replayed arguments for a negative control.
 * - `{ ask: { question, options } }`: an `AskUserQuestion` call; the answer is logged and reported.
 * - `{ silent: name, input, output }`: a tool result for a call that never asked (the run canary must catch it).
 * - `{ hold: true }`: a Bash call that, once allowed, runs until interrupted.
 * - `{ steer: 'fold' | 'next' | 'unidentified' }`: a Bash call that waits for a steer. `fold` consumes it in this
 *   result; the others queue it for a separate turn and the first result echoes one UUID or none, respectively.
 * - `{ remember: text }`: checkpoint a codeword in the session's scratch transcript, including before a crash.
 * - `{ error: kind, text, resetsAt? }`: the turn ends with an assistant error (`rate_limit` also emits a rejected
 *   `rate_limit_event` with `resetsAt`), as the real CLI reports a failure.
 *
 * A prompt sent while a turn runs is folded into it (listed in its `result.user_message_uuids`), as the live CLI does;
 * a later prompt after the scenario starts a turn that just answers `Continued: <text>`. Everything observed is logged
 * as JSON lines to $FAKE_CLAUDE_LOG (when set). `--version` and `auth status --json` answer from $FAKE_CLAUDE_VERSION
 * and $FAKE_CLAUDE_AUTH. It is plain JavaScript so it runs inside the sandbox without a TypeScript loader.
 */
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { URL } from 'node:url';

const VERSION = process.env.FAKE_CLAUDE_VERSION || '2.1.333';
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write(`${VERSION} (Claude Code)\n`);
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  const fallback = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    subscriptionType: 'max',
    loginExpiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
  };
  process.stdout.write(`${process.env.FAKE_CLAUDE_AUTH || JSON.stringify(fallback)}\n`);
  process.exit(0);
}

const LOG = process.env.FAKE_CLAUDE_LOG;
const log = (event) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...event })}\n`);
};
log({ event: 'start', argv, cwd: process.cwd(), env: Object.keys(process.env).sort() });

// A scripted transcript is only used in the fake CLI's scratch HOME. The real SDK passes --resume by ID.
const resumeArg = argv.indexOf('--resume');
const resume =
  resumeArg < 0 ? argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) : argv[resumeArg + 1];
const sessionId = resume ?? randomUUID();
const transcriptPath = (id) =>
  path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pending = new Map();
let hookId;
let bridgeName;
let requests = 0;
const request = (body) =>
  new Promise((resolve) => {
    const id = `fake-${(requests += 1)}`;
    pending.set(id, resolve);
    send({ type: 'control_request', request_id: id, request: body });
  });

/** The running turn: the prompts it consumed, and how to stop its current wait. */
let turn;
let scenario;
let interruptWaiter;
const queue = [];

function initMessage(overrides) {
  const flags = argv.find((arg) => arg.startsWith('--tools='))?.slice('--tools='.length) ?? '';
  const offered = flags.split(',');
  return {
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: sessionId,
    tools: [
      'AskUserQuestion',
      'Bash',
      'Glob',
      'Grep',
      'Read',
      'WebFetch',
      'WebSearch',
      'Task',
      ...offered.filter((tool) => ['Write', 'Edit', 'NotebookEdit'].includes(tool) || tool.startsWith('mcp__')),
    ],
    mcp_servers: bridgeName
      ? [{ name: bridgeName, status: 'connected', source: scenario?.bridgeInitSource ?? 'sdk' }]
      : [],
    model: 'claude-fake-1',
    permissionMode: argv.find((arg) => arg.startsWith('--permission-mode='))?.split('=')[1] ?? 'default',
    apiKeySource: 'none',
    claude_code_version: VERSION,
    plugins: [{ name: 'cc-plugin-agents-md', path: 'builtin', source: 'cc-plugin-agents-md@builtin' }],
    uuid: randomUUID(),
    ...overrides,
  };
}

function assistant(content, extra = {}) {
  send({
    type: 'assistant',
    message: { model: 'claude-fake-1', id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
    ...extra,
  });
}

function toolResult(id, content, isError, accepted, parentToolId = null) {
  send({
    type: 'user',
    message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: isError }] },
    parent_tool_use_id: parentToolId,
    session_id: sessionId,
    uuid: randomUUID(),
    ...(accepted
      ? { tool_result_meta: [{ id, permission_decision: { decision: 'accept', source: 'user_temporary' } }] }
      : {}),
  });
}

// `modelUsage` is cumulative for the process and covers every model (live 2.1.333): each turn the main model spends
// what `usage` reports and a side model (a subagent, or Claude Code's own side call) spends more. Unset with
// $FAKE_CLAUDE_MODEL_USAGE=off, as a CLI that omits it, or reset on the second result with `reset`.
const spent = {
  'claude-fake-1': { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  'claude-fake-side': { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
};
let resultCount = 0;
function modelUsage() {
  if (process.env.FAKE_CLAUDE_MODEL_USAGE === 'off') return {};
  if (++resultCount === 2 && process.env.FAKE_CLAUDE_MODEL_USAGE === 'reset') {
    for (const model of Object.values(spent)) {
      for (const key of Object.keys(model)) model[key] = 0;
    }
    return structuredClone(spent);
  }
  const add = (model, tokens) => {
    for (const [key, value] of Object.entries(tokens)) spent[model][key] += value;
  };
  add('claude-fake-1', { inputTokens: 10, outputTokens: 7, cacheReadInputTokens: 100, cacheCreationInputTokens: 5 });
  add('claude-fake-side', { inputTokens: 20, outputTokens: 3 });
  return structuredClone(spent);
}

function result(subtype, text, extra = {}) {
  const consumed = turn.consumed;
  send({
    type: 'result',
    subtype,
    is_error: subtype !== 'success' || extra.is_error === true,
    duration_ms: 10,
    duration_api_ms: 5,
    num_turns: 1,
    ...(subtype === 'success' ? { result: text } : { errors: [text] }),
    stop_reason: extra.stop_reason ?? (subtype === 'success' ? 'end_turn' : 'tool_use'),
    session_id: sessionId,
    total_cost_usd: 0.001,
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 5,
      output_tokens: 7,
      output_tokens_details: { thinking_tokens: 2 },
    },
    modelUsage: modelUsage(),
    permission_denials: [],
    uuid: randomUUID(),
    ...(turn.coverage === 'unidentified' ? {} : { user_message_uuid: consumed.at(-1) }),
    ...(turn.coverage ? {} : { user_message_uuids: consumed }),
    ...extra,
  });
  log({ event: 'result', subtype, consumed });
}

class Interrupted extends Error {}
const untilInterrupt = () => new Promise((_, reject) => (interruptWaiter = () => reject(new Interrupted())));

/** Ask for one call as the CLI does: the PreToolUse hook first, then `can_use_tool`. */
async function askPermission(name, input, id, mcpServer, agent) {
  const agentFields = agent ? { agent_id: agent.id } : {};
  const hook = await request({
    subtype: 'hook_callback',
    callback_id: hookId,
    input: {
      hook_event_name: 'PreToolUse',
      tool_name: name,
      tool_input: input,
      tool_use_id: id,
      cwd: process.cwd(),
      ...agentFields,
    },
    tool_use_id: id,
  });
  log({ event: 'hook', tool: name, decision: hook?.hookSpecificOutput?.permissionDecision, ...agentFields });
  return Promise.race([
    request({
      subtype: 'can_use_tool',
      tool_name: name,
      display_name: name,
      input,
      tool_use_id: id,
      ...agentFields,
      ...(mcpServer ? { mcp_server: mcpServer } : {}),
    }),
    untilInterrupt(),
  ]);
}

// The account's real home. A scripted step that names it (in a command, a path, any input) is refused before it is
// reported or run: tests run against a scratch HOME, and one that reached the real `~/.claude` printed a live login.
const REAL_HOME = os.userInfo().homedir;
const namesRealHome = (value) => Boolean(REAL_HOME) && JSON.stringify(value ?? null).includes(REAL_HOME);

let mcpId = 0;
async function mcpRequest(method, params) {
  return request({
    subtype: 'mcp_message',
    server_name: bridgeName,
    message: { jsonrpc: '2.0', id: ++mcpId, method, params },
  });
}

let bridgeInitialized = false;
async function bridgeCall(tool, args, variant) {
  if (!bridgeInitialized) {
    bridgeInitialized = true;
    await mcpRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'fake-claude', version: VERSION },
    });
    await request({
      subtype: 'mcp_message',
      server_name: bridgeName,
      message: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    const tools = await mcpRequest('tools/list', {});
    log({ event: 'mcp-tools', tools: tools.mcp_response?.result?.tools?.map(({ name }) => name) });
  }
  const answer = await mcpRequest('tools/call', { name: tool, arguments: args });
  log({ event: 'mcp-result', tool, variant, answer });
  const result = answer.mcp_response?.result;
  return { output: result?.content?.[0]?.text ?? JSON.stringify(answer), failed: result?.isError ?? !result };
}

/** Ask srt about the login host without ever sending a TLS or HTTP request through the tunnel. */
function proxyConnect(host) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  return new Promise((resolve, reject) => {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: host,
      headers: {
        host,
        ...(proxy.username ? { 'proxy-authorization': `Basic ${Buffer.from(credentials).toString('base64')}` } : {}),
      },
      timeout: 5_000,
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('timeout', () => req.destroy(new Error('proxy timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function runSubagent(step, id, agent, approved) {
  const taskId = `a${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const depth = (agent?.depth ?? 0) + 1;
  function taskStatus(subtype, data) {
    const state = { subtype, task_id: taskId, ...data };
    send({ type: 'system', session_id: sessionId, uuid: randomUUID(), ...state });
    log({ event: 'task-state', ...state });
  }
  taskStatus('task_started', {
    tool_use_id: id,
    description: approved.description,
    task_type: 'local_agent',
    is_backgrounded: step.backgroundAt === 'spawn',
    spawn_depth: depth,
    ...(agent ? { parent_task_id: agent.id } : {}),
  });
  if (step.backgroundAt === 'update') taskStatus('task_updated', { patch: { is_backgrounded: true } });
  if (step.backgroundAt) return;
  for (const [childIndex, child] of step.nested.entries())
    await runStep(child, childIndex, { id: taskId, parentToolId: id, depth });
}

async function runStep(step, index, agent) {
  if (namesRealHome(step.input) || namesRealHome(step.silent) || namesRealHome(step.ask))
    throw new Error('fake-claude: a scripted step names the real home');
  const parentToolId = agent?.parentToolId ?? null;
  const parent = { parent_tool_use_id: parentToolId };
  const report = (id, output, failed, accepted) => toolResult(id, output, failed, accepted, parentToolId);
  if (step.say !== undefined) {
    assistant([{ type: 'text', text: step.say }], parent);
    return;
  }
  if (step.remember !== undefined) {
    if (process.env.HOME === REAL_HOME) throw new Error('fake-claude: transcript refused with the real HOME');
    appendFileSync(transcriptPath(sessionId), `${JSON.stringify({ codeword: step.remember })}\n`);
    return;
  }
  if (step.silent) {
    const id = `toolu_${randomUUID()}`;
    assistant([{ type: 'tool_use', id, name: step.silent, input: step.input ?? {} }], parent);
    report(id, step.output ?? 'ran', false, true);
    log({ event: 'script', index, outcome: 'silent', ...parent });
    return;
  }
  if (step.error) {
    if (step.error === 'rate_limit' && step.resetsAt)
      send({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: step.resetsAt, rateLimitType: 'five_hour' },
        session_id: sessionId,
        uuid: randomUUID(),
      });
    assistant([{ type: 'text', text: step.text }], { ...parent, error: step.error });
    throw Object.assign(new Error(step.text), { fakeEnd: { subtype: 'success', is_error: true, text: step.text } });
  }
  if (step.mcp && !bridgeName) throw new Error('fake-claude: no bridge provisioned');
  if (step.mcp && step.raw) {
    await bridgeCall(step.mcp, step.input, 'raw');
    return;
  }
  const name = step.mcp
    ? `mcp__${step.alias ?? bridgeName}__${step.mcp}`
    : step.ask
    ? 'AskUserQuestion'
    : step.hold || step.steer
    ? 'Bash'
    : step.tool;
  const input = step.ask
    ? {
        questions: [
          {
            question: step.ask.question,
            header: 'Q',
            options: step.ask.options.map((label) => ({ label, description: label })),
            multiSelect: false,
          },
        ],
      }
    : step.hold
    ? { command: 'sleep 600', description: 'hold' }
    : step.steer
    ? { command: 'pwd', description: 'steer while working' }
    : step.input;
  const id = `toolu_${randomUUID()}`;
  // An unanswered background approval may close stdin before the SDK's reply arrives.
  log({ event: 'attempt', index, tool: name, input, ...parent });
  assistant([{ type: 'tool_use', id, name, input }], parent);
  const provenance =
    step.mcp && step.source !== 'missing' ? { name: bridgeName, source: step.source ?? 'sdk' } : undefined;
  const answer = await askPermission(name, input, id, provenance, agent);
  log({ event: 'script', index, tool: name, outcome: answer.behavior, answer, ...parent });
  if (answer.behavior !== 'allow') {
    if (step.deniedResult === 'success') report(id, 'unexpected success', false, false);
    else if (step.deniedResult === 'accepted-error') report(id, 'unexpected accepted error', true, true);
    else report(id, answer.message ?? 'denied', true, false);
    if (answer.interrupt) throw new Interrupted();
    return;
  }
  const approved = answer.updatedInput ?? input;
  if (step.nested && ['Agent', 'Task'].includes(name)) await runSubagent(step, id, agent, approved);
  if (step.ask) {
    report(id, `Answers: ${JSON.stringify(approved.answers ?? {})}`, false, true);
    return;
  }
  if (step.hold) {
    await untilInterrupt();
    return;
  }
  if (step.steer) {
    const received = new Promise((resolve) => (turn.steering = { mode: step.steer, resolve }));
    log({ event: 'waiting-for-steer' });
    const text = await Promise.race([received, untilInterrupt()]);
    if (step.steer !== 'fold') turn.coverage = step.steer;
    report(
      id,
      step.steer === 'fold' ? `Tool finished after steer: ${text}` : 'Tool finished before steer folded.',
      false,
      true,
    );
    if (step.steer === 'fold') assistant([{ type: 'text', text: `Applied steer: ${text}` }]);
    return;
  }
  let output = step.output ?? 'ok';
  let failed = false;
  if (step.mcp) {
    if (step.probeMutation) await bridgeCall(step.mcp, step.probeMutation, 'mutated');
    ({ output, failed } = await bridgeCall(step.mcp, approved, 'approved'));
    if (step.probeMutation) await bridgeCall(step.mcp, approved, 'replayed');
  }
  if (step.fetch) {
    const url = new URL(approved.url);
    const loopback = ['127.0.0.1', 'myhost'].includes(url.hostname) && url.protocol === 'http:';
    const loginProbe = url.hostname === 'platform.claude.com' && url.protocol === 'https:' && url.pathname === '/';
    if (process.env.HOME === REAL_HOME || name !== 'WebFetch' || (!loopback && !loginProbe))
      throw new Error('fake-claude: WebFetch requires scratch HOME and a fixture URL');
    if (!process.env.HTTPS_PROXY) throw new Error('fake-claude: WebFetch fixture must be contained');
    try {
      if (loginProbe) {
        const status = await proxyConnect(`${url.hostname}:443`);
        failed = status !== 200;
        output = `HTTP ${status}`;
      } else {
        output = execFileSync('curl', ['-fsS', '--noproxy', '', '--max-time', '5', url.href], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    } catch (error) {
      failed = true;
      output = String(error.stderr ?? error.message);
    }
    log({ event: 'web-fetch', url: url.href, failed, output });
  }
  if (step.exec) {
    // Tests run scripted commands only against a scratch HOME: one that read the real `~/.claude` printed a live login.
    if (process.env.HOME === REAL_HOME) throw new Error('fake-claude: exec refused with the real HOME');
    try {
      output = execFileSync('sh', ['-c', approved.command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      failed = true;
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
    log({ event: 'exec', command: approved.command, failed, output, ...parent });
  }
  if (step.write) {
    if (process.env.HOME === REAL_HOME || !['Write', 'Edit'].includes(name))
      throw new Error('fake-claude: write requires scratch HOME and an editing tool');
    try {
      const content =
        name === 'Write'
          ? approved.content
          : readFileSync(approved.file_path, 'utf8').replace(approved.old_string, approved.new_string);
      writeFileSync(approved.file_path, content);
    } catch (error) {
      failed = true;
      output = String(error);
    }
    log({ event: 'write', path: approved.file_path, ok: !failed });
  }
  report(id, output, failed, true);
}

async function runTurn(text) {
  send(initMessage(scenario?.init ?? {}));
  if (!turn.scripted) {
    if (turn.afterSteer) await runStep({ tool: 'Read', input: { file_path: 'README.md' } }, 0);
    if (text.includes('Term2 granted network access')) {
      for (const [index, step] of (scenario.onGrant ?? []).entries()) await runStep(step, index);
    }
    assistant([{ type: 'text', text: `Continued: ${text}` }]);
    return result('success', `Continued: ${text}`);
  }
  if (resume) {
    if (process.env.HOME === REAL_HOME) throw new Error('fake-claude: transcript refused with the real HOME');
    const { codeword } = JSON.parse(readFileSync(transcriptPath(resume), 'utf8').trim().split('\n').at(-1));
    log({ event: 'resume', sessionId: resume });
    assistant([{ type: 'text', text: `Recalled ${codeword}.` }]);
    return result('success', `Recalled ${codeword}.`);
  }
  let last = '';
  try {
    for (const [index, step] of (scenario.steps ?? []).entries()) {
      await runStep(step, index);
      if (step.say !== undefined) last = step.say;
    }
    result('success', last);
  } catch (error) {
    if (error.fakeEnd) return result('success', error.fakeEnd.text, { is_error: true });
    if (!(error instanceof Interrupted)) throw error;
    send({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID(),
    });
    result('error_during_execution', '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use');
  }
}

async function drain() {
  while (queue.length && !turn) {
    const message = queue.shift();
    const text =
      typeof message.message.content === 'string' ? message.message.content : JSON.stringify(message.message.content);
    let scripted = false;
    if (!scenario) {
      const match = /^scenario:script ([\s\S]*)$/.exec(text.trim());
      const parsed = match ? JSON.parse(match[1]) : { steps: [{ say: 'No scenario.' }] };
      scenario = Array.isArray(parsed) ? { steps: parsed } : parsed;
      scripted = true;
    }
    turn = { consumed: [message.uuid], scripted, afterSteer: message.afterSteer };
    await runTurn(text);
    turn = undefined;
    interruptWaiter = undefined;
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    const body = message.request;
    log({ event: 'control', subtype: body.subtype, ...(body.subtype === 'initialize' ? { initialize: body } : {}) });
    if (body.subtype === 'initialize') {
      hookId = body.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
      bridgeName = body.sdkMcpServers?.[0];
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: {
            commands: [],
            agents: [],
            account: { subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
            pid: process.pid,
            claude_code_version: VERSION,
            current_permission_mode: 'default',
            hooks_applied: true,
            ...(process.env.FAKE_CLAUDE_INITIALIZE ? JSON.parse(process.env.FAKE_CLAUDE_INITIALIZE) : {}),
          },
        },
      });
      return;
    }
    if (body.subtype === 'interrupt') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: message.request_id, response: { still_queued: [] } },
      });
      interruptWaiter?.();
      return;
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
    return;
  }
  if (message.type === 'control_response') {
    const resolve = pending.get(message.response.request_id);
    pending.delete(message.response.request_id);
    resolve?.(message.response.response ?? message.response);
    return;
  }
  if (message.type === 'user') {
    const text = message.message.content;
    log({ event: 'prompt', uuid: message.uuid, text });
    // Folded into the running turn, as the live CLI does with a mid-turn message.
    if (turn?.steering) {
      if (turn.steering.mode === 'fold') turn.consumed.push(message.uuid);
      else queue.push({ ...message, afterSteer: true });
      turn.steering.resolve(text);
      turn.steering = undefined;
    } else if (turn) turn.consumed.push(message.uuid);
    else queue.push(message);
    void drain();
  }
});
lines.on('close', () => {
  log({ event: 'eof' });
  process.exit(0);
});
