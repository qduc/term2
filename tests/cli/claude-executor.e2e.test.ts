/**
 * The Claude Code executor through the built CLI (docs/plans/subagents/claude-code-external-agent.md §8, Phase 5a): a
 * loopback root model calls `run_subagent` with `executor: "claude"`, and the scripted stream-json CLI
 * (tests/fixtures/claude-agent/fake-claude.mjs), driven by the real Agent SDK, stands in for `claude` behind the real
 * containment launcher. Each case checks who decided each of Claude's calls (the fixture logs the answer it got) and
 * what the root model was told.
 *
 * The credential and outside paths in the scripts are data: the fixture only reports them as tool calls and runs
 * nothing a test does not script, and HOME is a scratch directory.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeProjectSlug } from '../../src/delegation/external/claude/index.js';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';
import { createTestChildEnv, spawnTerminal, testCliPath, type TerminalSession } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'claude-agent', 'fake-claude.mjs');

type Step = Record<string, unknown>;
type Mode = 'off' | 'unattended' | 'always';

let session: TerminalSession | null = null;
let server: http.Server | null = null;
let target: http.Server | null = null;
let root = '';
const roots = new Set<string>();
const removeRoot = (dir: string) => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  roots.delete(dir);
};

afterEach(async () => {
  session?.dispose();
  await session?.waitForExit(10_000).catch(() => undefined);
  session = null;
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  target?.closeAllConnections();
  await new Promise<void>((resolve) => (target ? target.close(() => resolve()) : resolve()));
  target = null;
  if (root) removeRoot(root);
  root = '';
});

afterAll(() => {
  for (const dir of [...roots]) removeRoot(dir);
});

/** The root model: one `run_subagent` call on the first request, "NOTED" after; what it was sent. */
function startProvider(scenario: unknown): Promise<{ baseUrl: string; toolResults: string[]; tools: unknown[] }> {
  const toolResults: string[] = [];
  const tools: unknown[] = [];
  let posts = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages?: { role: string; content?: unknown }[]; tools?: unknown[] };
      for (const message of parsed.messages ?? [])
        if (message.role === 'tool') toolResults.push(String(message.content));
      posts += 1;
      if (posts === 1) tools.push(...(parsed.tools ?? []));
      const args = {
        execution: 'foreground',
        role: 'explorer',
        executor: 'claude',
        task: `scenario:script ${JSON.stringify(scenario)}`,
      };
      const delta =
        posts === 1
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_claude',
                  type: 'function',
                  function: { name: 'run_subagent', arguments: JSON.stringify(args) },
                },
              ],
            }
          : { role: 'assistant', content: 'NOTED' };
      const id = `chatcmpl-${posts}`;
      const frames = [
        { id, choices: [{ delta }] },
        { id, choices: [{ delta: {}, finish_reason: posts === 1 ? 'tool_calls' : 'stop' }] },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ baseUrl: `http://127.0.0.1:${port}/v1`, toolResults, tools });
    });
  });
}

type RunOptions = {
  /** What `claude auth status --json` prints. */
  readonly auth?: Record<string, unknown>;
  /** Leave Claude Code off: the session must look exactly as without this feature. */
  readonly disabled?: true;
  /** Symbolic links to create in the workspace, name → target. */
  readonly links?: Readonly<Record<string, string>>;
  readonly webSearch?: boolean;
  readonly submission?: string;
  /** A failing `setpriv` first on PATH makes the containment probe fail, without changing the runner. */
  readonly noContainment?: true;
};

