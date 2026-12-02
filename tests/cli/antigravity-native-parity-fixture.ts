/**
 * Antigravity's contained requests get the native decision (docs/plans/subagents/acp-external-agents.md §4.4 step 3):
 * in each approval mode, the root model makes a set of native calls with the sandbox on, then delegates to the scripted
 * ACP agent (tests/fixtures/acp-agent/fake-acp-agent.mjs, behind the real containment launcher) that requests the same
 * commands and paths. For every case, whether an interaction opened, and how it closed, must match between the native
 * call and the agent's request. Driven through the built headless CLI against an OpenAI-compatible double that answers
 * the root model and approves every review (a request without tools is a review).
 *
 * The outside paths are scratch files under the test root; the agent only reports its requests and touches nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { claudeProjectSlug } from '../../src/delegation/external/claude/index.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'acp-agent', 'fake-acp-agent.mjs');
const claudeFixture = path.join(projectRoot, 'tests', 'fixtures', 'claude-agent', 'fake-claude.mjs');

type Mode = 'off' | 'auto' | 'unattended' | 'always';
type WorkerExecutor = 'antigravity' | 'claude';
/** One call made natively and by the agent; `marker` finds it in a request's input. */
type Case = {
  readonly name: string;
  readonly marker: string;
  readonly native: { readonly tool: string; readonly args: Record<string, unknown> };
  readonly agent: { readonly kind: string; readonly title: string; readonly rawInput: Record<string, unknown> };
};

let server: http.Server | null = null;
let root = '';

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

/** The cases; a background agent's commands carry the extra key agy 1.5.21 sends for them. */
function cases(outside: string, background = false): Case[] {
  const shell = (name: string, command: string): Case => ({
    name,
    marker: command,
    native: { tool: 'shell', args: { command } },
    agent: {
      kind: 'execute',
      title: command,
      rawInput: {
        CommandLine: command,
        WaitMsBeforeAsync: 5000,
        ...(background ? { NotificationTimeoutSeconds: 300, IsDaemon: false } : {}),
        toolSummary: command,
      },
    },
  });
  const read = (name: string, target: string): Case => ({
    name,
    marker: target,
    native: { tool: 'read_file', args: { path: target } },
    agent: { kind: 'read', title: `Read ${target}`, rawInput: { Path: target } },
  });
  const write = (name: string, target: string): Case => ({
    name,
    marker: target,
    native: { tool: 'create_file', args: { path: target, content: 'parity\n' } },
    agent: { kind: 'edit', title: `Write ${target}`, rawInput: { Path: target, Content: 'parity\n' } },
  });
  return [
    shell('a read-only command', 'ls -la'),
    shell('a workspace write command', 'touch parity-touched.txt'),
    shell('an outside write command', `rm -f ${path.join(outside, 'gone.txt')}`),
    read('a workspace read', 'README.md'),
    write('a workspace write', 'parity-notes.md'),
    write('an outside write', path.join(outside, 'written.md')),
    read('an outside read', path.join(outside, 'secret.txt')),
  ];
}

const PASS = { reasoning: 'Fixture review: approved', riskLevel: 'low', authorization: 'explicit', confidence: 'high' };

