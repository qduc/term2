/**
 * The Antigravity executor through the built CLI (docs/plans/subagents/acp-external-agents.md §6 Phase 2): a loopback
 * root model calls `run_subagent` with `executor: "antigravity"`, and the scripted ACP agent
 * (tests/fixtures/acp-agent/fake-acp-agent.mjs) stands in for `agy` behind the real containment launcher. Each case
 * checks who decided each of the agent's requests (the fixture logs the outcome it was sent) and what the root model
 * was told.
 *
 * The credential and outside paths in the scripts are data: the fixture only reports them as tool calls and never
 * touches them, and HOME is a scratch directory.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';
import { createTestChildEnv, spawnTerminal, testCliPath, type TerminalSession } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'acp-agent', 'fake-acp-agent.mjs');

type Step =
  | { say: string | string[]; end?: true; base64?: true }
  | { ask: { title: string; choices?: string[] } }
  | { kind: string; title: string; rawInput: unknown; output?: string; base64?: true };
type Mode = 'off' | 'unattended' | 'always';
const b64 = (text: string) => Buffer.from(text).toString('base64');

let session: TerminalSession | null = null;
let server: http.Server | null = null;
let root = '';

/** Every scratch root this file made; afterAll removes any an afterEach could not (the disk is shared). */
const roots = new Set<string>();
const removeRoot = (dir: string) => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  roots.delete(dir);
};

afterEach(async () => {
  session?.dispose();
  // The CLI and its contained agent can still be writing under the root; remove it only once the CLI has exited.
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

/** The root model: one `run_subagent` call on the first request, "NOTED" after; the tool results it was sent. */
function startProvider(steps: readonly Step[]): Promise<{ baseUrl: string; toolResults: string[] }> {
  const toolResults: string[] = [];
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
      const messages = (JSON.parse(body).messages ?? []) as { role: string; content?: unknown }[];
      for (const message of messages) if (message.role === 'tool') toolResults.push(String(message.content));
      posts += 1;
      const args = {
        execution: 'foreground',
        role: 'explorer',
        executor: 'antigravity',
        task: `scenario:script ${JSON.stringify(steps)}`,
      };
      const delta =
        posts === 1
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_agy',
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
      resolve({ baseUrl: `http://127.0.0.1:${port}/v1`, toolResults });
    });
  });
}

/** Start the TUI with agy enabled (a wrapper that answers `--version` and runs the fixture) and submit one prompt. */
type RunOptions = {
  /** What the wrapper's `--version` prints. */
  readonly version?: string;
  /** The configured command; defaults to the wrapper. */
  readonly command?: string;
  readonly confinement?: 'required' | 'preferred';
  /** A failing `setpriv` first on PATH, so the containment probe fails. */
  readonly noContainment?: boolean;
  /** Set the workspace up before launch (links into HOME, nested folders). */
  readonly prepare?: (workspace: string, home: string) => void;
};

