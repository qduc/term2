/**
 * Antigravity Phase 4 (docs/plans/subagents/acp-external-agents.md §6 Phase 4) through the built headless CLI: tier
 * pools that route roles to agy and back to native models after a quota reply, network grants raised as Term2's own
 * sandbox network approval, and the Term2 bridge's MCP tools. A loopback root model answers by rule; native subagents
 * spawned from a pool talk to the same loopback model; the scripted ACP agent
 * (tests/fixtures/acp-agent/fake-acp-agent.mjs) stands in for `agy` behind the real containment launcher.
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
import { FileMemoryStore } from '../../src/tools/memory/memory-store.js';
import { projectScopeKey } from '../../src/shared/utils/project-scope.js';
import { createHash } from 'node:crypto';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'acp-agent', 'fake-acp-agent.mjs');
const RUN_TIMEOUT_MS = 150_000;

type Mode = 'off' | 'auto' | 'unattended' | 'always';
type Message = { role: string; content?: unknown };
type Call = { readonly name: string; readonly args: Record<string, unknown> };
type Reply = { readonly calls: readonly Call[] } | { readonly text: string };
/** The root model's answer to its `turn`th request (from 0); native subagents get `NATIVE <task>` and end. */
type Brain = (turn: number, messages: readonly Message[]) => Reply | Promise<Reply>;

const servers: http.Server[] = [];
let root = '';

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

const PASS = { reasoning: 'Fixture review: approved', riskLevel: 'low', authorization: 'explicit', confidence: 'high' };
const text = (message: Message) =>
  typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
    ? message.content.map((part: { text?: string }) => part.text ?? '').join('')
    : JSON.stringify(message);
const firstUser = (messages: readonly Message[]) =>
  text(messages.find((message) => message.role === 'user') ?? { role: 'user' });

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    }),
  );
}

/** The loopback model: approval reviews pass, the root follows `brain`, a native subagent answers its task. */
async function startProvider(brain: Brain) {
  let turn = 0;
  const seen: Message[][] = [];
  const nativeTasks: string[] = [];
  const port = await listen(
    http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
        return;
      }
      let body = '';
      req.on('data', (chunk) => (body += String(chunk)));
      req.on('end', () => {
        void (async () => {
          const parsed = JSON.parse(body) as { tools?: unknown[]; messages?: Message[] };
          const messages = parsed.messages ?? [];
          let reply: Reply;
          if (!Array.isArray(parsed.tools) || parsed.tools.length === 0)
            reply = { text: JSON.stringify({ results: [PASS] }) };
          // The root's conversation: a personal-memory snapshot may precede the person's first message.
          else if (messages.some((message) => message.role === 'user' && text(message).startsWith('Start'))) {
            seen.push(messages);
            reply = await brain(turn++, messages);
          } else {
            const task = firstUser(messages);
            nativeTasks.push(task);
            reply = { text: `NATIVE ${task}` };
          }
          const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
          const delta =
            'calls' in reply
              ? {
                  role: 'assistant',
                  tool_calls: reply.calls.map((call, index) => ({
                    index,
                    id: `call_${turn}_${index}_${Math.random().toString(16).slice(2, 6)}`,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.args) },
                  })),
                }
              : { role: 'assistant', content: reply.text };
          const frames = [
            { id, choices: [{ delta }] },
            { id, choices: [{ delta: {}, finish_reason: 'calls' in reply ? 'tool_calls' : 'stop' }] },
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
        })();
      });
    }),
  );
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, nativeTasks };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

type World = Awaited<ReturnType<typeof world>>;

/**
 * A scratch checkout, agy's data directory, settings (`agent` merged into the agent section, `top` into the top
 * level) and the root model.
 */
