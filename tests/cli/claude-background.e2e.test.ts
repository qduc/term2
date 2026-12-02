/**
 * Claude Code in the background (docs/plans/subagents/claude-code-external-agent.md §8, Phase 5b): a background
 * explorer through the built headless CLI, its question to the parent model, Claude's own background work refused by
 * policy, steering, crash recovery, and its usage recorded as subscription spend. A loopback root model answers
 * by rule from what it was sent; the scripted stream-json CLI (tests/fixtures/claude-agent/
 * fake-claude.mjs), driven by the real Agent SDK, stands in for `claude` behind the real containment launcher.
 *
 * The outside paths in the scripts are data: the fixture only reports them as tool calls and runs nothing a test does
 * not script, and HOME is a scratch directory.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claudeProjectSlug } from '../../src/delegation/external/claude/index.js';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';
import { alive, eventually, recordedLauncher } from '../helpers/fake-acp-agent.js';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'claude-agent', 'fake-claude.mjs');
const RUN_TIMEOUT_MS = 120_000;

type Mode = 'off' | 'unattended' | 'always';
type Message = { role: string; content?: unknown };
type Call = { readonly name: string; readonly args: Record<string, unknown> };
/** The root model's answer to one request: tool calls, or text that ends its turn. */
type Reply = { readonly calls: readonly Call[] } | { readonly text: string };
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
const text = (message: Message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message));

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

type World = Awaited<ReturnType<typeof world>>;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

/** A scratch HOME with `~/.claude`, a workspace, a directory outside it, settings and the root model. */
async function world(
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

const finishedTasks = (w: World) =>
  w.facts().filter((fact) => fact['type'] === 'task_finished') as unknown as {
    taskId: string;
    result: { kind: string; error?: { message?: string } };
  }[];

const refusals = (w: World) =>
  w
    .facts()
    .filter((fact) => fact['type'] === 'task_interaction_closed')
    .flatMap((fact) => {
      const decision = (fact['resolution'] as { decision?: { kind?: string; reason?: string } }).decision;
      return decision?.kind === 'deny' && decision.reason ? [decision.reason] : [];
    });

const script = (steps: readonly unknown[]) => `scenario:script ${JSON.stringify(steps)}`;
const background = (args: Record<string, unknown>): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', executor: 'claude', role: 'explorer', ...args },
});
/** Text the root model has been sent. */
const sent = (w: World) => w.seen.flatMap((messages) => messages.map(text)).join('\n');
const once =
  (call: Call): Brain =>
  ({ main }) =>
    main === 0 ? { calls: [call] } : { text: 'NOTED' };

const agentSessions = (w: World) => w.facts().filter((fact) => fact['type'] === 'branch_external_session');
const continuation = (runId: string, task: string): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', role: 'explorer', continue_run_id: runId, task }, // Executor comes from the log.
});