async function run(
  mode: Mode,
  scenario: readonly Step[] | { steps: readonly Step[]; onGrant?: readonly Step[]; bridgeInitSource?: string },
  options: RunOptions = {},
) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-claude-executor-')));
  roots.add(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fixture":"login"}\n');
  const workspace = path.join(root, 'w');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Workspace rule: FIXTURE-AGENTS-MD.\n');
  for (const [name, target] of Object.entries(options.links ?? {})) fs.symlinkSync(target, path.join(workspace, name));
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const bin = path.join(root, 'bin');
  if (options.noContainment) {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'setpriv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  const agentLog = path.join(home, '.claude', 'projects', claudeProjectSlug(workspace), 'fake-claude.log');
  if (options.noContainment) fs.mkdirSync(path.dirname(agentLog), { recursive: true });
  const wrapper = path.join(root, 'claude');
  const auth = options.auth ? `FAKE_CLAUDE_AUTH='${JSON.stringify(options.auth)}' ` : '';
  fs.writeFileSync(wrapper, `#!/bin/sh\n${auth}exec '${process.execPath}' '${fixture}' "$@"\n`, { mode: 0o755 });
  // `@HOME@` in a step is this run's scratch home (never the real one: the scripted CLI refuses that).
  const { baseUrl, toolResults, tools } = await startProvider(
    JSON.parse(JSON.stringify(scenario).replaceAll('@HOME@', home)),
  );
  const env = createTestChildEnv({
    HOME: home,
    ...(options.noContainment ? { PATH: `${bin}:${process.env.PATH}` } : {}),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(root, 'd'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: path.join(root, 'conversations'),
    DISABLE_LOGGING: '1',
    CI: 'false',
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, disabledProviders: getProviderIds() },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: false },
      shell: { autoApproveMode: mode },
      ...(options.webSearch ? { webSearch: { provider: 'searxng', searxng: { baseUrl } } } : {}),
      ...(options.disabled
        ? {}
        : {
            externalAgents: {
              claude: {
                enabled: true,
                command: wrapper,
                ...(options.noContainment ? { confinement: 'preferred' } : {}),
                env: { FAKE_CLAUDE_LOG: agentLog },
              },
            },
          }),
    }),
  );
  session = spawnTerminal('node', [builtCli, '-m', 'mockprov/mock-alpha'], {
    cwd: workspace,
    env,
    cols: 120,
    rows: 40,
  });
  await session.waitForOutput('/ commands │ @ paths │ ! shell', 60_000);
  session.write(options.submission ?? 'delegate it');
  // sleep-ok: the text and Enter must arrive as two reads (in one, Enter is taken as text, as in
  // background-approval-stop.e2e.test.ts); 200 ms keeps them apart under load.
  await new Promise((resolve) => setTimeout(resolve, 200));
  session.write('\r');
  const agentEvents = () =>
    fs.existsSync(agentLog)
      ? fs
          .readFileSync(agentLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  const conversations = path.join(root, 'conversations');
  const facts = () =>
    (fs.existsSync(conversations) ? fs.readdirSync(conversations, { recursive: true, encoding: 'utf8' }) : [])
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) => fs.readFileSync(path.join(conversations, name), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line) as { fact?: Record<string, unknown> } & Record<string, unknown>)
      .map((entry) => entry.fact ?? entry);
  return {
    home,
    toolResults,
    tools,
    agentEvents,
    refusals: () =>
      facts()
        .filter((fact) => fact['type'] === 'task_interaction_closed')
        .flatMap((fact) => {
          const decision = (fact['resolution'] as { decision?: { kind?: string; reason?: string } }).decision;
          return decision?.kind === 'deny' && decision.reason ? [decision.reason] : [];
        }),
    facts,
    outcomes: () =>
      agentEvents().flatMap((event) => (event.event === 'script' ? [`${event.index}:${event.outcome}`] : [])),
    prompts: () => agentEvents().filter((event) => event.event === 'prompt').length,
  };
}

const CREDENTIAL = '~/.claude/.credentials.json';

