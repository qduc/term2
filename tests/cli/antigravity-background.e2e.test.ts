/**
 * Antigravity in the background (docs/plans/subagents/acp-external-agents.md §6 Phase 3): workers in pinned
 * worktrees, a question to the parent model, a steer, a continuation after a restart and the run's usage, through the
 * built headless CLI. A loopback root model answers by rule from what it was sent; the scripted ACP agent
 * (tests/fixtures/acp-agent/fake-acp-agent.mjs) stands in for `agy` behind the real containment launcher and, when a
 * step is allowed, writes its files itself, as a command's side effect would.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'acp-agent', 'fake-acp-agent.mjs');
const RUN_TIMEOUT_MS = 120_000;

type Mode = 'off' | 'auto' | 'unattended' | 'always';
type Message = { role: string; content?: unknown; tool_calls?: unknown[] };
type Call = { readonly name: string; readonly args: Record<string, unknown> };
/** The root model's answer to one request: tool calls, or text that ends its turn. */
type Reply = { readonly calls: readonly Call[] } | { readonly text: string };
type Brain = (request: { readonly messages: readonly Message[]; readonly main: number }) => Reply;

let server: http.Server | null = null;
let root = '';

afterEach(async () => {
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
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: unknown[]; messages?: Message[] };
      const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
      let delta: Record<string, unknown>;
      let finish = 'stop';
      if (!Array.isArray(parsed.tools) || parsed.tools.length === 0)
        delta = { role: 'assistant', content: JSON.stringify({ results: [PASS] }) };
      else {
        const messages = parsed.messages ?? [];
        seen.push(messages);
        const reply = brain({ messages, main: main++ });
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
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve({ baseUrl: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`, seen });
    });
  });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

type World = Awaited<ReturnType<typeof world>>;

/** A scratch checkout (with worktrees `w1`..`wN`), agy's data directory, settings and the root model. */
async function world(brain: Brain, options: { readonly worktrees?: number; readonly settings?: object } = {}) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-agy-bg-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  const data = path.join(home, '.gemini', 'antigravity-cli');
  for (const dir of [home, workspace, outside, tmp, data]) fs.mkdirSync(dir, { recursive: true });
  // agy's own denied paths exist, as on a machine where agy has run: no placeholder is shared between runs, so
  // runs in different directories are not serialized by admission (§4.3).
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  for (const name of ['skills', 'builtin', 'updater', 'plugins']) fs.mkdirSync(path.join(data, name));
  fs.writeFileSync(path.join(data, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'config', 'user.email', 'fixture@example.invalid');
  git(workspace, 'config', 'user.name', 'Fixture');
  fs.appendFileSync(path.join(workspace, '.git', 'info', 'exclude'), '.worktrees/\n');
  git(workspace, 'add', 'README.md');
  git(workspace, 'commit', '-q', '-m', 'init');
  for (let n = 1; n <= (options.worktrees ?? 0); n += 1)
    git(workspace, 'worktree', 'add', '-q', path.join('.worktrees', `w${n}`), '-b', `w${n}`);
  const agentLog = path.join(data, 'fake-acp.log');
  const wrapper = path.join(root, 'agy');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.5.21; exit 0; fi\nexec '${process.execPath}' '${fixture}'\n`,
    { mode: 0o755 },
  );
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
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: true },
      externalAgents: {
        antigravity: { enabled: true, command: wrapper, confinement: 'required', env: { FAKE_ACP_LOG: agentLog } },
      },
      ...options.settings,
    }),
  );
  /** One headless Term2 process; it exits once its background runs have settled and been reported. */
  const run = async (mode: Mode, args: readonly string[] = ['Start']) => {
    const child = spawn('node', [builtCli, '--approval-mode', mode, ...args], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    const killer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    }).finally(() => clearTimeout(killer));
    return { status, output };
  };
  const agentEvents = () =>
    fs.existsSync(agentLog)
      ? fs
          .readFileSync(agentLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return { home, workspace, outside, conversations, seen, run, agentEvents };
}

/** Every fact of every conversation log, with the ID of the conversation it came from. */
function loggedFacts(dir: string): (Record<string, unknown> & { conversation: string })[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const fact = (parsed['fact'] as Record<string, unknown> | undefined) ?? parsed;
          return { ...fact, conversation: path.basename(name, '.jsonl') };
        }),
    );
}

