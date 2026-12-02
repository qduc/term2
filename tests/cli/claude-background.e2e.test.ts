/**
 * Claude Code in the background (docs/plans/subagents/claude-code-external-agent.md §8, Phase 5b): a background
 * explorer through the built headless CLI, its question to the parent model, Claude's own background work refused by
 * policy, its searches decided as a native subagent's, and its usage recorded as subscription spend. A loopback root
 * model answers by rule from what it was sent; the scripted stream-json CLI (tests/fixtures/claude-agent/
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
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claudeProjectSlug } from '../../src/delegation/external/claude/index.js';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';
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

type World = Awaited<ReturnType<typeof world>>;

/** A scratch HOME with `~/.claude`, a workspace, a directory outside it, settings and the root model. */
async function world(brain: Brain, options: { readonly agent?: object } = {}) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-claude-bg-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  for (const dir of [path.join(home, '.claude'), workspace, outside, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fixture":"login"}\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  const agentLog = path.join(home, '.claude', 'projects', claudeProjectSlug(workspace), 'fake-claude.log');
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
  /** One headless Term2 process; it exits once its background runs have settled and been reported. */
  const run = async (mode: Mode) => {
    const child = spawn('node', [builtCli, '--approval-mode', mode, 'Start'], {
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
  const facts = () =>
    (fs.existsSync(conversations) ? fs.readdirSync(conversations, { recursive: true, encoding: 'utf8' }) : [])
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) => fs.readFileSync(path.join(conversations, name), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line) as { fact?: Record<string, unknown> } & Record<string, unknown>)
      .map((entry) => entry.fact ?? entry);
  return {
    home,
    workspace,
    outside,
    seen,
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

describe.skipIf(process.platform !== 'linux')('Claude Code in the background', () => {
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
    'fails a background explorer in Ask mode at a search outside the workspace (%s), as a native background child',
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
                    { tool: 'Grep', input: { pattern: 'hello', path: 'README.md' } },
                    late.step,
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
      expect(w.outcomes()).toEqual(['0:allow']);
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