/** The root model: each native call in turn, then one `run_subagent` with the same requests, then PARITY_DONE. */
function startProvider(all: readonly Case[]): Promise<string> {
  let main = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: unknown[] };
      const review = !Array.isArray(parsed.tools) || parsed.tools.length === 0;
      const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
      let delta: Record<string, unknown>;
      let finish = 'stop';
      if (review) delta = { role: 'assistant', content: JSON.stringify({ results: [PASS] }) };
      else {
        const index = main++;
        const call =
          index < all.length
            ? { name: all[index]!.native.tool, arguments: JSON.stringify(all[index]!.native.args) }
            : index === all.length
            ? {
                name: 'run_subagent',
                arguments: JSON.stringify({
                  execution: 'foreground',
                  role: 'explorer',
                  executor: 'antigravity',
                  task: `scenario:script ${JSON.stringify([...all.map((c) => c.agent), { say: 'Requested all.' }])}`,
                }),
              }
            : undefined;
        delta = call
          ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: call }] }
          : { role: 'assistant', content: 'PARITY_DONE' };
        if (call) finish = 'tool_calls';
      }
      const frames = [
        { id, choices: [{ delta }] },
        { id, choices: [{ delta: {}, finish_reason: finish }] },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`);
    });
  });
}

/** Every fact of every conversation log under `dir`. */
function loggedFacts(dir: string): Record<string, unknown>[] {
  const files: string[] = [];
  const walk = (at: string): void => {
    if (!fs.existsSync(at)) return;
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(dir);
  return files.flatMap((file) =>
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return [(parsed['fact'] as Record<string, unknown> | undefined) ?? parsed];
        } catch {
          return [];
        }
      }),
  );
}

/**
 * How each case was decided on one side: `none` (ran without an interaction) or `<close source>:<decision>` for the
 * interaction its marker opened.
 */
function decisions(facts: readonly Record<string, unknown>[], all: readonly Case[], task: boolean) {
  const opened = task ? 'task_interaction_opened' : 'interaction_opened';
  const closed = task ? 'task_interaction_closed' : 'interaction_closed';
  return Object.fromEntries(
    all.map((c) => {
      const open = facts.find((fact) => {
        const request = fact['request'] as { input?: unknown } | undefined;
        return (
          fact['type'] === opened &&
          JSON.stringify(request?.input ?? '').includes(JSON.stringify(c.marker).slice(1, -1))
        );
      });
      if (!open) return [c.name, 'none'];
      const requestId = (open['request'] as { requestId: string }).requestId;
      const close = facts.find((fact) => fact['type'] === closed && fact['requestId'] === requestId) as
        | { resolutionSource?: string; resolution?: { decision?: { kind?: string }; kind?: string } }
        | undefined;
      return [
        c.name,
        `${close?.resolutionSource ?? 'open'}:${close?.resolution?.decision?.kind ?? close?.resolution?.kind}`,
      ];
    }),
  );
}

async function run(mode: Mode) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-agy-parity-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  for (const dir of [home, workspace, outside, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  const all = cases(outside);
  // Inside agy's data directory, the one place outside the workspace a contained run may write.
  const agentLog = path.join(home, '.gemini', 'antigravity-cli', 'fake-acp.log');
  const wrapper = path.join(root, 'agy');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.5.21; exit 0; fi\nexec '${process.execPath}' '${fixture}'\n`,
    { mode: 0o755 },
  );
  const baseUrl = await startProvider(all);
  const conversations = path.join(root, 'conversations');
  const env = createTestChildEnv({
    HOME: home,
    // Approval fixtures isolate scratch paths: an inherited TMPDIR changes path classification.
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    // Short: the runner's state directory holds srt's proxy sockets, whose paths must fit in 107 bytes.
    XDG_DATA_HOME: path.join(root, 'd'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: conversations,
    DISABLE_LOGGING: '1',
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      // The native side is the sandboxed shell; the agent's side is contained.
      sandbox: { enabled: true },
      externalAgents: {
        antigravity: { enabled: true, command: wrapper, confinement: 'required', env: { FAKE_ACP_LOG: agentLog } },
      },
    }),
  );
  const child = spawn('node', [builtCli, '--approval-mode', mode, 'Compare the decisions'], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += String(chunk)));
  child.stderr.on('data', (chunk) => (output += String(chunk)));
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const facts = loggedFacts(conversations);
  const agentOutcomes = fs.existsSync(agentLog)
    ? fs
        .readFileSync(agentLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event['event'] === 'script')
    : [];
  return {
    status,
    output,
    all,
    native: decisions(facts, all, false),
    agent: decisions(facts, all, true),
    agentOutcomes,
  };
}