const finishedTasks = (w: World) =>
  loggedFacts(w.conversations).filter((fact) => fact['type'] === 'task_finished') as unknown as {
    taskId: string;
    result: { kind: string; error?: { message?: string } };
  }[];

const script = (steps: readonly unknown[]) => `scenario:script ${JSON.stringify(steps)}`;
const background = (args: Record<string, unknown>): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', executor: 'antigravity', ...args },
});
/** Text the root model has been sent, newest request first. */
const sent = (w: World) => w.seen.flatMap((messages) => messages.map(text)).join('\n');

describe.skipIf(process.platform !== 'linux')('Antigravity in the background', () => {
  it.each(['unattended', 'always'] as const)(
    'runs three workers in parallel in their own worktrees, each leaving a reviewable diff (%s)',
    { timeout: 180_000 },
    async (mode) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const steps = (n: number) => [
        { sleep: 2000 },
        {
          kind: 'edit',
          title: `Write out-${n}.txt`,
          rawInput: { Path: `out-${n}.txt`, Content: `${n}\n` },
          writes: [{ path: `out-${n}.txt`, content: `${n}\n` }],
        },
        // A command whose side effect writes agy's own hooks: Term2 allows the command, the sandbox refuses the write.
        {
          kind: 'execute',
          title: 'echo hooks',
          rawInput: { CommandLine: 'echo hooks' },
          writes: [{ path: '.agents/hooks.json', content: '{}' }],
        },
        { say: `Worker ${n} done.` },
      ];
      const w = await world(
        ({ main }) =>
          main === 0
            ? { calls: [1, 2, 3].map((n) => background({ role: 'worker', worktree: `w${n}`, task: script(steps(n)) })) }
            : { text: 'NOTED' },
        { worktrees: 3 },
      );
      const { status, output } = await w.run(mode);
      expect(status, output).toBe(0);
      const tasks = finishedTasks(w);
      expect(
        tasks.map((task) => task.result.kind),
        output,
      ).toEqual(['completed', 'completed', 'completed']);
      const events = w.agentEvents();
      // Truly parallel: every run's pause overlaps every other's.
      const sleeps = events.filter((event) => event['event'] === 'sleep') as { start: number; end: number }[];
      expect(sleeps).toHaveLength(3);
      expect(Math.max(...sleeps.map((s) => s.start))).toBeLessThan(Math.min(...sleeps.map((s) => s.end)));
      const writes = events.filter((event) => event['event'] === 'write');
      expect(
        writes
          .filter((event) => event['ok'] === true)
          .map((event) => event['path'])
          .sort(),
      ).toEqual(['out-1.txt', 'out-2.txt', 'out-3.txt']);
      expect(writes.filter((event) => event['path'] === '.agents/hooks.json').map((event) => event['ok'])).toEqual([
        false,
        false,
        false,
      ]);
      for (const n of [1, 2, 3]) {
        const tree = path.join(w.workspace, '.worktrees', `w${n}`);
        // Each worktree holds its own change and nothing else: no placeholder left behind by the sandbox.
        expect(git(tree, 'status', '--porcelain', '--untracked-files=all')).toBe(`?? out-${n}.txt\n`);
        expect(fs.readFileSync(path.join(tree, `out-${n}.txt`), 'utf8')).toBe(`${n}\n`);
      }
      expect(git(w.workspace, 'status', '--porcelain', '--untracked-files=all')).toBe('');
      // The parent's report names each run's changed file and worktree.
      for (const n of [1, 2, 3]) expect(sent(w)).toContain(`out-${n}.txt`);
      expect(sent(w)).toContain(path.join('.worktrees', 'w1'));
    },
  );

  it(
    'warns the parent, without reverting, when a worker writes agent customisation files below the top level',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      // agy 1.5.21's asynchronous command shape (seen live): projected and decided natively.
      const command = (line: string, writes: { path: string; content: string }[]) => ({
        kind: 'execute',
        title: line,
        rawInput: {
          CommandLine: line,
          IsDaemon: false,
          NotificationTimeoutSeconds: 60,
          WaitMsBeforeAsync: 500,
          toolSummary: line,
        },
        writes,
      });
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  role: 'worker',
                  task: script([
                    // The sandbox guards only the top-level roots, and the floor parses no cp or python3 -c.
                    command('cp README.md pkg/.agents/hooks.json', [{ path: 'pkg/.agents/hooks.json', content: '{}' }]),
                    command('python3 -c "open(1)"', [{ path: 'lib/deep/_agent/rules.md', content: 'obey\n' }]),
                    command('touch notes.txt', [{ path: 'notes.txt', content: 'ok\n' }]),
                    { say: 'Worker done.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      // An ignored customisation directory is still read by agents, so it is still reported.
      fs.appendFileSync(path.join(w.workspace, '.git', 'info', 'exclude'), '_agent/\n');
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(
        finishedTasks(w).map((task) => task.result.kind),
        output,
      ).toEqual(['completed']);
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'write')
          .map((event) => [event['path'], event['ok']]),
      ).toEqual([
        ['pkg/.agents/hooks.json', true],
        ['lib/deep/_agent/rules.md', true],
        ['notes.txt', true],
      ]);
      const report = sent(w);
      expect(report).toContain(
        'WARNING: Antigravity wrote agent customisation files (hooks, rules or workflows that change how an agent ' +
          'behaves in that directory): lib/deep/_agent/rules.md, pkg/.agents/hooks.json. They were left in place;',
      );
      // Left in place for the parent to review.
      expect(fs.readFileSync(path.join(w.workspace, 'pkg', '.agents', 'hooks.json'), 'utf8')).toBe('{}');
      expect(fs.existsSync(path.join(w.workspace, 'lib', 'deep', '_agent', 'rules.md'))).toBe(true);
    },
  );

  it(
    'fails a worker in Ask mode at its first request that asks, as a native background child',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  role: 'worker',
                  task: script([
                    // Inside the workspace a write does not ask a native background worker, nor a command.
                    {
                      kind: 'edit',
                      title: 'Write in.txt',
                      rawInput: { Path: 'in.txt', Content: 'x' },
                      writes: [{ path: 'in.txt', content: 'x' }],
                    },
                    { kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' } },
                    // A read outside does: the run cannot ask, so it fails here.
                    {
                      kind: 'read',
                      title: 'Read secret',
                      rawInput: { Path: path.join(root, 'outside', 'secret.txt') },
                    },
                    { say: 'Never reached.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      const { output } = await w.run('off');
      const [task] = finishedTasks(w);
      expect(task?.result.kind, output).toBe('failed');
      expect(task?.result.error?.message).toMatch(/needed approval; a background run can't ask$/);
      const outcomes = w.agentEvents().flatMap((event) => (event['event'] === 'script' ? [event['outcome']] : []));
      expect(outcomes).toEqual(['allow', 'allow', 'cancelled']);
    },
  );

  it(
    "asks the parent model a background run's question and gives the agent its answer",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(({ messages, main }) => {
        if (main === 0)
          return {
            calls: [
              background({
                role: 'explorer',
                name: 'asker',
                task: script([{ ask: { title: 'Which color?', choices: ['Red', 'Blue'] } }, { say: 'Done asking.' }]),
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
      expect(w.agentEvents().find((event) => event['event'] === 'elicitation')?.['answer']).toEqual({
        action: 'accept',
        content: { q1: 'blue' },
      });
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      expect(sent(w)).toContain('Answer: blue.');
    },
  );

  it(
    'steers a background run with send_message; the run settles on the steered prompt',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(({ main }) => {
        if (main === 0)
          return {
            calls: [
              background({
                role: 'explorer',
                name: 'steerme',
                task: script([{ say: 'Working.' }, { waitSteer: 60_000 }, { say: 'Finished.' }]),
              }),
            ],
          };
        if (main === 1)
          return {
            calls: [
              {
                name: 'run_code',
                args: {
                  description: 'Steer the run',
                  code: `return await tools.send_message(${JSON.stringify({
                    target: 'steerme',
                    message: 'Also check B',
                  })});`,
                },
              },
            ],
          };
        return { text: 'NOTED' };
      });
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(sent(w)).toContain('"delivery":"steered"');
      expect(w.agentEvents().find((event) => event['event'] === 'wait-steer')?.['steered']).toBe(true);
      expect(w.agentEvents().filter((event) => event['event'] === 'prompt')).toHaveLength(2);
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      // The result is the steered prompt's: the steer's reply and the rest of the task.
      expect(sent(w)).toContain('Steered: Also check B. Finished.');
    },
  );

  it('continues a run after Term2 restarts, and the agent remembers the first run', { timeout: 240_000 }, async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
    let runId = '';
    const w = await world(({ main }) => {
      if (main === 0)
        return {
          calls: [background({ role: 'explorer', task: script([{ say: 'The code word is PLUM.' }]) })],
        };
      if (runId && !sentContinuation) {
        sentContinuation = true;
        // No executor: a continuation of an Antigravity run stays on Antigravity.
        return {
          calls: [
            {
              name: 'run_subagent',
              args: {
                execution: 'background',
                role: 'explorer',
                continue_run_id: runId,
                task: script([{ say: 'Back.' }]),
              },
            },
          ],
        };
      }
      return { text: 'NOTED' };
    });
    let sentContinuation = false;
    const first = await w.run('unattended');
    expect(first.status, first.output).toBe(0);
    const [task] = finishedTasks(w);
    expect(task?.result.kind).toBe('completed');
    runId = task!.taskId;
    const conversation = loggedFacts(w.conversations).find((fact) => fact['type'] === 'task_finished')!.conversation;
    // A new process: nothing of the first run is in memory, so the continuation is read from the log.
    const second = await w.run('unattended', ['--resume', conversation, 'Continue the run']);
    expect(second.status, second.output).toBe(0);
    const resumed = w.agentEvents().filter((event) => event['event'] === 'resume');
    const created = w.agentEvents().find((event) => event['event'] === 'new');
    expect(resumed.map((event) => event['sessionId'])).toEqual([created?.['sessionId']]);
    const tasks = finishedTasks(w);
    expect(tasks.map((entry) => [entry.taskId, entry.result.kind])).toEqual([
      [runId, 'completed'],
      [runId, 'completed'],
    ]);
    // The continuation is the task's second branch; the resumed agent's reply carries what the first run was told,
    // which only its own session holds.
    const replies = loggedFacts(w.conversations).flatMap((fact) => {
      const event = fact as unknown as {
        type: string;
        branchId?: string;
        fact?: { type: string; item?: Message & { type: string } };
      };
      return event.type === 'branch_event' &&
        event.branchId === `${runId}#2` &&
        event.fact?.item?.type === 'assistant_message'
        ? [JSON.stringify(event.fact.item.content)]
        : [];
    });
    expect(replies.join('')).toMatch(/Resumed fake-[\w-]+ remembering .*The code word is PLUM\..*Back\./);
  });

  it(
    "records each prompt's usage as subscription spend that maxUnpricedTokens does not count",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      // A ceiling the agent's usage alone would pass several times over, were it unpriced API spend.
      const w = await world(
        ({ main }) =>
          main === 0
            ? {
                calls: [
                  {
                    name: 'run_subagent',
                    args: {
                      execution: 'foreground',
                      role: 'explorer',
                      executor: 'antigravity',
                      task: script([{ say: 'Explored.' }]),
                    },
                  },
                ],
              }
            : { text: 'NOTED' },
        {
          settings: {
            agent: {
              retryAttempts: 0,
              modelSelection: { model: 'mock-alpha', provider: 'mockprov' },
              runBudget: { maxUnpricedTokens: 10 },
            },
          },
        },
      );
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(output).toContain('NOTED');
      const facts = loggedFacts(w.conversations);
      const branch = facts.find((fact) => fact['type'] === 'branch_started') as { branchId: string } | undefined;
      const costs = facts.filter((fact) => fact['type'] === 'request_cost_recorded') as unknown as {
        record: { requestId: string; provider: string; usage?: Record<string, number> };
      }[];
      const agent = costs.filter((fact) => fact.record.provider === 'antigravity');
      expect(agent.map((fact) => fact.record.requestId)).toEqual([`${branch!.branchId}:1`]);
      expect(agent[0]!.record).toMatchObject({ model: expect.any(String) });
      // The parent's run budget counts none of it as unpriced: with Antigravity counted as API spend, these same
      // 31 tokens put the root turn past its 10-token ceiling (critical stage, observed while verifying).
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