describe.skipIf(process.platform !== 'linux')('Claude Code executor', () => {
  it(
    'uses native web policy and retries a WebFetch only after the live srt network grant',
    { timeout: 120_000 },
    async () => {
      let httpHits = 0;
      target = http.createServer((_req, res) => {
        httpHits++;
        res.end('fixture loopback page');
      });
      await new Promise<void>((resolve) => target!.listen(0, '127.0.0.1', resolve));
      const port = (target.address() as { port: number }).port;
      const destination = `127.0.0.1:${port}`;
      const fetch = (url: string) => ({
        tool: 'WebFetch',
        input: { url, prompt: 'Summarize the fixture' },
        fetch: true,
      });
      const loopback = fetch(`http://${destination}/fixture`);
      const w = await run(
        'off',
        {
          steps: [
            fetch('https://platform.claude.com/'),
            fetch(`http://myhost:${port}/fixture`),
            loopback,
            { say: 'The first fetch was blocked.' },
          ],
          onGrant: [
            loopback,
            {
              tool: 'WebSearch',
              input: { query: 'search fixture', mode: 'default', allowed_domains: ['docs.example'] },
            },
          ],
        },
        { webSearch: true },
      );
      let offset = 0;
      const allow = async (action: string, detail: string) => {
        await session!.waitFor(
          () => {
            const next = session!.getVisibleOutput().slice(offset);
            const approval = next.lastIndexOf(`wants to run: ${action}`);
            return (
              approval !== -1 && next.slice(approval).includes(detail) && next.slice(approval).includes('1 allow once')
            );
          },
          `${action} approval for ${detail}`,
          { timeoutMs: 30_000, failOn: ['NOTED'] },
        );
        if (action === 'sandbox_network_access') expect(httpHits).toBe(0);
        offset = session!.getVisibleOutput().length;
        session!.write('1');
      };
      await allow('web_fetch', 'platform.claude.com');
      await allow('web_fetch', 'myhost');
      await allow('web_fetch', destination);
      await allow('sandbox_network_access', String(port));
      await allow('web_fetch', destination);
      await allow('web_search', 'search fixture');
      await session!.waitForOutput('NOTED', 60_000);

      expect(w.outcomes()).toEqual(['0:allow', '1:allow', '2:allow', '0:allow', '1:allow']);
      expect(w.agentEvents().filter((event) => event.event === 'web-fetch')).toMatchObject([
        { url: 'https://platform.claude.com/', failed: true },
        { url: `http://myhost:${port}/fixture`, failed: true },
        { url: `http://${destination}/fixture`, failed: true },
        { url: `http://${destination}/fixture`, failed: false, output: 'fixture loopback page' },
      ]);
      expect(httpHits).toBe(1);
      const prompts = w.agentEvents().filter((event) => event.event === 'prompt');
      expect(prompts).toHaveLength(2);
      expect(String(prompts[1]?.text)).toContain(`Term2 granted network access to ${destination}`);
      expect(String(prompts[1]?.text)).not.toMatch(/myhost|platform\.claude\.com|docs\.example/);
      const approvals = w.facts().filter((fact) => fact.type === 'task_interaction_opened');
      expect(approvals).toHaveLength(6);
      expect(approvals.filter((fact) => JSON.stringify(fact).includes('sandbox_network_access'))).toHaveLength(1);
    },
  );

  it(
    'serves only the run-bound SDK bridge, with one-use permissions and exact provenance',
    { timeout: 120_000 },
    async () => {
      const search = { mcp: 'term2_search_session', input: { query: 'zebra-quartz', limit: 1 } };
      const token = `ghp_${'t'.repeat(36)}`;
      const clippedToken = `ghs_${'q'.repeat(36)}`;
      // A raw 300-character snippet would cut the second token before a post-snippet redactor could recognize it.
      const submission = `${`The codeword is ZEBRA-QUARTZ. ${token}`.padEnd(288, '.')} ${clippedToken}`;
      const w = await run(
        'off',
        [
          { ...search, raw: true },
          { ...search, source: 'project' },
          { ...search, source: 'missing' },
          { ...search, alias: 'term2_deadbeefcafe' },
          { ...search, input: { ...search.input, decoy: true } },
          { ...search, probeMutation: { query: 'zebra-quartz', limit: 2 } },
          { mcp: 'term2_report_progress', input: { message: 'VERIFIED BRIDGE PROGRESS' } },
          { say: 'Bridge done.' },
        ],
        { submission },
      );
      await session!.waitForOutput('NOTED', 60_000);
      const events = w.agentEvents();
      const init = events.find((event) => event.subtype === 'initialize')?.initialize as { sdkMcpServers: string[] };
      expect(init.sdkMcpServers).toEqual([expect.stringMatching(/^term2_[0-9a-f]{12}$/)]);
      expect(events.find((event) => event.event === 'start')?.argv).toContain('--strict-mcp-config');
      expect(events.find((event) => event.event === 'mcp-tools')?.tools).toEqual([
        'term2_report_progress',
        'term2_search_session',
      ]);
      expect(w.outcomes()).toEqual(['1:deny', '2:deny', '3:deny', '4:deny', '5:allow', '6:allow']);
      const hooks = events.filter((event) => event.event === 'hook');
      expect(hooks.map((event) => event.decision)).toEqual(Array(6).fill('ask'));
      const results = events.filter((event) => event.event === 'mcp-result');
      expect(results.map((event) => event.variant)).toEqual(['raw', 'mutated', 'approved', 'replayed', 'approved']);
      for (const denied of [results[0], results[1], results[3]]) {
        expect(denied?.answer).toMatchObject({ mcp_response: { result: { isError: true } } });
        expect(JSON.stringify(denied)).not.toContain('The codeword is ZEBRA-QUARTZ.');
      }
      const approvedResult = JSON.stringify(results[2]?.answer);
      expect(approvedResult).toContain('The codeword is ZEBRA-QUARTZ. [REDACTED GitHub token]');
      expect(approvedResult).not.toContain(token);
      expect(approvedResult).not.toContain(clippedToken.slice(0, 10));
      expect(JSON.stringify(results[4]?.answer)).toContain('Progress reported.');
      expect(w.toolResults.join('\n')).toContain('Bridge done.');
      expect(w.facts().filter((fact) => fact.type === 'task_interaction_opened')).toHaveLength(0);
    },
  );

  it('fails the launch canary for the right bridge name with foreign provenance', { timeout: 120_000 }, async () => {
    const w = await run('always', { bridgeInitSource: 'project', steps: [{ say: 'Should not be seen.' }] });
    await session!.waitForOutput('NOTED', 60_000);
    expect(w.toolResults.join('\n')).toMatch(/MCP server term2_[0-9a-f]{12}.*which Term2 did not configure/);
    expect(w.outcomes()).toEqual([]);
  });

  it(
    'decides foreground Agent calls as native would in Ask mode: workspace reads pass, outside asks, login is refused',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const world = await run('off', [
        {
          tool: 'Agent',
          input: { description: 'Look at files', prompt: 'Check the fixture', subagent_type: 'Explore' },
          nested: [
            { say: 'Descendant prose stays out of the parent report.' },
            { tool: 'Read', input: { file_path: 'README.md' } },
            { tool: 'Read', input: { file_path: '/etc/hostname' } },
            { tool: 'Read', input: { file_path: CREDENTIAL } },
          ],
        },
        { say: 'Explored.' },
      ]);
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('Claude Code (explorer)');
      expect(session!.getVisibleOutput()).toContain('wants to read outside the workspace with read_file');
      expect(session!.getVisibleOutput()).toContain('/etc/hostname');
      // The read outside the workspace is the only call that asks; answer it once its prompt takes keys.
      await session!.waitForOutput('1 allow once', 30_000);
      session!.write('1');

      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow', '1:allow', '2:allow', '3:deny']);
      const [task] = world.agentEvents().filter((event) => event.event === 'task-state');
      expect(task).toMatchObject({ subtype: 'task_started', is_backgrounded: false });
      expect(world.agentEvents().filter((event) => event.event === 'hook')).toMatchObject([
        { tool: 'Agent', decision: 'ask' },
        ...Array.from({ length: 3 }, () => ({ tool: 'Read', decision: 'ask', agent_id: task?.task_id })),
      ]);
      expect(
        world
          .agentEvents()
          .filter((event) => event.event === 'script')
          .slice(1),
      ).toMatchObject(Array.from({ length: 3 }, () => ({ parent_tool_use_id: task?.tool_use_id })));
      // Claude carried on after the policy refusal in the same turn: one prompt, no continuation.
      expect(world.prompts()).toBe(1);
      expect(world.toolResults.join('\n')).toContain('Explored.');
      expect(world.toolResults.join('\n')).not.toContain('Descendant prose stays out');
      const [refusal] = world.refusals();
      expect(refusal).toContain(
        `${path.join(world.home, '.claude', '.credentials.json')} is on Term2's credential floor`,
      );
      // The role framing carries exactly the project instructions a native subagent gets (D-C4).
      const initialize = world.agentEvents().find((event) => event['subtype'] === 'initialize');
      expect(JSON.stringify(initialize)).toContain('FIXTURE-AGENTS-MD');
      expect(JSON.stringify(initialize)).toContain('You are running as a Term2 explorer subagent');
    },
  );

  it('refuses Agent launch overrides and asks about an unrecognized wrapper shape', { timeout: 120_000 }, async () => {
    const input = { description: 'Look at files', prompt: 'Check the fixture', run_in_background: false };
    const forbid = (tool: string, override: Record<string, unknown>) => ({ tool, input: { ...input, ...override } });
    const read = { tool: 'Read', input: { file_path: 'README.md' } };
    const w = await run('always', [
      forbid('Agent', { isolation: 'worktree' }),
      forbid('Task', { isolation: 'remote' }),
      read,
      forbid('Agent', { model: 'haiku' }),
      forbid('Task', { effort: 'high' }),
      read,
      forbid('Agent', { mode: 'dontAsk' }),
      forbid('Agent', { description: 42 }),
      { say: 'Overrides did not launch.' },
    ]);
    await session!.waitForOutput('1 allow once', 60_000);
    expect(session!.getVisibleOutput()).toContain('wants to run: claude.agent');
    expect(w.outcomes()).toEqual(['0:deny', '1:deny', '2:allow', '3:deny', '4:deny', '5:allow', '6:deny']);
    expect(w.refusals()).toEqual([
      expect.stringContaining('isolation'),
      expect.stringContaining('isolation'),
      expect.stringContaining('model'),
      expect.stringContaining('effort'),
      expect.stringContaining('mode'),
    ]);
    session!.write('1');
    await session!.waitForOutput('NOTED', 60_000);
    expect(w.outcomes().at(-1)).toBe('7:allow');
    expect(w.toolResults.join('\n')).toContain('Overrides did not launch.');
  });

  it(
    'refuses the Agent wrapper without containment, but still supervises plain reads',
    { timeout: 120_000 },
    async () => {
      const w = await run(
        'always',
        [
          { tool: 'Task', input: { description: 'Look at files', prompt: 'Check the fixture' }, nested: [] },
          { tool: 'Read', input: { file_path: 'README.md' } },
          { say: 'Only the supervised read ran.' },
        ],
        { noContainment: true },
      );
      await session!.waitForOutput('1 allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('wants to run: claude.read');
      expect(w.outcomes()).toEqual(['0:deny']);
      expect(w.refusals()).toEqual([expect.stringContaining('requires containment')]);
      expect(w.agentEvents().some((event) => event.event === 'task-state')).toBe(false);
      session!.write('1');
      await session!.waitForOutput('NOTED', 60_000);
      expect(w.outcomes()).toEqual(['0:deny', '1:allow']);
    },
  );

  it("puts a foreground question to a person in Term2's question UI", { timeout: 120_000 }, async () => {
    const world = await run('off', [
      { ask: { question: 'Which color?', options: ['Red', 'Blue'] } },
      { say: 'Asked.' },
    ]);
    await session!.waitForOutput('Something else… (type your answer)', 60_000);
    expect(session!.getVisibleOutput()).toContain('Which color?');
    session!.write('2');
    await session!.waitForOutput('NOTED', 60_000);
    const answer = world.agentEvents().find((event) => event['event'] === 'script')?.['answer'];
    expect(answer).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which color?': 'Blue' } } });
    expect(world.toolResults.join('\n')).toContain('Asked.');
  });

  it(
    "redacts a token in the CLI's error text in the persisted turn end and the parent's report",
    { timeout: 120_000 },
    async () => {
      const token = 'sk-ant-oat01-' + 'Z'.repeat(40);
      const world = await run('off', [{ error: 'invalid_request', text: `API Error: 400 ${token}` }]);
      await session!.waitForOutput('NOTED', 60_000);
      // The branch's own facts ride inside branch_event; the task script names the token, so only the ends are read.
      const ends = world
        .facts()
        .map((fact) => (fact['type'] === 'branch_event' ? (fact['fact'] as Record<string, unknown>) : fact))
        .filter((fact) => fact['type'] === 'turn_ended' && fact['error'] !== undefined);
      expect(ends.length).toBeGreaterThan(0);
      expect(JSON.stringify(ends)).toContain('[REDACTED Anthropic token]');
      expect(JSON.stringify(ends)).not.toContain(token);
      expect(world.toolResults.join('\n')).toContain('[REDACTED Anthropic token]');
      expect(world.toolResults.join('\n')).not.toContain(token);
    },
  );

  it("ends the run on a person's refusal and tells the parent why", { timeout: 120_000 }, async () => {
    const world = await run('off', [
      { tool: 'Read', input: { file_path: '/etc/hostname' } },
      { say: 'Should not be said.' },
    ]);
    await session!.waitForOutput('1 allow once', 60_000);
    session!.write('n');
    await session!.waitForOutput('Why?', 30_000);
    session!.write('not that file');
    // sleep-ok: the reason and Enter must arrive as two reads (in one, Enter is taken as text, as in
    // background-approval-stop.e2e.test.ts); 200 ms keeps them apart under load.
    await new Promise((resolve) => setTimeout(resolve, 200));
    session!.write('\r');
    await session!.waitForOutput('NOTED', 60_000);
    const answer = world.agentEvents().find((event) => event['event'] === 'script')?.['answer'];
    expect(answer).toMatchObject({ behavior: 'deny', interrupt: true });
    const report = world.toolResults.join('\n');
    expect(report).toContain('The user rejected an action, so the run ended: not that file');
    expect(report).not.toContain('Should not be said.');
  });

  it(
    'bypasses a projected call in Always but still refuses the floor, and asks a person for a decoy key',
    {
      timeout: 120_000,
    },
    async () => {
      const world = await run('always', [
        { tool: 'Bash', input: { command: 'rm -rf /tmp/term2-claude-e2e-outside-dir' } },
        // This session offers no glob tool (search runs through the shell), so only the Always bypass approves it.
        { tool: 'Glob', input: { pattern: '*.md' } },
        { tool: 'Bash', input: { command: `cat ${CREDENTIAL}` } },
        // Judged as `ls` by a lax reading, this would pass; an extra key keeps it from being projected at all.
        {
          tool: 'Task',
          input: { description: 'List fixture files', prompt: 'List files', run_in_background: false },
          nested: [{ tool: 'Bash', input: { command: 'ls', sandbox: false } }],
        },
        { say: 'Tried.' },
      ]);
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('claude.bash');
      session!.write('\r');
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow', '1:allow', '2:deny', '3:allow', '0:allow']);
      expect(world.toolResults.join('\n')).toContain('Tried.');
    },
  );

  it(
    'refuses in Always every route to the login the floor can resolve, and lets workspace searches pass',
    { timeout: 120_000 },
    async () => {
      // A refusal limit stops a run at three refusals in a row, so an allowed workspace search follows every two.
      // `proc2` and `pidroot` are workspace links to /proc/2 and /proc/2/root: inside srt's PID namespace that is the
      // agent's own root, which Term2's process cannot resolve.
      const allowed = (tool: 'Glob' | 'Grep'): Step =>
        tool === 'Glob' ? { tool, input: { pattern: '{*.md,docs/*}' } } : { tool, input: { pattern: 'hello' } };
      const world = await run(
        'always',
        [
          { tool: 'Read', input: { file_path: '/proc/2/root@HOME@/.claude/.credentials.json' } },
          { tool: 'Grep', input: { pattern: 'sk-ant', path: '/proc/2/root@HOME@' } },
          allowed('Glob'),
          { tool: 'Glob', input: { pattern: '**/.credentials.json', path: '/proc/2/root@HOME@' } },
          { tool: 'Read', input: { file_path: 'proc2/.//..//2/root@HOME@/.claude/.credentials.json' } },
          allowed('Grep'),
          { tool: 'Read', input: { file_path: 'pidroot@HOME@/.claude/.credentials.json' } },
          { tool: 'Glob', input: { pattern: '{@HOME@/.claude/*,x}' } },
          allowed('Glob'),
          { tool: 'Glob', input: { pattern: '{a,~/.claude}/*' } },
          { tool: 'Grep', input: { pattern: 'sk-ant', path: '~' } },
          allowed('Grep'),
          { tool: 'Glob', input: { pattern: '~/.claude/**' } },
          { say: 'Searched.' },
        ],
        { links: { proc2: '/proc/2', pidroot: '/proc/2/root' } },
      );
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(
        [
          'deny',
          'deny',
          'allow',
          'deny',
          'deny',
          'allow',
          'deny',
          'deny',
          'allow',
          'deny',
          'deny',
          'allow',
          'deny',
        ].map((outcome, index) => `${index}:${outcome}`),
      );
      const refusals = world.refusals();
      expect(refusals.filter((reason) => reason.includes("another process's view (/proc)"))).toHaveLength(5);
      expect(refusals.filter((reason) => reason.includes("reaches Term2's credential floor"))).toHaveLength(4);
      expect(world.toolResults.join('\n')).toContain('Searched.');
    },
  );

  it('stops an Unattended run at the refusal limit', { timeout: 120_000 }, async () => {
    const read = { tool: 'Read', input: { file_path: CREDENTIAL } };
    const world = await run('unattended', [read, read, read, read, { say: 'Never reached.' }]);
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.outcomes()).toEqual(['0:deny', '1:deny', '2:deny']);
    const result = world.toolResults.join('\n');
    expect(result).not.toContain('Never reached.');
    expect(result).toContain('Status: interrupted');
  });

  it(
    'refuses a launch whose login expires within the margin, telling the user to refresh it',
    {
      timeout: 120_000,
    },
    async () => {
      const world = await run('off', [{ say: 'Never.' }], {
        auth: {
          loggedIn: true,
          authMethod: 'claude.ai',
          apiProvider: 'firstParty',
          loginExpiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
      });
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.toolResults.join('\n')).toContain('Run `claude` once in a terminal to refresh your login');
      expect(world.agentEvents().filter((event) => event['event'] === 'start')).toEqual([]);
    },
  );

  it('refuses an API-key login', { timeout: 120_000 }, async () => {
    const world = await run('off', [{ say: 'Never.' }], {
      auth: { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' },
    });
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.toolResults.join('\n')).toContain('never on an API key');
  });

  it(
    'offers no executor while Claude Code is off, and names it in the schema once on',
    { timeout: 120_000 },
    async () => {
      const off = await run('off', [{ say: 'x' }], { disabled: true });
      await session!.waitForOutput('NOTED', 60_000);
      const offTool = JSON.stringify(off.tools.find((tool) => JSON.stringify(tool).includes('"run_subagent"')));
      expect(offTool).not.toContain('executor');
      expect(offTool).not.toContain('Claude Code');
      session?.dispose();
      await session?.waitForExit(10_000).catch(() => undefined);
      server?.closeAllConnections();
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      removeRoot(root);
      const on = await run('off', [{ say: 'On.' }]);
      await session!.waitForOutput('NOTED', 60_000);
      const onTool = JSON.stringify(on.tools.find((tool) => JSON.stringify(tool).includes('"run_subagent"')));
      expect(onTool).toContain('\\"claude\\" runs explorer, reviewer or worker (background only, pinned worktree)');
      expect(onTool).toContain('a worker runs only in the background in a pinned worktree');
      expect(onTool).not.toContain('antigravity');
    },
  );
});