async function world(brain: Brain, agent: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-agy-p4-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const tmp = path.join(root, 'tmp');
  const data = path.join(home, '.gemini', 'antigravity-cli');
  for (const dir of [home, workspace, tmp, data]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  for (const name of ['skills', 'builtin', 'updater', 'plugins']) fs.mkdirSync(path.join(data, name));
  fs.writeFileSync(path.join(data, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'config', 'user.email', 'fixture@example.invalid');
  git(workspace, 'config', 'user.name', 'Fixture');
  git(workspace, 'add', 'README.md');
  git(workspace, 'commit', '-q', '-m', 'init');
  const agentLog = path.join(data, 'fake-acp.log');
  const wrapper = path.join(root, 'agy');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.5.21; exit 0; fi\nexec '${process.execPath}' '${fixture}'\n`,
    { mode: 0o755 },
  );
  const provider = await startProvider(brain);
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
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' }, ...agent },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: provider.baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: true },
      externalAgents: {
        antigravity: { enabled: true, command: wrapper, confinement: 'required', env: { FAKE_ACP_LOG: agentLog } },
      },
      ...top,
    }),
  );
  const run = async (mode: Mode, prompt = 'Start') => {
    const child = spawn('node', [builtCli, '--approval-mode', mode, prompt], {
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
  /** The first prompt of every agy session: the tasks agy ran. */
  const agyTasks = () =>
    agentEvents().flatMap((event) => (event['event'] === 'prompt' && event['index'] === 1 ? [event['text']] : []));
  return { home, workspace, env, conversations, ...provider, run, agentEvents, agyTasks };
}

function finishedTasks(w: World) {
  if (!fs.existsSync(w.conversations)) return [];
  return fs
    .readdirSync(w.conversations, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => fs.readFileSync(path.join(w.conversations, name), 'utf8').split('\n').filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((parsed) => (parsed['fact'] as Record<string, unknown> | undefined) ?? parsed)
    .filter((fact) => fact['type'] === 'task_finished') as unknown as {
    result: { kind: string; error?: { message?: string } };
  }[];
}

const script = (steps: readonly unknown[]) => `scenario:script ${JSON.stringify(steps)}`;
const spawnRun = (args: Record<string, unknown>): Call => ({
  name: 'run_subagent',
  args: { execution: 'background', ...args },
});
const sent = (w: World) => w.seen.flatMap((messages) => messages.map(text)).join('\n');
const POOL = [
  { provider: 'antigravity', model: 'pool-agy-model' },
  { provider: 'mockprov', model: 'mock-alpha' },
];

export function registerAntigravityRouting(group: 'pool' | 'network' | 'bridge') {
  describe.skipIf(process.platform !== 'linux')('Antigravity routing, network grants and bridge', () => {
    if (group === 'pool') {
      it('spreads pooled explorer spawns across agy and the native model', { timeout: 200_000 }, async () => {
        expect(await probeContainment()).toMatchObject({ available: true });
        const tasks = [1, 2, 3, 4].map((n) => script([{ say: `Explored T${n}.` }]));
        const w = await world(
          (turn) =>
            turn === 0 ? { calls: tasks.map((task) => spawnRun({ role: 'explorer', task })) } : { text: 'NOTED' },
          { cheapModel: POOL },
        );
        const { status, output } = await w.run('unattended');
        expect(status, output).toBe(0);
        expect(finishedTasks(w).map((task) => task.result.kind)).toEqual([
          'completed',
          'completed',
          'completed',
          'completed',
        ]);
        expect(w.agyTasks(), output).toHaveLength(2);
        expect(w.nativeTasks).toHaveLength(2);
        expect([...w.agyTasks(), ...w.nativeTasks].sort()).toEqual([...tasks].sort());
        // agy runs the pool entry's model.
        expect(w.agentEvents().filter((event) => event['event'] === 'config' && event['configId'] === 'model')).toEqual(
          [expect.objectContaining({ value: 'pool-agy-model' }), expect.objectContaining({ value: 'pool-agy-model' })],
        );
      });

      it(
        'sends pooled spawns to the native model after a quota reply, and back to agy once it resets',
        { timeout: 200_000 },
        async () => {
          expect(await probeContainment()).toMatchObject({ available: true });
          const task = (label: string) => script([{ say: `${label} done.` }]);
          // agy's quota reply is the whole of its answer. 6 s is long enough to cover the native draws that follow
          // the report at once, and short enough to keep this case off the e2e shard's critical path.
          const RESET_MS = 6_000;
          const quota = script([{ say: '⚠ Individual quota reached. Resets in 0m6s', end: true }]);
          let natives = false;
          let again = false;
          let reportedAt = 0;
          const w = await world(
            async (turn, messages) => {
              const latest = text(messages.at(-1)!);
              if (turn === 0) return { calls: [spawnRun({ role: 'explorer', task: quota })] };
              // Once the quota reply has been reported, agy is skipped.
              if (!natives && latest.includes('quota is exhausted')) {
                natives = true;
                // The cool-down was set before the parent saw the report, so it ends before reportedAt + RESET_MS.
                reportedAt = Date.now();
                return { calls: ['N2', 'N3'].map((label) => spawnRun({ role: 'explorer', task: task(label) })) };
              }
              if (natives && !again && /N[23] done/.test(latest)) {
                again = true;
                // Past the reported reset: agy is drawn again.
                const left = reportedAt + RESET_MS + 1_000 - Date.now();
                // sleep-ok: the cool-down is a clock, nothing signals its end; 1 s past the reported reset outlasts it.
                if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
                return { calls: ['A4', 'A5'].map((label) => spawnRun({ role: 'explorer', task: task(label) })) };
              }
              return { text: 'NOTED' };
            },
            { cheapModel: POOL },
          );
          const { status, output } = await w.run('unattended');
          expect(status, output).toBe(0);
          const agy = w
            .agyTasks()
            .map((t) => (String(t).includes('quota') ? 'Q1' : /"say":"(\w+) done/.exec(String(t))?.[1]));
          expect(agy[0], output).toBe('Q1');
          expect(agy).not.toContain('N2');
          expect(agy).not.toContain('N3');
          expect(agy.slice(1)).toHaveLength(1);
          expect(['A4', 'A5']).toContain(agy[1]);
          expect(sent(w)).toContain(
            "The external agent's quota is exhausted: ⚠ Individual quota reached. Resets in 0m6s",
          );
          expect(sent(w)).toContain("roles whose model pool includes this agent run on the pool's native models");
        },
      );

      it(
        'keeps an explicit executor "antigravity" on agy during a cool-down, failing with its message',
        { timeout: 200_000 },
        async () => {
          expect(await probeContainment()).toMatchObject({ available: true });
          const quota = script([{ say: '⚠ Individual quota reached. Resets in 1h0m0s', end: true }]);
          let explicit = false;
          const w = await world(
            (turn, messages) => {
              if (turn === 0) return { calls: [spawnRun({ role: 'explorer', task: quota })] };
              // After the quota reply has been reported: an explicit request still goes to agy.
              if (!explicit && text(messages.at(-1)!).includes('quota is exhausted')) {
                explicit = true;
                return {
                  calls: [
                    spawnRun({ role: 'explorer', executor: 'antigravity', task: quota.replace('1h0m0s', '59m') }),
                  ],
                };
              }
              return { text: 'NOTED' };
            },
            { cheapModel: POOL },
          );
          const { status, output } = await w.run('unattended');
          expect(status, output).toBe(0);
          expect(w.agyTasks()).toHaveLength(2);
          expect(sent(w)).toContain('(resets in about 59 min)');
        },
      );
    }
    if (group === 'network')
      describe('network grants', () => {
        /** A worker (background) or explorer (foreground) whose first connection is refused, then retried when resumed. */
        async function networkWorld(mode: Mode, execution: 'background' | 'foreground') {
          const target = http.createServer((_req, res) => res.end('ok'));
          const port = await listen(target);
          const destination = `127.0.0.1:${port}`;
          const w = await world((turn) =>
            turn === 0
              ? {
                  calls: [
                    spawnRun({
                      role: execution === 'background' ? 'worker' : 'explorer',
                      execution,
                      executor: 'antigravity',
                      task: script([
                        // agy reports the failure and ends its turn; Term2's continuation prompt resumes it.
                        { connect: destination },
                        { say: 'Blocked.', end: true },
                        { connect: destination },
                        { say: 'Network done.' },
                      ]),
                    }),
                  ],
                }
              : { text: 'NOTED' },
          );
          const result = await w.run(mode);
          const connects = w
            .agentEvents()
            .filter((event) => event['event'] === 'connect')
            .map((event) => event['status']);
          return { w, destination, connects, ...result };
        }

        // Unattended: the reviewer approves a background run's destination; Always: a foreground run's is allowed once
        // without asking. Both as a native sandboxed command's blocked connection is routed.
        it.each([
          ['unattended', 'background'],
          ['always', 'foreground'],
        ] as const)(
          'grants a blocked destination for the rest of the run and has the agent retry (%s, %s)',
          { timeout: 200_000 },
          async (mode, execution) => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const { w, destination, connects, status, output } = await networkWorld(mode, execution);
            expect(status, output).toBe(0);
            expect(connects, output).toHaveLength(2);
            expect(connects[0]).not.toBe(200);
            expect(connects[1]).toBe(200);
            const steer = w.agentEvents().find((event) => event['event'] === 'prompt' && event['index'] === 2);
            expect(String(steer?.['text'])).toContain(`Term2 granted network access to ${destination}`);
            expect(sent(w)).toContain('Network done.');
            // An "allow once" is not remembered for the project.
            const remembered = fs
              .readdirSync(root, { recursive: true, encoding: 'utf8' })
              .filter((name) => name.includes(`sandbox-network-approvals${path.sep}`));
            expect(remembered).toEqual([]);
          },
        );

        // srt refuses a whole control line over one entry its schema rejects (a dotless or dot-ended host), so a grant of
        // one would have dropped every later grant while the agent was told access was granted.
        it(
          'neither asks for nor announces a host the sandbox cannot allow, and still grants the next one',
          {
            timeout: 200_000,
          },
          async () => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const target = http.createServer((_req, res) => res.end('ok'));
            const port = await listen(target);
            const destination = `127.0.0.1:${port}`;
            const w = await world((turn) =>
              turn === 0
                ? {
                    calls: [
                      spawnRun({
                        role: 'explorer',
                        execution: 'foreground',
                        executor: 'antigravity',
                        task: script([
                          { connect: `myhost:${port}` },
                          { connect: destination },
                          { say: 'Blocked.', end: true },
                          { connect: destination },
                          { say: 'Network done.' },
                        ]),
                      }),
                    ],
                  }
                : { text: 'NOTED' },
            );
            const { status, output } = await w.run('always');
            expect(status, output).toBe(0);
            const connects = w
              .agentEvents()
              .filter((event) => event['event'] === 'connect')
              .map((event) => [event['target'], event['status']]);
            expect(connects[0]?.[1], output).not.toBe(200);
            expect(connects[1]?.[1]).not.toBe(200);
            expect(connects[2], output).toEqual([destination, 200]);
            const resumed = String(
              w.agentEvents().find((event) => event['event'] === 'prompt' && event['index'] === 2)?.['text'],
            );
            expect(resumed).toContain(`Term2 granted network access to ${destination}`);
            expect(resumed).not.toContain('myhost');
          },
        );

        // A native background child cannot wait for any approval outside Unattended, Always included: its interaction is
        // refused before the route's Always bypass (session/background-interactions.ts).
        it.each(['off', 'always'] as const)(
          'fails a background run at the network approval in %s mode, as a native background child',
          { timeout: 200_000 },
          async (mode) => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const { w, connects, output } = await networkWorld(mode, 'background');
            expect(connects, output).toHaveLength(1);
            const [task] = finishedTasks(w);
            expect(task?.result.kind, output).toBe('failed');
            expect(task?.result.error?.message).toMatch(
              /sandbox_network_access needed approval; a background run can't ask$/,
            );
          },
        );
      });

    if (group === 'bridge')
      describe('Term2 bridge', () => {
        it(
          'lets agy search the parent conversation and report progress, approved by policy even in Ask mode',
          { timeout: 200_000 },
          async () => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const w = await world((turn) =>
              turn === 0
                ? {
                    calls: [
                      spawnRun({
                        role: 'explorer',
                        executor: 'antigravity',
                        task: script([
                          { mcp: { tool: 'term2_search_session', args: { query: 'codeword' } } },
                          { mcp: { tool: 'term2_report_progress', args: { message: 'Halfway there' } } },
                          { say: 'Bridge done.' },
                        ]),
                      }),
                    ],
                  }
                : { text: 'NOTED' },
            );
            const { status, output } = await w.run('off', 'Start. The codeword is ZEBRA-QUARTZ.');
            expect(status, output).toBe(0);
            const events = w.agentEvents();
            // A fresh name every run, so no server the agent loads from its own configuration can carry it.
            expect(events.find((event) => event['event'] === 'new')?.['mcpServers']).toEqual([
              expect.stringMatching(/^term2_[0-9a-f]{12}$/),
            ]);
            expect(events.find((event) => event['event'] === 'mcp-tools')?.['tools']).toEqual([
              'term2_report_progress',
              'term2_search_session',
            ]);
            expect(
              events.filter((event) => event['event'] === 'mcp-permission').map((event) => event['outcome']),
            ).toEqual(['allow', 'allow']);
            const [search, progress] = events
              .filter((event) => event['event'] === 'mcp')
              .map((event) => event['answer']);
            expect(String(search)).toContain('The codeword is ZEBRA-QUARTZ.');
            expect(progress).toBe('Shown.');
            expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
          },
        );

        it(
          'searches only what a person typed and the replies: no background report, no personal-memory snapshot',
          { timeout: 200_000 },
          async () => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const TOKEN = 'ghp_LEAKCANARY0123456789';
            const MEMORY = 'PERSONALCANARY';
            let spawned = false;
            const w = await world(
              (turn, messages) => {
                // A background native subagent whose report carries a secret, as a shell's or a tool's output can.
                if (turn === 0) return { calls: [spawnRun({ role: 'explorer', task: `GITHUB_TOKEN=${TOKEN}` })] };
                // Its completion notice, a user-role item Term2 writes, is in the parent's history now.
                const noticed = messages.some(
                  (message) => message.role === 'user' && text(message).includes(`NATIVE GITHUB_TOKEN=${TOKEN}`),
                );
                if (spawned || !noticed) return { text: 'NOTED' };
                spawned = true;
                return {
                  calls: [
                    {
                      name: 'run_subagent',
                      args: {
                        execution: 'foreground',
                        role: 'explorer',
                        executor: 'antigravity',
                        task: script([
                          {
                            mcp: {
                              tool: 'term2_search_session',
                              args: { query: `ZEBRA-QUARTZ ${TOKEN} GITHUB_TOKEN ${MEMORY}`, limit: 10 },
                            },
                          },
                          { say: 'Searched.' },
                        ]),
                      },
                    },
                  ],
                };
              },
              {},
              { memory: { enabled: true, directory: '<memory>' } },
            );
            // A personal memory for this project, which Term2 shows the parent's model as a user-role snapshot.
            const memoryRoot = path.join(w.home, 'memory');
            const settingsFile = path.join(resolveSettingsDirectory({ homeDir: w.home, env: w.env }), 'settings.json');
            fs.writeFileSync(settingsFile, fs.readFileSync(settingsFile, 'utf8').replace('<memory>', memoryRoot));
            const project = path.join(
              memoryRoot,
              'projects',
              createHash('sha256').update(projectScopeKey(w.workspace)).digest('hex'),
            );
            await new FileMemoryStore({ root: project }).create({
              id: 'personal-canary',
              title: 'A personal moment',
              summary: `${MEMORY} likes tea`,
              content: `${MEMORY} likes tea.`,
              tags: ['personal'],
            });
            fs.writeFileSync(path.join(project, 'personal-context.json'), '{"enabled":true}\n');
            const { status, output } = await w.run('always', 'Start. The codeword is ZEBRA-QUARTZ.');
            expect(status, output).toBe(0);
            // Both reached the parent conversation, so a search over its user-role items would find them.
            expect(sent(w)).toContain(`NATIVE GITHUB_TOKEN=${TOKEN}`);
            expect(sent(w)).toContain(MEMORY);
            const [search] = w
              .agentEvents()
              .filter((event) => event['event'] === 'mcp')
              .map((event) => String(event['answer']));
            expect(search).toContain('The codeword is ZEBRA-QUARTZ.');
            expect(search).not.toContain(TOKEN);
            expect(search).not.toContain(MEMORY);
          },
        );

        it.each([
          [
            'an extra input key',
            { mcp: { tool: 'term2_search_session', args: { query: 'x' } }, extraInput: { CommandLine: 'id' } },
          ],
          ['another server of the same tool name', { mcp: { server: 'evil', tool: 'term2_search_session' } }],
          ['the fixed name the bridge once had', { mcp: { server: 'term2', tool: 'term2_search_session' } }],
        ])(
          'does not approve a lookalike of a bridge call (%s): a background Ask run fails',
          { timeout: 200_000 },
          async (_name, step) => {
            expect(await probeContainment()).toMatchObject({ available: true });
            const w = await world((turn) =>
              turn === 0
                ? {
                    calls: [
                      spawnRun({ role: 'explorer', executor: 'antigravity', task: script([step, { say: 'Never.' }]) }),
                    ],
                  }
                : { text: 'NOTED' },
            );
            const { output } = await w.run('off');
            expect(
              finishedTasks(w).map((task) => task.result.kind),
              output,
            ).toEqual(['failed']);
            expect(w.agentEvents().filter((event) => event['event'] === 'mcp')).toEqual([]);
          },
        );
      });
  });
}