describe.skipIf(process.platform !== 'linux')('Claude Code in the background', () => {
  it(
    'round-robins Claude with native explorers, skips it on quota, and restores it after reset',
    { timeout: 120_000 },
    async () => {
      const pool = [
        { provider: 'claude', model: 'haiku', reasoningEffort: 'xhigh' },
        { provider: 'mockprov', model: 'native-cheap' },
      ];
      const nativeTasks: string[] = [];
      let draw = 0;
      let resetsAt = 0;
      const spawn = (task: string, executor?: 'native' | 'claude'): Reply => ({
        calls: [
          {
            name: 'run_subagent',
            args: { role: 'explorer', execution: 'foreground', task, ...(executor ? { executor } : {}) },
          },
        ],
      });
      const say = (label: string) => script([{ say: `Finished ${label}.` }]);
      const w = await world(
        async ({ messages, model }) => {
          if (model === 'native-cheap') {
            nativeTasks.push(
              messages
                .filter((message) => message.role === 'user')
                .map(text)
                .join('\n'),
            );
            return { text: 'Native explorer finished.' };
          }
          switch (draw++) {
            case 0:
              return spawn(say('first-pool-draw'));
            case 1:
              return spawn('native-second-draw');
            case 2:
              resetsAt = Math.floor(Date.now() / 1000) + 12;
              return spawn(script([{ error: 'rate_limit', text: 'Fixture quota exhausted.', resetsAt }]));
            case 3:
              return spawn('native-next-in-order');
            case 4:
              return spawn('native-during-claude-cooldown');
            case 5:
              return spawn(say('explicit-during-cooldown'), 'claude');
            case 6: {
              const left = resetsAt * 1000 - Date.now() + 200;
              // sleep-ok: observe Claude becoming eligible after the reported wall-clock reset; wake 200 ms past it to avoid the boundary.
              if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
              return spawn('native-explicit-after-reset', 'native');
            }
            case 7:
              return spawn(say('after-reset'));
            default:
              return { text: 'NOTED' };
          }
        },
        { agent: { cheapModel: pool } },
      );
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      const starts = w.agentEvents().filter((event) => event.event === 'start');
      const prompts = w.agentEvents().filter((event) => event.event === 'prompt');
      expect(prompts.map((event) => event.text)).toEqual([
        say('first-pool-draw'),
        script([{ error: 'rate_limit', text: 'Fixture quota exhausted.', resetsAt }]),
        say('explicit-during-cooldown'),
        say('after-reset'),
      ]);
      expect(starts).toHaveLength(4);
      const servers = w.agentEvents().flatMap((event) => {
        if (event.subtype !== 'initialize') return [];
        return (event.initialize as { sdkMcpServers: string[] }).sdkMcpServers;
      });
      expect(new Set(servers).size).toBe(4);
      for (const index of [0, 1, 3]) {
        expect(starts[index]?.argv).toContain('--model=haiku');
        expect(starts[index]?.argv).toContain('--effort=xhigh');
      }
      expect(starts[2]?.argv).toContain('--model=sonnet');
      expect(Number(starts[2]?.at)).toBeLessThan(resetsAt * 1000);
      expect(Number(starts[3]?.at)).toBeGreaterThanOrEqual(resetsAt * 1000);
      expect(nativeTasks).toHaveLength(4);
      for (const [index, task] of [
        'native-second-draw',
        'native-next-in-order',
        'native-during-claude-cooldown',
        'native-explicit-after-reset',
      ].entries())
        expect(nativeTasks[index]).toContain(task);
      expect(sent(w)).toContain('quota is exhausted: Fixture quota exhausted.');
      expect(sent(w)).toContain('Finished after-reset.');
    },
  );

  it('only draws a Claude worker when it can pin the requested checkout', { timeout: 120_000 }, async () => {
    const balancedModel = [{ provider: 'claude', model: 'haiku' }];
    const task = (label: string) => script([{ say: label }]);
    const nativeTasks: string[] = [];
    let draw = 0;
    const w = await world(
      ({ messages }) => {
        const latest = messages.at(-1);
        const content = latest?.content;
        const prompt = Array.isArray(content) ? content[0]?.text : content;
        if (
          latest?.role === 'user' &&
          (prompt === task('Unpinned native worker.') || prompt === task('Pinned Claude worker.'))
        ) {
          nativeTasks.push(prompt);
          return { text: 'Native worker done.' };
        }
        switch (draw++) {
          case 0:
            return {
              calls: [background({ role: 'worker', executor: undefined, task: task('Unpinned native worker.') })],
            };
          case 1:
            return {
              calls: [
                background({
                  role: 'worker',
                  executor: undefined,
                  worktree: 'worker',
                  task: task('Pinned Claude worker.'),
                }),
              ],
            };
          default:
            return { text: 'NOTED' };
        }
      },
      { worker: true, agent: { balancedModel } },
    );
    const { status, output } = await w.run('always');
    expect(status, output).toBe(0);
    expect(w.agentEvents().filter((event) => event.event === 'start')).toMatchObject([{ cwd: w.workerTree }]);
    expect(
      w
        .agentEvents()
        .filter((event) => event.event === 'prompt')
        .map((event) => event.text),
    ).toEqual([task('Pinned Claude worker.')]);
    expect(agentSessions(w)).toHaveLength(1);
    expect(nativeTasks).toEqual([expect.stringContaining('Unpinned native worker.')]);
    expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed', 'completed']);
  });

  it(
    'writes only in its pinned worker checkout and reports nested Claude customisation',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const write = (file_path: string, content = 'WORKER FILE\n') => ({
        tool: 'Write',
        input: { file_path, content },
        write: true,
      });
      const initial = background({
        role: 'worker',
        worktree: 'worker',
        task: script([
          write('notes.md'),
          {
            tool: 'Edit',
            input: { file_path: 'notes.md', old_string: 'WORKER', new_string: 'PINNED' },
            write: true,
          },
          write('../../parent.md'),
          write('../sibling/other.md'),
          {
            tool: 'Task',
            input: {
              description: 'Run workspace fixture',
              prompt: 'Run the checked-in script',
              run_in_background: false,
            },
            // The floor inspects the command, not its source; srt must stop the nested process writing to the sibling.
            nested: [{ tool: 'Bash', input: { command: 'node write-samples.cjs' }, exec: true }],
          },
          { remember: 'PINNED-WORKER' },
          { say: 'Worker done.' },
        ]),
      });
      let resume: Call | undefined;
      const w = await world(
        ({ main }) => {
          if (main === 0) return { calls: [initial] };
          const next = resume;
          resume = undefined;
          return next ? { calls: [next] } : { text: 'NOTED' };
        },
        { worker: true },
      );
      const { status, output } = await w.run('always', ['--in-process', 'Start']);
      expect(status, output).toBe(0);
      expect(
        finishedTasks(w).map((task) => task.result.kind),
        output,
      ).toEqual(['completed']);
      expect(w.agentEvents().find((event) => event['event'] === 'start')).toMatchObject({ cwd: w.workerTree });
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'write')
          .map((event) => [event['path'], event['ok']]),
      ).toEqual([
        ['notes.md', true],
        ['notes.md', true],
        ['../../parent.md', false],
        ['../sibling/other.md', false],
      ]);
      const [task] = w.agentEvents().filter((event) => event.event === 'task-state');
      expect(task).toMatchObject({ subtype: 'task_started', is_backgrounded: false });
      expect(w.agentEvents().filter((event) => event.event === 'exec')).toMatchObject([
        {
          command: 'node write-samples.cjs',
          failed: false,
          output: expect.stringMatching(/sibling write blocked: (EROFS|EACCES|EPERM)/),
          parent_tool_use_id: task?.tool_use_id,
        },
      ]);
      expect(fs.existsSync(path.join(w.workspace, '.worktrees', 'sibling', 'agent-edit.md'))).toBe(false);
      expect(fs.readFileSync(path.join(w.workerTree, 'notes.md'), 'utf8')).toBe('PINNED FILE\n');
      expect(git(w.workspace, 'status', '--porcelain', '--untracked-files=all')).toBe('');
      expect(
        git(path.join(w.workspace, '.worktrees', 'sibling'), 'status', '--porcelain', '--untracked-files=all'),
      ).toBe('');
      const report = sent(w);
      expect(report).toContain(w.workerTree);
      expect(report).toContain('notes.md');
      expect(report).toContain(
        'WARNING: Claude Code wrote agent customisation files (hooks, rules or workflows that change how an agent ' +
          'behaves in that directory): ignored-pkg/.claude/rules/sample.md, pkg/.claude/settings.json, pkg/.mcp.json, ' +
          'pkg/CLAUDE.local.md, pkg/CLAUDE.md.',
      );
      expect(fs.readFileSync(path.join(w.workerTree, 'ignored-pkg/.claude/rules/sample.md'), 'utf8')).toBe('hello\n');
      for (const name of ['.claude/settings.json', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json']) {
        expect(report).toContain(`pkg/${name}`);
        expect(fs.readFileSync(path.join(w.workerTree, 'pkg', name), 'utf8')).toBe('hello\n');
      }

      const [binding] = agentSessions(w);
      expect(binding).toBeDefined();
      const runId = String(binding?.['taskId']);
      const continueArgs = ['--in-process', '--resume', String(binding?.conversation), 'Continue'];
      const call: Call = {
        name: 'run_subagent',
        args: { execution: 'background', role: 'worker', continue_run_id: runId, task: 'What did you remember?' },
      };
      resume = call;
      const resumed = await w.run('always', continueArgs);
      expect(resumed.status, resumed.output).toBe(0);
      const sessionId = binding?.['externalSessionId'];
      expect(agentSessions(w).map((fact) => fact['externalSessionId'])).toEqual([sessionId, sessionId]);
      expect(finishedTasks(w).map((task) => [task.taskId, task.result.kind])).toEqual([
        [runId, 'completed'],
        [runId, 'completed'],
      ]);
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'start')
          .map((event) => event['cwd']),
      ).toEqual([w.workerTree, w.workerTree]);
      expect(sent(w)).toContain('Recalled PINNED-WORKER.');

      // The branch still exists, but its registered path no longer matches the durable run. Never follow it.
      git(w.workspace, 'worktree', 'move', w.workerTree, path.join(w.workspace, '.worktrees', 'moved'));
      resume = call;
      const moved = await w.run('always', continueArgs);
      expect(moved.status, moved.output).toBe(0);
      expect(agentSessions(w)).toHaveLength(2);
      expect(w.agentEvents().filter((event) => event['event'] === 'start')).toHaveLength(2);
      expect(sent(w)).toContain('Claude worker’s pinned worktree is unavailable');
    },
  );

  it('refuses an unpinned Claude worker before spawning it', { timeout: 120_000 }, async () => {
    const w = await world(once(background({ role: 'worker', task: 'Do not launch.' })));
    const { status, output } = await w.run('always');
    expect(status, output).toBe(0);
    expect(w.agentEvents()).toEqual([]);
    expect(sent(w)).toContain('only in the background in a pinned worktree');
  });

  it.each(['fold', 'next', 'unidentified'] as const)(
    'steers a running tool through send_message (%s result coverage)',
    { timeout: 120_000 },
    async (mode) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const token = `1//${'a'.repeat(30)}`;
      const key = `sk-ant-oat01-${'b'.repeat(30)}`;
      const taskText = script([{ steer: mode }, { say: `Reviewed ${token}` }]);
      const message = `Check the second file instead of ${key}.`;
      const scrubbedTask = script([{ steer: mode }, { say: 'Reviewed [REDACTED Google token]' }]);
      const scrubbedMessage = 'Check the second file instead of [REDACTED Anthropic token].';
      const w: World = await world(async ({ main }) => {
        if (main === 0) return { calls: [background({ name: 'steerme', task: taskText })] };
        if (main === 1) {
          await eventually(
            () => w.agentEvents().some((event) => event['event'] === 'waiting-for-steer'),
            'Claude to be inside its tool call',
            20_000,
          );
          return {
            calls: [
              {
                name: 'run_code',
                args: {
                  description: 'Steer the run',
                  code: `const ack = JSON.parse(await tools.send_message(${JSON.stringify({
                    target: 'steerme',
                    message,
                  })})); return { ack, docs: await tools.describe('send_message') };`,
                },
              },
            ],
          };
        }
        return { text: 'NOTED' };
      });
      const { status, output } = await w.run('always');
      expect(status, output).toBe(0);
      expect(sent(w)).toMatch(/"delivery"\s*:\s*"steered"/);
      const prompts = w.agentEvents().filter((event) => event['event'] === 'prompt');
      const [first, steer] = prompts;
      expect(prompts).toHaveLength(2);
      expect(first?.['text']).toBe(scrubbedTask);
      expect(steer?.['text']).toBe(scrubbedMessage);
      const facts = w.facts();
      expect(facts.find((fact) => fact['type'] === 'branch_started')).toMatchObject({
        input: [{ type: 'user_message', content: [{ type: 'text', text: scrubbedTask }] }],
      });
      expect(facts).toContainEqual(
        expect.objectContaining({
          type: 'branch_event',
          fact: expect.objectContaining({
            type: 'item',
            item: expect.objectContaining({ type: 'user_message', content: [{ type: 'text', text: scrubbedMessage }] }),
          }),
        }),
      );
      const results = w.agentEvents().filter((event) => event['event'] === 'result');
      const [task] = finishedTasks(w);
      if (mode === 'unidentified') {
        expect(task?.result.kind).toBe('failed');
        expect(task?.result.error?.message).toContain('did not identify which user messages');
      } else {
        expect(task?.result.kind, output).toBe('completed');
        expect(results.map((event) => event['consumed'])).toEqual(
          mode === 'fold' ? [[first?.['uuid'], steer?.['uuid']]] : [[first?.['uuid']], [steer?.['uuid']]],
        );
        expect(sent(w)).toContain(
          mode === 'fold' ? `Applied steer: ${scrubbedMessage}` : `Continued: ${scrubbedMessage}`,
        );
      }
      expect(sent(w)).toContain('a run on Claude Code receives it at once');
    },
  );

  it(
    'resumes the interrupted Claude transcript by ID after a SIGKILL and sweeps the old containment state',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let resume: Call | undefined;
      const w = await world(
        ({ main }) => {
          if (main === 0)
            return { calls: [background({ task: script([{ remember: 'PRICKLY-PEAR' }, { hold: true }]) })] };
          if (resume) {
            const call = resume;
            resume = undefined;
            return { calls: [call] };
          }
          return { text: 'NOTED' };
        },
        { crashFixture: true },
      );
      const placeholder = path.join(w.workspace, '.claude');
      expect(fs.existsSync(placeholder)).toBe(false);
      // Without --in-process this would kill only the headless client, not its daemon or the Claude run.
      const original = w.start('always', ['--in-process', 'Start']);
      await eventually(
        () => agentSessions(w).length === 1 && w.outcomes().includes('1:allow'),
        'the session ID to be durable and its tool to be in flight',
        20_000,
      );
      const [session] = agentSessions(w);
      const runId = String(session?.['taskId']);
      const conversation = String(session?.conversation);
      const sessionId = String(session?.['externalSessionId']);
      expect(fs.existsSync(path.join(w.transcripts, `${sessionId}.jsonl`))).toBe(true);
      expect(fs.lstatSync(placeholder).isDirectory()).toBe(true);
      const launcher = await recordedLauncher(w.stateDirectory);
      const [oldRecord] = fs.readdirSync(w.stateDirectory).filter((name) => name.endsWith('.json'));
      expect(finishedTasks(w)).toEqual([]);
      original.child.kill('SIGKILL');
      expect((await original.completion).signal).toBe('SIGKILL');
      await eventually(() => !alive(launcher), 'the killed CLI’s contained launcher to die', 5_000);
      expect(fs.existsSync(placeholder)).toBe(true);
      expect(fs.existsSync(path.join(w.stateDirectory, oldRecord!))).toBe(true);
      resume = continuation(runId, 'What did you remember?');
      const { status, output } = await w.run('always', ['--in-process', '--resume', conversation, 'Continue']);
      expect(status, output).toBe(0);
      expect(agentSessions(w).map((fact) => fact['externalSessionId'])).toEqual([sessionId, sessionId]);
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'resume')
          .map((event) => event['sessionId']),
      ).toEqual([sessionId]);
      expect(finishedTasks(w).map((fact) => [fact.taskId, fact.result.kind])).toEqual([
        [runId, 'interrupted'],
        [runId, 'completed'],
      ]);
      expect(sent(w)).toContain('Recalled PRICKLY-PEAR.');
      expect(fs.existsSync(placeholder)).toBe(false);
      expect(fs.existsSync(path.join(w.stateDirectory, oldRecord!))).toBe(false);
      expect(fs.readdirSync(path.join(w.stateDirectory, 'runs'))).toEqual([]);
    },
  );

  it.each(['missing', 'different'] as const)(
    'does not silently switch sessions when resuming Claude (%s)',
    { timeout: 120_000 },
    async (kind) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let resume: Call | undefined;
      const w = await world(({ main }) => {
        if (main === 0) return { calls: [background({ task: script([{ remember: 'PLUM' }, { say: 'Saved.' }]) })] };
        if (resume) {
          const call = resume;
          resume = undefined;
          return { calls: [call] };
        }
        return { text: 'NOTED' };
      });
      const first = await w.run('always');
      expect(first.status, first.output).toBe(0);
      const [session] = agentSessions(w);
      const runId = String(session?.['taskId']);
      const transcript = path.join(w.transcripts, `${session?.['externalSessionId']}.jsonl`);
      expect(fs.existsSync(transcript)).toBe(true);
      if (kind === 'missing') fs.unlinkSync(transcript);
      resume = continuation(runId, `scenario:script ${JSON.stringify({ init: { session_id: 'wrong-session-id' } })}`);
      const second = await w.run('always', ['--resume', String(session?.conversation), 'Continue']);
      expect(second.status, second.output).toBe(0);
      expect(agentSessions(w)).toHaveLength(1);
      if (kind === 'missing') {
        expect(w.agentEvents().filter((event) => event['event'] === 'start')).toHaveLength(1);
        expect(sent(w)).toContain('no longer has this session in the current workspace');
      } else {
        expect(
          finishedTasks(w).map((fact) => fact.result.kind),
          `${second.output}\n${JSON.stringify(w.facts().slice(-10))}`,
        ).toEqual(['completed', 'failed']);
        expect(sent(w)).toContain('opened a different session instead of resuming');
      }
      expect(sent(w)).toContain('start a new run without continue_run_id');
    },
  );

  it('refuses filesystem-wide globs and globs that climb above a wildcard', { timeout: 180_000 }, async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
    const w = await world(
      once(
        background({
          task: script([
            { tool: 'Glob', input: { pattern: '/**' } },
            { tool: 'Glob', input: { pattern: '/*' } },
            { tool: 'Glob', input: { pattern: '*.md' } }, // Break the refusal streak.
            { tool: 'Glob', input: { pattern: '*/../../x/*' } },
            { tool: 'Glob', input: { pattern: '~/*/../../x/*' } },
            { tool: 'Glob', input: { pattern: '*.md' } },
            { tool: 'Glob', input: { pattern: '*\\..' } },
            { tool: 'Glob', input: { pattern: '*/\\../x' } },
            { tool: 'Glob', input: { pattern: '*.md' } },
            { tool: 'Glob', input: { pattern: '*/\\.\\./x' } },
            { say: 'Searches decided.' },
          ]),
        }),
      ),
    );
    const { status, output } = await w.run('off');
    expect(status, output).toBe(0);
    expect(w.outcomes(), sent(w).slice(-4_000)).toEqual([
      '0:deny',
      '1:deny',
      '2:allow',
      '3:deny',
      '4:deny',
      '5:allow',
      '6:deny',
      '7:deny',
      '8:allow',
      '9:deny',
    ]);
    const reasons = refusals(w);
    expect(reasons).toHaveLength(7);
    for (const reason of reasons) expect(reason).toContain("a search of / reaches Term2's credential floor");
    expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
  });

  it(
    'runs a background explorer in Ask mode: workspace searches pass, its own background work and sandbox escape are refused by policy',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(
        once(
          background({
            task: script([
              // No native search tool here: each is decided as a native read of the directories it walks.
              { tool: 'Glob', input: { pattern: '**/*.md' } },
              // Claude's own background work outlives the turn; refused by policy, and Claude carries on.
              { tool: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
              { tool: 'Agent', input: { description: 'look', prompt: 'look around', run_in_background: true } },
              // An allowed call between: three refusals in a row reach the refusal limit, which stops a run.
              { tool: 'Grep', input: { pattern: 'hello', output_mode: 'content' } },
              // Claude Code's own sandbox is always off inside Term2's: the flag means nothing, so it is refused too.
              { tool: 'Bash', input: { command: 'ls', dangerouslyDisableSandbox: true } },
              { tool: 'Task', input: { description: 'look', prompt: 'look around', subagent_type: 'Explore' } },
              { say: 'Explored in the background.' },
            ]),
          }),
        ),
      );
      const { status, output } = await w.run('off');
      expect(status, output).toBe(0);
      expect(
        finishedTasks(w).map((task) => task.result.kind),
        `${output}\n${sent(w).slice(-4_000)}`,
      ).toEqual(['completed']);
      expect(w.outcomes()).toEqual(['0:allow', '1:deny', '2:deny', '3:allow', '4:deny', '5:allow']);
      const reasons = refusals(w);
      expect(reasons).toHaveLength(3);
      for (const reason of reasons.slice(0, 2))
        expect(reason).toContain("Term2 refuses Claude Code's own background work");
      expect(reasons[2]).toContain('Term2 refuses dangerouslyDisableSandbox');
      // A policy refusal is the call's result: no interrupt, one prompt, the run goes on to its answer.
      const answers = w.agentEvents().flatMap((event) => (event['event'] === 'script' ? [event['answer']] : []));
      expect([answers[1], answers[2], answers[4]]).toEqual([
        expect.not.objectContaining({ interrupt: true }),
        expect.not.objectContaining({ interrupt: true }),
        expect.not.objectContaining({ interrupt: true }),
      ]);
      expect(w.agentEvents().filter((event) => event['event'] === 'prompt')).toHaveLength(1);
      expect(sent(w)).toContain('Explored in the background.');
      // The background framing tells Claude its questions reach the delegating agent.
      const initialize = w.agentEvents().find((event) => event['subtype'] === 'initialize');
      expect(JSON.stringify(initialize)).toContain('it reaches the agent that delegated this task');
    },
  );

  it.each([
    [
      'a Grep path',
      (w: { outside: string; workspace: string }) => ({ tool: 'Grep', input: { pattern: 'x', path: w.outside } }),
    ],
    // An absolute pattern inside the workspace does not hide the directory the Glob is given.
    [
      'a Glob path beside an absolute workspace pattern',
      (w: { outside: string; workspace: string }) => ({
        tool: 'Glob',
        input: { pattern: `${w.workspace}/*.md`, path: w.outside },
      }),
    ],
  ])(
    'fails a background explorer in Ask mode when a foreground Task searches outside the workspace (%s)',
    { timeout: 180_000 },
    async (_label, outsideStep) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const late: { step?: unknown } = {};
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  task: script([
                    {
                      tool: 'Task',
                      input: { description: 'Search for text', prompt: 'Search the fixture', run_in_background: false },
                      nested: [{ tool: 'Grep', input: { pattern: 'hello', path: 'README.md' } }, late.step],
                    },
                    { say: 'Never reached.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      late.step = outsideStep(w);
      const { output } = await w.run('off');
      const [task] = finishedTasks(w);
      expect(task?.result.kind, output).toBe('failed');
      expect(task?.result.error?.message).toMatch(/needed approval; a background run can't ask$/);
      // The outside search never got an answer: the run failed while it waited, and Claude was interrupted.
      expect(w.outcomes()).toEqual(['0:allow', '0:allow']);
    },
  );

  it(
    'decides the same outside search in Unattended through the reviewer, and the workspace one by policy',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let outside = '';
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  task: script([
                    { tool: 'Glob', input: { pattern: '*.md' } },
                    { tool: 'Glob', input: { pattern: '*.txt', path: outside } },
                    { say: 'Both searched.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      outside = w.outside;
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      expect(w.outcomes()).toEqual(['0:allow', '1:allow']);
      expect(sent(w)).toContain('Both searched.');
    },
  );

  it(
    "asks the parent model a background run's question and gives Claude its answer",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(({ messages, main }) => {
        if (main === 0)
          return {
            calls: [
              background({
                name: 'asker',
                task: script([
                  { ask: { question: 'Which color?', options: ['Red', 'Blue'] } },
                  { say: 'Done asking.' },
                ]),
              }),
            ],
          };
        const last = text(messages.at(-1)!);
        const question = /messageId: (\S+) \| target: (\S+)/.exec(last);
        if (last.includes('question pending') && question)
          return {
            calls: [
              {
                name: 'run_code',
                args: {
                  description: 'Answer the question',
                  code: `return await tools.send_message(${JSON.stringify({
                    target: question[2],
                    reply_to: question[1],
                    message: 'Blue',
                  })});`,
                },
              },
            ],
          };
        return { text: 'NOTED' };
      });
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(sent(w)).toContain('question: Which color? Choices: Red; Blue; or answer in your own words.');
      const answer = w.agentEvents().find((event) => event['event'] === 'script')?.['answer'];
      expect(answer).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which color?': 'Blue' } } });
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      expect(sent(w)).toContain('Done asking.');
    },
  );

  it(
    "records each prompt's usage as subscription spend that maxUnpricedTokens does not count",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      // A ceiling the agent's usage alone would pass many times over, were it unpriced API spend.
      const w = await world(once(background({ task: script([{ say: 'Explored.' }]) })), {
        agent: { runBudget: { maxUnpricedTokens: 10 } },
      });
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      const facts = w.facts();
      const branch = facts.find((fact) => fact['type'] === 'branch_started') as { branchId: string } | undefined;
      const costs = facts.filter((fact) => fact['type'] === 'request_cost_recorded') as unknown as {
        record: { requestId: string; provider: string; model: string; usage?: Record<string, number> };
      }[];
      const agent = costs.filter((fact) => fact.record.provider === 'claude');
      expect(agent.map((fact) => fact.record.requestId)).toEqual([`${branch!.branchId}:1`]);
      // The turn's share of the cumulative modelUsage (main and side model), cache reads counted once.
      expect(agent[0]!.record.usage).toEqual({
        prompt_tokens: 135,
        completion_tokens: 10,
        cache_read_tokens: 100,
        reasoning_tokens: 2,
        total_tokens: 145,
      });
      const unpriced = facts.flatMap((fact) => {
        const evidence = (fact as { evidence?: { evidence?: { dimension?: string; used?: number } } }).evidence
          ?.evidence;
        return fact['type'] === 'budget_observed' && evidence?.dimension === 'unpriced_tokens' ? [evidence.used] : [];
      });
      expect(unpriced.length).toBeGreaterThan(0);
      expect(unpriced.every((used) => used === 0)).toBe(true);
    },
  );
});
