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
import { probeContainment } from '../../src/delegation/external/containment.js';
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
  if (root) removeRoot(root);
  root = '';
});

afterAll(() => {
  for (const dir of [...roots]) removeRoot(dir);
});

/** The root model: one `run_subagent` call on the first request, "NOTED" after; what it was sent. */
function startProvider(steps: readonly Step[]): Promise<{ baseUrl: string; toolResults: string[]; tools: unknown[] }> {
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
        task: `scenario:script ${JSON.stringify(steps)}`,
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
};

async function run(mode: Mode, steps: readonly Step[], options: RunOptions = {}) {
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
  const agentLog = path.join(home, '.claude', 'projects', claudeProjectSlug(workspace), 'fake-claude.log');
  const wrapper = path.join(root, 'claude');
  const auth = options.auth ? `FAKE_CLAUDE_AUTH='${JSON.stringify(options.auth)}' ` : '';
  fs.writeFileSync(wrapper, `#!/bin/sh\n${auth}exec '${process.execPath}' '${fixture}' "$@"\n`, { mode: 0o755 });
  // `@HOME@` in a step is this run's scratch home (never the real one: the scripted CLI refuses that).
  const { baseUrl, toolResults, tools } = await startProvider(
    JSON.parse(JSON.stringify(steps).replaceAll('@HOME@', home)),
  );
  const env = createTestChildEnv({
    HOME: home,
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
      ...(options.disabled
        ? {}
        : { externalAgents: { claude: { enabled: true, command: wrapper, env: { FAKE_CLAUDE_LOG: agentLog } } } }),
    }),
  );
  session = spawnTerminal('node', [builtCli, '-m', 'mockprov/mock-alpha'], {
    cwd: workspace,
    env,
    cols: 120,
    rows: 40,
  });
  await session.waitForOutput('/ commands │ @ paths │ ! shell', 60_000);
  session.write('delegate it');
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
    'decides every call as native would in Ask mode: reads in the workspace pass, outside asks, the login file is refused',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const world = await run('off', [
        { tool: 'Read', input: { file_path: 'README.md' } },
        { tool: 'Read', input: { file_path: '/etc/hostname' } },
        { tool: 'Read', input: { file_path: CREDENTIAL } },
        { say: 'Explored.' },
      ]);
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('Claude Code (explorer)');
      // The read outside the workspace is the only call that asks; answer it once its prompt takes keys.
      await session!.waitForOutput('1 allow once', 30_000);
      session!.write('1');

      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow', '1:allow', '2:deny']);
      // Claude carried on after the policy refusal in the same turn: one prompt, no continuation.
      expect(world.prompts()).toBe(1);
      expect(world.toolResults.join('\n')).toContain('Explored.');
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
        { tool: 'Bash', input: { command: 'ls', dangerouslyDisableSandbox: true } },
        { say: 'Tried.' },
      ]);
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('claude.bash');
      session!.write('\r');
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow', '1:allow', '2:deny', '3:allow']);
      expect(world.toolResults.join('\n')).toContain('Tried.');
    },
  );

  it(
    'refuses a search rooted at or above the login file in Always, by resolved root, and lets a workspace search pass',
    {
      timeout: 120_000,
    },
    async () => {
      const world = await run('always', [
        { tool: 'Grep', input: { pattern: 'sk-ant', path: '~' } },
        { tool: 'Glob', input: { pattern: '~/.claude/**' } },
        { tool: 'Grep', input: { pattern: 'hello' } },
        { tool: 'Glob', input: { pattern: '*.md' } },
        { say: 'Searched.' },
      ]);
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:deny', '1:deny', '2:allow', '3:allow']);
      expect(world.refusals().join('\n')).toContain("reaches Term2's credential floor");
      expect(world.toolResults.join('\n')).toContain('Searched.');
    },
  );

  // Three refusals end a run (the refusal limit), so each run holds at most three; `proc2` and `pidroot` are workspace
  // links to /proc/2 and /proc/2/root, which Term2's own process cannot resolve (another PID namespace's view).
  const procRuns: readonly (readonly [string, readonly Step[], readonly string[], number, number])[] = [
    [
      'Read, Grep and Glob through /proc/2/root',
      [
        { tool: 'Read', input: { file_path: '/proc/2/root@HOME@/.claude/.credentials.json' } },
        { tool: 'Grep', input: { pattern: 'sk-ant', path: '/proc/2/root@HOME@' } },
        { tool: 'Glob', input: { pattern: '**/.credentials.json', path: '/proc/2/root@HOME@' } },
      ],
      ['0:deny', '1:deny', '2:deny'],
      3,
      0,
    ],
    [
      'a workspace link into /proc (`..` climbs from the link target) and a brace alternative naming the login',
      [
        { tool: 'Read', input: { file_path: 'proc2/.//..//2/root@HOME@/.claude/.credentials.json' } },
        { tool: 'Read', input: { file_path: 'pidroot@HOME@/.claude/.credentials.json' } },
        { tool: 'Glob', input: { pattern: '{@HOME@/.claude/*,x}' } },
      ],
      ['0:deny', '1:deny', '2:deny'],
      2,
      1,
    ],
    [
      'a home-relative brace alternative, and lets a workspace brace glob pass',
      [
        { tool: 'Glob', input: { pattern: '{a,~/.claude}/*' } },
        { tool: 'Glob', input: { pattern: '{*.md,docs/*}' } },
        { say: 'Searched.' },
      ],
      ['0:deny', '1:allow'],
      0,
      1,
    ],
  ];
  for (const [what, steps, outcomes, viaProc, viaFloor] of procRuns) {
    it(`refuses ${what}, in Always`, { timeout: 120_000 }, async () => {
      const world = await run('always', steps, { links: { proc2: '/proc/2', pidroot: '/proc/2/root' } });
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(outcomes);
      // Each refusal's own reason: the one that reaches the limit goes on to list the earlier ones.
      const refusals = world.refusals().map((reason) => reason.split('\n')[0]!);
      expect(refusals.filter((reason) => reason.includes("another process's view (/proc)"))).toHaveLength(viaProc);
      expect(refusals.filter((reason) => reason.includes("reaches Term2's credential floor"))).toHaveLength(viaFloor);
    });
  }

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
      expect(onTool).toContain('\\"claude\\" runs explorer or reviewer (foreground only) on Claude Code');
      expect(onTool).not.toContain('antigravity');
    },
  );
});