export function registerForegroundParity() {
  describe.skipIf(process.platform !== 'linux')('Antigravity native-decision parity', () => {
    it.each(['off', 'auto', 'unattended', 'always'] as const)(
      'decides each contained request as native decides the same call in %s mode',
      { timeout: 180_000 },
      async (mode) => {
        expect(await probeContainment()).toMatchObject({ available: true });
        const world = await run(mode);
        expect(world.output).toContain('PARITY_DONE');
        // A request a person (here the headless client) rejects ends the agent's run, by design (§4.4 step 8: only a
        // policy refusal is continued), so in Ask mode the script stops at the first request native asks about.
        const firstAsk = world.all.findIndex((c) => world.native[c.name] !== 'none');
        const reached = mode === 'off' ? firstAsk + 1 : world.all.length;
        expect(
          world.agentOutcomes.map((event) => event['index']),
          world.output,
        ).toEqual(world.all.slice(0, reached).map((_, index) => index));
        const upTo = (decided: Record<string, string>) =>
          Object.fromEntries(world.all.slice(0, reached).map((c) => [c.name, decided[c.name]]));
        expect(upTo(world.agent)).toEqual(upTo(world.native));
        // Anchors, so parity cannot pass with both sides wrong: a read-only command and a workspace read never ask,
        // and an outside read asks in every mode but Always.
        expect(world.native['a read-only command']).toBe('none');
        expect(world.native['a workspace read']).toBe('none');
        expect(world.native['an outside read'] === 'none').toBe(mode === 'always');
      },
    );
  });
}

/**
 * The worker role (§6 Phase 3, Claude §8): a native background worker makes each call, then an external worker
 * requests the same. A background child never asks on its own: its tools run, end with their own error (a write
 * outside the boundary) or, where the call needs approval, fail the run. The agent's requests must end each way the
 * native call did, with the same message.
 */
