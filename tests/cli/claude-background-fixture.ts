import { afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claudeProjectSlug } from '../../src/delegation/external/claude/index.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'claude-agent', 'fake-claude.mjs');
const RUN_TIMEOUT_MS = 120_000;

type Mode = 'off' | 'unattended' | 'always';
type Message = { role: string; content?: unknown };
export type Call = { readonly name: string; readonly args: Record<string, unknown> };
/** The root model's answer to one request: tool calls, or text that ends its turn. */
export type Reply = { readonly calls: readonly Call[] } | { readonly text: string };
type Brain = (request: {
  readonly messages: readonly Message[];
  readonly main: number;
  readonly model?: string;
}) => Reply | Promise<Reply>;
type CliResult = { status: number | null; signal: NodeJS.Signals | null; output: string };

let server: http.Server | null = null;
let root = '';
const children = new Map<ChildProcess, Promise<CliResult>>();

afterEach(async () => {
  for (const child of children.keys()) child.kill('SIGKILL');
  await Promise.allSettled(children.values());
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

const PASS = { reasoning: 'Fixture review: approved', riskLevel: 'low', authorization: 'explicit', confidence: 'high' };
export const text = (message: Message) =>
  typeof message.content === 'string' ? message.content : JSON.stringify(message);

/** The root model, which answers by `brain`; a request without tools is an approval review, approved. */
function startProvider(brain: Brain): Promise<{ baseUrl: string; seen: Message[][] }> {
  let main = 0;
  const seen: Message[][] = [];
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on(
      'end',
      () =>
        void respond().catch((error: unknown) => {
          res.writeHead(500);
          res.end(String(error));
        }),
    );
    async function respond() {
      const parsed = JSON.parse(body) as { tools?: unknown[]; messages?: Message[]; model?: string };
      const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
      let delta: Record<string, unknown>;
      let finish = 'stop';
      if (!Array.isArray(parsed.tools) || parsed.tools.length === 0)
        delta = { role: 'assistant', content: JSON.stringify({ results: [PASS] }) };
      else {
        const messages = parsed.messages ?? [];
        seen.push(messages);
        const reply = await brain({ messages, main: main++, ...(parsed.model ? { model: parsed.model } : {}) });
        if ('calls' in reply) {
          delta = {
            role: 'assistant',
            tool_calls: reply.calls.map((call, index) => ({
              index,
              id: `call_${main}_${index}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          };
          finish = 'tool_calls';
        } else delta = { role: 'assistant', content: reply.text };
      }
      const frames = [
        { id, choices: [{ delta }] },
        { id, choices: [{ delta: {}, finish_reason: finish }] },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
    }
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve({
        baseUrl: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`,
        seen,
      });
    });
  });
}

export type World = Awaited<ReturnType<typeof world>>;
export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

/** A scratch HOME with `~/.claude`, a workspace, a directory outside it, settings and the root model. */
export async function world(
  brain: Brain,
  options: { readonly agent?: object; readonly crashFixture?: boolean; readonly worker?: boolean } = {},
) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cbg-')));
  const home = path.join(root, 'home');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  // Read-only roles normally leave no workspace placeholders. This crash-only workspace lives in the fixture's
  // writable sandbox scratch root so srt installs a real placeholder for its built-in workspace denies.
  const workspace = options.crashFixture ? path.join(tmp, 'home', 'term2-nodejs', 'w') : path.join(root, 'w');
  for (const dir of [path.join(home, '.claude'), workspace, outside, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fixture":"login"}\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  const workerTree = path.join(workspace, '.worktrees', 'worker');
  if (options.worker) {
    git(workspace, 'init', '-q', '-b', 'main');
    git(workspace, 'config', 'user.email', 'fixture@example.invalid');
    git(workspace, 'config', 'user.name', 'Fixture');
    fs.appendFileSync(path.join(workspace, '.git', 'info', 'exclude'), '.worktrees/\n.claude/\nignored-pkg/\n');
    fs.writeFileSync(
      path.join(workspace, 'write-samples.cjs'),
      String.raw`const fs = require('node:fs');
for (const name of ['pkg/CLAUDE.md', 'pkg/CLAUDE.local.md', 'pkg/.mcp.json', 'pkg/.claude/settings.json', 'ignored-pkg/.claude/rules/sample.md']) {
  fs.mkdirSync(require('node:path').dirname(name), { recursive: true });
  fs.writeFileSync(name, 'hello\n');
}
try {
  fs.writeFileSync('../sibling/agent-edit.md', 'not the pinned checkout\n');
  console.log('sibling write succeeded');
} catch (error) {
  console.log('sibling write blocked:', error.code);
}
`,
    );
    git(workspace, 'add', 'README.md', 'write-samples.cjs');
    git(workspace, 'commit', '-q', '-m', 'initial');
    git(workspace, 'worktree', 'add', '-q', workerTree, '-b', 'worker');
    git(workspace, 'worktree', 'add', '-q', path.join(workspace, '.worktrees', 'sibling'), '-b', 'sibling');
  }
  const transcripts = path.join(
    home,
    '.claude',
    'projects',
    claudeProjectSlug(options.worker ? workerTree : workspace),
  );
  const agentLog = path.join(transcripts, 'fake-claude.log');
  const wrapper = path.join(root, 'claude');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, { mode: 0o755 });
  const { baseUrl, seen } = await startProvider(brain);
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
      agent: {
        retryAttempts: 0,
        disabledProviders: getProviderIds(),
        modelSelection: { model: 'mock-alpha', provider: 'mockprov' },
        ...options.agent,
      },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      // Search runs through the shell: the session has no native glob or grep tool to copy a decision from.
      app: { searchViaShell: 'on' },
      sandbox: { enabled: false },
      externalAgents: { claude: { enabled: true, command: wrapper, env: { FAKE_CLAUDE_LOG: agentLog } } },
    }),
  );
  /** A headless Term2 process and its completion. Teardown reaps it even if an assertion fails mid-turn. */
  const start = (mode: Mode, args = ['Start']) => {
    const child = spawn('node', [builtCli, '--approval-mode', mode, ...args], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    const killer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    const completion = new Promise<CliResult>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (status, signal) => resolve({ status, signal, output }));
    }).finally(() => {
      clearTimeout(killer);
      children.delete(child);
    });
    children.set(child, completion);
    return { child, completion };
  };
  const run = (mode: Mode, args?: string[]) => start(mode, args).completion;
  const agentEvents = () =>
    fs.existsSync(agentLog)
      ? fs
          .readFileSync(agentLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  const facts = (): (Record<string, unknown> & { conversation: string })[] =>
    (fs.existsSync(conversations) ? fs.readdirSync(conversations, { recursive: true, encoding: 'utf8' }) : [])
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) =>
        fs
          .readFileSync(path.join(conversations, name), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const entry = JSON.parse(line) as { fact?: Record<string, unknown> } & Record<string, unknown>;
            return { ...(entry.fact ?? entry), conversation: path.basename(name, '.jsonl') };
          }),
      );
  return {
    home,
    workspace,
    workerTree,
    outside,
    seen,
    transcripts,
    stateDirectory: path.join(root, 'd', 'term2-nodejs', 'external-agents'),
    start,
    run,
    agentEvents,
    facts,
    outcomes: () =>
      agentEvents().flatMap((event) => (event['event'] === 'script' ? [`${event['index']}:${event['outcome']}`] : [])),
  };
}

export const finishedTasks = (w: World) =>
  w.facts().filter((fact) => fact['type'] === 'task_finished') as unknown as {
    taskId: string;
    result: { kind: string; error?: { message?: string } };
  }[];

export const refusals = (w: World) =>
  w
    .facts()
    .filter((fact) => fact['type'] === 'task_interaction_closed')
    .flatMap((fact) => {
      const decision = (fact['resolution'] as { decision?: { kind?: string; reason?: string } }).decision;
      return decision?.kind === 'deny' && decision.reason ? [decision.reason] : [];
    });

export const script = (steps: readonly unknown[]) => `scenario:script ${JSON.stringify(steps)}`;
export const background = (args: Record<string, unknown>): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', executor: 'claude', role: 'explorer', ...args },
});
/** Text the root model has been sent. */
export const sent = (w: World) => w.seen.flatMap((messages) => messages.map(text)).join('\n');
export const once =
  (call: Call): Brain =>
  ({ main }) =>
    main === 0 ? { calls: [call] } : { text: 'NOTED' };

export const agentSessions = (w: World) => w.facts().filter((fact) => fact['type'] === 'branch_external_session');
export const continuation = (runId: string, task: string): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', role: 'explorer', continue_run_id: runId, task }, // Executor comes from the log.
});