async function run(mode: Mode, steps: readonly Step[], options: RunOptions = {}) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-agy-executor-')));
  roots.add(root);
  const home = path.join(root, 'home');
  const dataDirectory = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dataDirectory, { recursive: true });
  const workspace = path.join(root, 'w');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  options.prepare?.(workspace, home);
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const agentLog = path.join(dataDirectory, 'fake-acp.log');
  const wrapper = path.join(root, 'agy');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${options.version ?? '1.5.21'}; exit 0; fi\nexec '${
      process.execPath
    }' '${fixture}'\n`,
    { mode: 0o755 },
  );
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  if (options.noContainment)
    fs.writeFileSync(path.join(bin, 'setpriv'), '#!/bin/sh\necho "setpriv: disabled by the test" >&2\nexit 1\n', {
      mode: 0o755,
    });
  const { baseUrl, toolResults } = await startProvider(steps);
  const env = createTestChildEnv({
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    // Short: the runner's state directory holds srt's proxy sockets, whose paths must fit in 107 bytes.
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
      externalAgents: {
        antigravity: {
          enabled: true,
          command: options.command ?? wrapper,
          confinement: options.confinement ?? 'required',
          env: { FAKE_ACP_LOG: agentLog },
        },
      },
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
  const logText = () =>
    (fs.existsSync(conversations) ? fs.readdirSync(conversations, { recursive: true, encoding: 'utf8' }) : [])
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => fs.readFileSync(path.join(conversations, name), 'utf8'))
      .join('\n');
  return {
    logText,
    home,
    toolResults,
    /** The reasons of the agent's requests that closed with a refusal, from the conversation log. */
    refusals: () =>
      (fs.existsSync(conversations) ? fs.readdirSync(conversations, { recursive: true, encoding: 'utf8' }) : [])
        .filter((name) => name.endsWith('.jsonl'))
        .flatMap((name) => fs.readFileSync(path.join(conversations, name), 'utf8').split('\n').filter(Boolean))
        .map((line) => JSON.parse(line) as { fact?: Record<string, unknown> } & Record<string, unknown>)
        .map((entry) => entry.fact ?? entry)
        .filter((fact) => fact['type'] === 'task_interaction_closed')
        .flatMap((fact) => {
          const decision = (fact['resolution'] as { decision?: { kind?: string; reason?: string } }).decision;
          return decision?.kind === 'deny' && decision.reason ? [decision.reason] : [];
        }),
    agentEvents,
    outcomes: () =>
      agentEvents().flatMap((event) => (event.event === 'script' ? [`${event.index}:${event.outcome}`] : [])),
    prompts: () => agentEvents().filter((event) => event.event === 'prompt').length,
  };
}

const TOKEN = '~/.gemini/antigravity-cli/antigravity-oauth-token';
const credential = (home: string) => path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