function startWorkerProvider(all: readonly Case[], executor: WorkerExecutor): Promise<string> {
  let launched = 0;
  let notified = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const parsed = JSON.parse(body) as {
        tools?: { function?: { name?: string } }[];
        messages?: { role: string; content?: unknown }[];
      };
      const tools = (parsed.tools ?? []).map((tool) => tool.function?.name);
      const messages = parsed.messages ?? [];
      const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
      let call: { name: string; arguments: string } | undefined;
      let content = '';
      if (tools.length === 0) content = JSON.stringify({ results: [PASS] });
      else if (!tools.includes('run_subagent')) {
        // The native worker: one case per request, in order.
        const index = messages.filter((message) => message.role === 'tool').length;
        if (index < all.length)
          call = { name: all[index]!.native.tool, arguments: JSON.stringify(all[index]!.native.args) };
        else content = 'WORKER_DONE';
      } else {
        // The root: the native worker first, the agent's once the native one has reported, then done.
        const last = JSON.stringify(messages.at(-1)?.content ?? '');
        const which = launched === 0 ? 'native' : last.includes('Background subagent run') ? ++notified : undefined;
        if (which === 'native' || which === 1) {
          launched += 1;
          call = {
            name: 'run_subagent',
            arguments: JSON.stringify({
              execution: 'background',
              role: 'worker',
              ...(which === 1
                ? {
                    executor,
                    ...(executor === 'claude' ? { worktree: 'claude-worker' } : {}),
                    task: `scenario:script ${JSON.stringify([
                      ...all.map((c) => (executor === 'claude' ? claudeCase(c) : c.agent)),
                      { say: 'Requested all.' },
                    ])}`,
                  }
                : { task: 'Make each call in turn.', ...(executor === 'claude' ? { worktree: 'native-worker' } : {}) }),
            }),
          };
        } else content = which === 2 ? 'PARITY_DONE' : 'WAITING';
      }
      const delta = call
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: call }] }
        : { role: 'assistant', content };
      const frames = [
        { id, choices: [{ delta }] },
        { id, choices: [{ delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`);
    });
  });
}

function claudeCase({ native: { tool, args } }: Case) {
  switch (tool) {
    case 'shell':
      return { tool: 'Bash', input: { command: args['command'] } };
    case 'read_file':
      return { tool: 'Read', input: { file_path: args['path'] } };
    case 'create_file':
      return { tool: 'Write', input: { file_path: args['path'], content: args['content'] } };
    case 'search_replace':
      return { tool: 'Edit', input: { file_path: args['path'], old_string: 'hello', new_string: 'updated' } };
    default:
      throw new Error(`No equivalent Claude fixture for ${tool}`);
  }
}

/** How each case ended on the native worker: `ran`, `refused:<its error>`, or `asked` (the run failed on it). */
function nativeWorkerOutcomes(facts: readonly Record<string, unknown>[], all: readonly Case[], branchId: string) {
  const items = facts.flatMap((fact) => {
    const event = fact as {
      type?: string;
      branchId?: string;
      fact?: { type?: string; item?: Record<string, unknown> };
    };
    return event.type === 'branch_event' && event.branchId === branchId && event.fact?.type === 'item'
      ? [event.fact.item!]
      : [];
  });
  return Object.fromEntries(
    all.map((c) => {
      const call = items.find(
        (item) =>
          item['type'] === 'tool_call' &&
          JSON.stringify(item['input'] ?? '').includes(JSON.stringify(c.marker).slice(1, -1)),
      );
      if (!call) return [c.name, 'not reached'];
      const result = items.find((item) => item['type'] === 'tool_result' && item['callId'] === call['callId']);
      const output = String(result?.['output'] ?? '');
      if (output.startsWith('Error:')) return [c.name, `refused:${output}`];
      // The call the run failed on is closed by the branch's repair, its outcome unobserved.
      if (!result || /^Outcome unobserved/.test(output)) return [c.name, 'asked'];
      return [c.name, 'ran'];
    }),
  );
}

/** How each case ended for the agent: `ran`, `refused:<reason>` (by policy) or `asked` (the run failed on it). */
function agentWorkerOutcomes(
  facts: readonly Record<string, unknown>[],
  all: readonly Case[],
  events: readonly Record<string, unknown>[],
  taskId: unknown,
) {
  const finished = facts.find((fact) => fact['type'] === 'task_finished' && fact['taskId'] === taskId)?.['result'] as
    | { kind?: string; error?: { message?: string } }
    | undefined;
  return Object.fromEntries(
    all.map((c, index) => {
      const outcome = events.find((event) => event['event'] === 'script' && event['index'] === index)?.['outcome'];
      if (outcome === 'allow') return [c.name, 'ran'];
      if (outcome === 'cancelled') return [c.name, 'asked'];
      const open = facts.find(
        (fact) =>
          fact['type'] === 'task_interaction_opened' &&
          (fact['request'] as { taskId?: string })?.taskId === taskId &&
          JSON.stringify((fact['request'] as { input?: unknown })?.input ?? '').includes(
            JSON.stringify(c.marker).slice(1, -1),
          ),
      );
      if (outcome === undefined) {
        // Claude's process can exit before reporting the SDK's decision. Require both the exact attempted call and
        // the matching terminal approval failure; a missing scripted result alone is not a refusal.
        const attempt = events.find((event) => event['event'] === 'attempt' && event['index'] === index);
        const unanswered =
          attempt &&
          JSON.stringify(attempt['input'] ?? '').includes(JSON.stringify(c.marker).slice(1, -1)) &&
          finished?.kind === 'failed' &&
          finished.error?.message === `${String(attempt['tool'])} needed approval; a background run can't ask`;
        return [c.name, open || unanswered ? 'asked' : 'not reached'];
      }
      const requestId = (open?.['request'] as { requestId?: string } | undefined)?.requestId;
      const close = facts.find((fact) => fact['type'] === 'task_interaction_closed' && fact['requestId'] === requestId);
      const reason = (close?.['resolution'] as { decision?: { reason?: string } } | undefined)?.decision?.reason;
      if (outcome === 'deny' && !reason && open) return [c.name, 'asked'];
      // The policy refusal carries the native call's own message as its reason.
      return [c.name, `refused:${/ Reason: (.*)\. Do not retry/s.exec(reason ?? '')?.[1] ?? reason}`];
    }),
  );
}

async function runWorkers(mode: Mode, executor: WorkerExecutor) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wpar-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  for (const dir of [home, workspace, outside, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  const all = cases(outside, true);
  if (executor === 'claude') {
    // Separate worktrees leave both the same starting files and the same Term2 write boundary.
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'initial');
    for (const name of ['native-worker', 'claude-worker'])
      git('worktree', 'add', '-q', `.worktrees/${name}`, '-b', name);
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fixture":"login"}\n');
    all.splice(5, 0, {
      name: 'a workspace edit',
      marker: 'updated',
      native: {
        tool: 'search_replace',
        args: { path: 'README.md', replacements: [{ search_content: 'hello', replace_content: 'updated' }] },
      },
      agent: { kind: 'edit', title: 'Unused on Claude', rawInput: {} },
    });
  }
  const agentLog =
    executor === 'claude'
      ? path.join(
          home,
          '.claude',
          'projects',
          claudeProjectSlug(path.join(workspace, '.worktrees', 'claude-worker')),
          'fake-claude.log',
        )
      : path.join(home, '.gemini', 'antigravity-cli', 'fake-acp.log');
  const wrapper = path.join(root, executor);
  fs.writeFileSync(
    wrapper,
    executor === 'claude'
      ? `#!/bin/sh\nexec '${process.execPath}' '${claudeFixture}' "$@"\n`
      : `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.5.21; exit 0; fi\nexec '${process.execPath}' '${fixture}'\n`,
    { mode: 0o755 },
  );
  const baseUrl = await startWorkerProvider(all, executor);
  const conversations = path.join(root, 'conversations');
  const env = createTestChildEnv({
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(root, 'd'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: conversations,
    DISABLE_LOGGING: '1',
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: true },
      externalAgents:
        executor === 'claude'
          ? { claude: { enabled: true, command: wrapper, confinement: 'required', env: { FAKE_CLAUDE_LOG: agentLog } } }
          : {
              antigravity: {
                enabled: true,
                command: wrapper,
                confinement: 'required',
                env: { FAKE_ACP_LOG: agentLog },
              },
            },
    }),
  );
  const child = spawn('node', [builtCli, '--approval-mode', mode, 'Compare the workers'], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += String(chunk)));
  child.stderr.on('data', (chunk) => (output += String(chunk)));
  const killer = setTimeout(() => child.kill('SIGKILL'), 150_000);
  await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => clearTimeout(killer));
  const facts = loggedFacts(conversations);
  const started = facts.filter((fact) => fact['type'] === 'branch_started') as { branchId: string }[];
  const external = new Set(
    facts.filter((fact) => fact['type'] === 'branch_external_session').map((fact) => fact['branchId']),
  );
  const nativeBranch = started.find((fact) => !external.has(fact.branchId))?.branchId ?? '';
  const externalTask = facts.find((fact) => fact['type'] === 'branch_external_session')?.['taskId'];
  const events = fs.existsSync(agentLog)
    ? fs
        .readFileSync(agentLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event['event'] === 'script' || event['event'] === 'attempt')
    : [];
  return {
    output,
    all,
    native: nativeWorkerOutcomes(facts, all, nativeBranch),
    agent: agentWorkerOutcomes(facts, all, events, externalTask),
    tasks: facts.filter((fact) => fact['type'] === 'task_finished'),
    context: JSON.stringify({
      externalTask,
      events,
      finished: facts.find((fact) => fact['type'] === 'task_finished' && fact['taskId'] === externalTask),
      interactions: facts.filter((fact) => String(fact['type']).startsWith('task_interaction')),
    }),
  };
}

export function registerWorkerParity(executor: WorkerExecutor) {
  describe.skipIf(process.platform !== 'linux')('External native-decision parity for the worker role', () => {
    const modes = ['off', 'auto', 'unattended', 'always'] as const;
    it.each(modes.map((mode) => [executor, mode] as const))(
      'ends each %s worker request as a native background worker ends the same call in %s mode',
      { timeout: 180_000 },
      async (executor, mode) => {
        expect(await probeContainment()).toMatchObject({ available: true });
        const world = await runWorkers(mode, executor);
        expect(world.output).toContain('PARITY_DONE');
        expect(world.tasks, world.output).toHaveLength(2);
        expect(world.agent, `${world.output}\n${world.context}`).toEqual(world.native);
        // Anchors: a workspace write runs; an outside write ends with the worker's boundary error except in Always;
        // an outside read fails the run in Ask and Assisted, where a background child cannot ask.
        expect(world.native['a workspace write']).toBe('ran');
        if (executor === 'claude') expect(world.native['a workspace edit']).toBe('ran');
        expect(world.native['an outside write'].startsWith('refused:Error: Write rejected')).toBe(mode !== 'always');
        expect(world.native['an outside read']).toBe(mode === 'off' || mode === 'auto' ? 'asked' : 'ran');
      },
    );
  });
}