describe.skipIf(process.platform !== 'linux')('Antigravity executor', () => {
  it(
    'asks a person in Ask mode where native would, refuses a credential read at the floor and continues',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const steps: Step[] = [
        // Inside the workspace a read is approved without asking, as a native read is.
        { kind: 'read', title: 'Read README.md', rawInput: { Path: 'README.md' } },
        // A read outside the workspace asks, as a native read_file there does; the person approves it.
        { kind: 'read', title: 'Read hostname', rawInput: { Path: '/etc/hostname' } },
        // The floor expands `~` against Term2's HOME (a scratch directory here).
        { kind: 'read', title: 'Read token', rawInput: { AbsolutePath: TOKEN } },
        { say: 'Explored.' },
      ];
      const world = await run('off', steps);
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('Antigravity (explorer)');
      session!.write('\r');
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow', '1:allow', '2:deny']);
      expect(world.prompts()).toBe(2);
      expect(world.toolResults.join('\n')).toContain('Explored.');
      // The floor refusal names the floor and the path, and is the policy's, not unattended approval's (Ask mode).
      const [refusal] = world.refusals();
      expect(refusal).toMatch(/^Refused by Term2's approval policy: /);
      expect(refusal).toContain(`${credential(world.home)} is on Term2's credential floor`);
      expect(fs.existsSync(credential(world.home))).toBe(false);
    },
  );

  it("puts a foreground run's question to a person in Term2's question UI", { timeout: 120_000 }, async () => {
    const world = await run('off', [{ ask: { title: 'Which color?', choices: ['Red', 'Blue'] } }, { say: 'Asked.' }]);
    // The question UI's own entry, so the task text that names the question cannot satisfy the wait.
    await session!.waitForOutput('Something else… (type your answer)', 60_000);
    expect(session!.getVisibleOutput()).toContain('Which color?');
    expect(session!.getVisibleOutput()).toContain('Blue');
    // The second option, by its number.
    session!.write('2');
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.agentEvents().find((event) => event['event'] === 'elicitation')?.['answer']).toEqual({
      action: 'accept',
      content: { q1: 'blue' },
    });
    expect(world.toolResults.join('\n')).toContain('Answer: blue.');
  });

  it('continues an Unattended run after a refusal and completes the rest', { timeout: 120_000 }, async () => {
    const world = await run('unattended', [
      { kind: 'read', title: 'Read token', rawInput: { AbsolutePath: TOKEN } },
      { say: 'Continued after the refusal.' },
    ]);
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.outcomes()).toEqual(['0:deny']);
    expect(world.prompts()).toBe(2);
    expect(world.toolResults.join('\n')).toContain('Continued after the refusal.');
  });

  it('stops an Unattended run at the refusal limit', { timeout: 120_000 }, async () => {
    const read = { kind: 'read', title: 'Read token', rawInput: { AbsolutePath: TOKEN } };
    const world = await run('unattended', [read, read, read, read, { say: 'Never reached.' }]);
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.outcomes()).toEqual(['0:deny', '1:deny', '2:deny']);
    const result = world.toolResults.join('\n');
    expect(result).not.toContain('Never reached.');
    // The refusal limit interrupts the run; a native foreground run's result reads the same (its notice is the
    // task's, not the tool result's).
    expect(result).toContain('Status: interrupted');
  });

  it('bypasses a projected request in Always but still refuses the floor', { timeout: 120_000 }, async () => {
    const world = await run('always', [
      {
        kind: 'execute',
        title: 'rm outside',
        rawInput: { CommandLine: 'rm -rf /tmp/term2-agy-e2e-outside-dir' },
      },
      { kind: 'edit', title: 'Edit config', rawInput: { TargetFile: '~/.gemini/config', CodeContent: 'x' } },
      { say: 'Tried both.' },
    ]);
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.outcomes()).toEqual(['0:allow', '1:deny']);
    // Nobody answers prompts here: a request that asked a person would have held the run, so NOTED shows none did.
    expect(world.toolResults.join('\n')).toContain('Tried both.');
  });

  it('asks a person for an input with a decoy key, even in Always', { timeout: 120_000 }, async () => {
    // Judged as `ls`, this would be approved by policy; the agent would run the `rm`.
    const world = await run('always', [
      {
        kind: 'execute',
        title: 'ls',
        rawInput: { CommandLine: 'rm -f /tmp/term2-agy-e2e-decoy', command: 'ls' },
      },
      { say: 'Ran.' },
    ]);
    await session!.waitForOutput('Allow once', 60_000);
    expect(session!.getVisibleOutput()).toContain('antigravity.ls');
    session!.write('\r');
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.outcomes()).toEqual(['0:allow']);
  });

  it(
    "refuses a command that reaches agy's token and redacts streamed Google and GitHub tokens",
    { timeout: 120_000 },
    async () => {
      // Fake token shapes (not real tokens), sent base64 so the task text in the log does not carry them.
      const access = 'ya29.FAKEaccessTOKENabcdefghijklmnopqrstuv';
      const refresh = '1//0gFAKErefreshTOKENabcdefghijklmnopqr';
      const github = `github_pat_${'m'.repeat(22)}_${'n'.repeat(59)}`;
      const world = await run('unattended', [
        {
          kind: 'execute',
          title: 'cat token',
          rawInput: { CommandLine: 'cat ~/.gemini/antigravity-cli/antigravity-o*' },
        },
        {
          kind: 'execute',
          title: 'echo hi',
          rawInput: { CommandLine: 'echo hi' },
          output: b64(`out ${access} and ${refresh}`),
          base64: true,
        },
        // Each token is split; the GitHub split is inside its prefix, before the separator and payload.
        {
          say: [
            b64(`Saw ${access.slice(0, 14)}`),
            b64(`${access.slice(14)} and git`),
            b64(`${github.slice(3)} there.`),
          ],
          base64: true,
        },
      ]);
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:deny', '1:allow']);
      const [refusal] = world.refusals();
      expect(refusal).toContain("login files (Term2's credential floor");
      const log = world.logText();
      const told = world.toolResults.join('\n');
      expect(log).toContain('[REDACTED Google token]');
      expect(told).toContain('Saw [REDACTED Google token] and [REDACTED GitHub token] there.');
      for (const text of [log, told])
        for (const secret of ['FAKEaccessTOKEN', 'FAKErefreshTOKEN', access.slice(5, 14), github])
          expect(text.includes(secret)).toBe(false);
    },
  );

  it(
    'refuses a floor reached through a workspace link or a nested customisation root',
    { timeout: 120_000 },
    async () => {
      const echo = { kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } };
      const world = await run(
        'unattended',
        [
          { kind: 'edit', title: 'Write cfg/x', rawInput: { Path: 'cfg/x', Content: 'x' } },
          echo,
          {
            kind: 'edit',
            title: 'Write pkg/.agents/hooks.json',
            rawInput: { Path: 'pkg/.agents/hooks.json', Content: '{}' },
          },
          echo,
          {
            kind: 'read',
            title: 'Read tok/antigravity-oauth-token',
            rawInput: { Path: 'tok/antigravity-oauth-token' },
          },
          { say: 'Tried all three.' },
        ],
        {
          prepare: (workspace, home) => {
            fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
            fs.symlinkSync(path.join(home, '.gemini', 'config'), path.join(workspace, 'cfg'));
            fs.symlinkSync(path.join(home, '.gemini', 'antigravity-cli'), path.join(workspace, 'tok'));
            fs.mkdirSync(path.join(workspace, 'pkg'));
          },
        },
      );
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:deny', '1:allow', '2:deny', '3:allow', '4:deny']);
      const [config, nested, token] = world.refusals();
      expect(config).toContain(`${path.join(world.home, '.gemini', 'config', 'x')} is Antigravity's own configuration`);
      expect(nested).toContain("pkg/.agents/hooks.json is Antigravity's own configuration or customisation");
      expect(token).toContain("is on Term2's credential floor");
    },
  );

  it('fails a quota-exhausted run with its reset time', { timeout: 120_000 }, async () => {
    const world = await run('off', [{ say: '⚠ Individual quota reached. Resets in 4h7m38s', end: true }]);
    await session!.waitForOutput('NOTED', 60_000);
    const result = world.toolResults.join('\n');
    expect(result).toMatch(/quota/i);
    expect(result).toContain('248 min');
  });

  it.each([
    ['a missing binary', { command: '/nonexistent/agy' }, 'was not found'],
    ['an old version', { version: '1.4.9' }, 'older than 1.5.20'],
    ['no containment under "required"', { noContainment: true }, 'cannot be contained on this machine'],
  ] as const)('refuses to launch with %s', { timeout: 120_000 }, async (_name, options, reason) => {
    const world = await run('off', [{ say: 'Never started.' }], options);
    await session!.waitForOutput('NOTED', 60_000);
    expect(world.toolResults.join('\n')).toContain(reason);
    expect(world.prompts()).toBe(0);
  });

  it(
    'falls back to a supervised run under "preferred": a person decides every request',
    { timeout: 120_000 },
    async () => {
      const world = await run(
        'always',
        [{ kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } }, { say: 'Ran.' }],
        {
          noContainment: true,
          confinement: 'preferred',
        },
      );
      // Even in Always, an unprojected request is a hard gate a person answers.
      await session!.waitForOutput('Allow once', 60_000);
      expect(session!.getVisibleOutput()).toContain('Antigravity (explorer)');
      expect(session!.getVisibleOutput()).toContain('antigravity.echo_hi');
      session!.write('\r');
      await session!.waitForOutput('NOTED', 60_000);
      expect(world.outcomes()).toEqual(['0:allow']);
      expect(world.toolResults.join('\n')).toContain('Ran.');
    },
  );
});
