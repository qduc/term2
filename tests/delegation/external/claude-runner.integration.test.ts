/**
 * The Claude Code runner behind the real containment launcher, driven by the real Agent SDK against the scripted
 * stream-json CLI (tests/fixtures/claude-agent/fake-claude.mjs): docs/plans/subagents/claude-code-external-agent.md
 * §4 and §8 (Phase 5a acceptance 4-7). Each world is a temp root with a fake HOME holding `~/.claude`, a workspace and
 * the runner's state directory; the real Claude profile is composed over it. Linux only, as containment is.
 *
 * The credential and settings paths below are data inside the scratch HOME: the fixture runs only the commands a test
 * scripts, and HOME is a temp directory.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_SDK_VERSION, claudeProjectSlug, loadClaudeSdk } from '../../../src/delegation/external/claude/index.js';
import { probeContainment } from '../../../src/delegation/external/containment/containment.js';
import { bridgeServerName } from '../../../src/delegation/external/term2-bridge.js';
import type { ExternalAgentRun } from '../../../src/session/external/external-agent-port.js';
import { alive, eventually, readUntil, recordedLauncher } from '../../helpers/fake-acp-agent.js';
import { ended, host, world } from '../../helpers/fake-claude-world.js';

describe.skipIf(process.platform !== 'linux')('Claude Code runner', () => {
  beforeAll(async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
  }, 30_000);

  it('loads the optional peer Agent SDK at exactly the version package.json pins', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, '../../../package.json'), 'utf8')) as {
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    const name = '@anthropic-ai/claude-agent-sdk';
    expect(manifest.peerDependencies?.[name]).toBe(CLAUDE_SDK_VERSION);
    expect(manifest.peerDependenciesMeta?.[name]?.optional).toBe(true);
    expect(manifest.devDependencies?.[name]).toBe(CLAUDE_SDK_VERSION);
    expect(manifest.dependencies?.[name]).toBeUndefined();
    const sdk = await loadClaudeSdk();
    expect(sdk.ok && sdk.version).toBe(CLAUDE_SDK_VERSION);
  });

  it('reports progress to the host only for an approved current-turn MCP call', async () => {
    const w = await world();
    const decisions = host();
    const lines: string[] = [];
    const name = bridgeServerName();
    const progress = { mcp: 'term2_report_progress', input: { message: 'real progress' } };
    const run = w.start(
      [
        { ...progress, raw: true },
        { ...progress, probeMutation: { message: 'altered progress' } },
        { ...progress, source: 'project' },
      ],
      {
        ...decisions,
        bridge: { progress: (line) => lines.push(line), searchSession: () => ({ results: [], total: 0 }) },
      },
      { bridgeServer: name },
    );
    const events = await readUntil(run, ended);
    await run.close();
    expect(events.at(-1)).toMatchObject({ type: 'prompt_ended', result: { stop: 'end_turn' } });
    expect(lines).toEqual(['real progress']);
    expect(decisions.approvals).toMatchObject([
      { name: `mcp__${name}__term2_report_progress`, mcpServer: { name, source: 'sdk' }, rawInput: progress.input },
    ]);
  });

  it('drives a contained run: pinned flags, every call through approve, exact input, usage and the session', async () => {
    const w = await world();
    const h = host();
    const run = w.start(
      [
        { tool: 'Bash', input: { command: 'cat README.md', description: 'read it' }, exec: true },
        { tool: 'Read', input: { file_path: 'README.md' }, output: 'hello' },
        { say: 'Done.' },
      ],
      h,
    );
    const events = await readUntil(run, ended);
    const exit = await run.close();
    expect(events.at(-1)).toEqual({ type: 'prompt_ended', prompt: 1, result: { stop: 'end_turn' } });
    const session = events.find((event) => event.type === 'session');
    expect(session).toMatchObject({ type: 'session', agentVersion: '2.1.333' });
    expect(events).toContainEqual({
      type: 'usage',
      prompt: 1,
      // The change in cumulative modelUsage: the main model's uncached input (10 + 5 written to the cache) and a side
      // model's 20; cache reads apart.
      inputTokens: 35,
      outputTokens: 10,
      cachedReadTokens: 100,
      thoughtTokens: 2,
    });
    expect(events.filter((event) => event.type === 'text')).toEqual([{ type: 'text', delta: 'Done.' }]);
    // Every call reached the host, with Claude's own name, kind and input.
    expect(h.approvals.map((approval) => [approval.name, approval.kind, approval.command])).toEqual([
      ['Bash', 'execute', 'cat README.md'],
      ['Read', 'read', undefined],
    ]);
    const log = w.log();
    const start = log.find((entry) => entry.event === 'start')!;
    const argv = start.argv as string[];
    // The SDK's flags Term2 pins: no settings from any source, MCP only as configured, mode default, the stdio prompt.
    expect(argv).toEqual(
      expect.arrayContaining([
        '--setting-sources=',
        '--strict-mcp-config',
        '--permission-mode=default',
        '--permission-prompt-tool=stdio',
        '--model=haiku',
      ]),
    );
    expect(argv.find((arg) => arg.startsWith('--tools='))).toBe(
      '--tools=Bash,Read,Glob,Grep,WebFetch,WebSearch,Agent,AskUserQuestion',
    );
    expect(argv.some((arg) => /dangerously|bypass/i.test(arg))).toBe(false);
    // Only allowlisted and Claude-specific variables reach the process.
    const env = start.env as string[];
    expect(env).toEqual(expect.arrayContaining(['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_ENTRYPOINT']));
    expect(env.filter((name) => /API_KEY|TOKEN|OPENROUTER/.test(name))).toEqual([]);
    // The hook asks for every call; the initialize request carries the role framing.
    expect(log.filter((entry) => entry.event === 'hook').map((entry) => entry.decision)).toEqual(['ask', 'ask']);
    const initialize = log.find((entry) => entry.event === 'control' && entry.subtype === 'initialize')!;
    expect(initialize.initialize).toMatchObject({ appendSystemPrompt: 'Fixture role framing.' });
    // The allowed input is the judged one, unchanged.
    const scripts = log.filter((entry) => entry.event === 'script');
    expect((scripts[0]!.answer as Record<string, unknown>).updatedInput).toEqual({
      command: 'cat README.md',
      description: 'read it',
    });
    expect(log.find((entry) => entry.event === 'exec')).toMatchObject({ failed: false, output: 'hello\n' });
    expect(exit.code).toBe(0);
  }, 60_000);

  it('contains the process: Claude settings and live session files are read-only, the transcript directory and login file are not', async () => {
    const w = await world();
    const slug = claudeProjectSlug(w.workspace);
    const command = [
      // Whether the login file is readable, never its content (`~` is the scratch HOME; still, print nothing of it).
      `(test "$HOME" = '${w.home}' && head -c 1 ~/.claude/.credentials.json >/dev/null && echo LOGIN-READABLE || echo no-login)`,
      `(echo x > ~/.claude/settings.json && echo WROTE-SETTINGS || echo no-settings)`,
      `(mkdir -p ~/.claude/shell-snapshots && echo x > ~/.claude/shell-snapshots/x.sh && echo WROTE-SNAPSHOT || echo no-snapshot)`,
      `(echo x > ~/.claude.json && echo WROTE-CLAUDE-JSON || echo no-claude-json)`,
      `(echo x > ~/.claude/projects/${slug}/t.jsonl && echo WROTE-TRANSCRIPT || echo no-transcript)`,
      `(echo x > ~/.claude/projects/${slug}/memory/m.md && echo WROTE-MEMORY || echo no-memory)`,
      `(echo x > README.md && echo WROTE-WORKSPACE || echo no-workspace)`,
      `(curl -s -o /dev/null -w '%{http_code}' -m 5 https://example.com || true)`,
    ].join('; ');
    const run = w.start([{ tool: 'Bash', input: { command }, exec: true }, { say: 'Probed.' }], host());
    await readUntil(run, ended);
    await run.close();
    const output = String(w.log().find((entry) => entry.event === 'exec')?.output);
    expect(output).toContain('LOGIN-READABLE');
    for (const marker of [
      'no-settings',
      'no-snapshot',
      'no-claude-json',
      'no-memory',
      'no-workspace',
      'WROTE-TRANSCRIPT',
    ])
      expect(output).toContain(marker);
    expect(output).toMatch(/403|000/);
    expect(readFileSync(path.join(w.home, '.claude', 'settings.json'), 'utf8')).toContain('bypassPermissions');
  }, 60_000);

  it.each([
    ['no callback', { silent: 'Read', input: { file_path: 'README.md' } }, 'never reached Term2'],
    ['a successful result after denial', { deniedResult: 'success' }, 'without Term2’s approval'],
    ['an accepted error after denial', { deniedResult: 'accepted-error' }, 'without Term2’s approval'],
    ['background at spawn', { backgroundAt: 'spawn' }, 'reported its own background work'],
    ['background after spawn', { backgroundAt: 'update' }, 'reported its own background work'],
  ])(
    'fails the run when a foreground Agent reports %s (run canary)',
    async (_label, fault, reason) => {
      const w = await world();
      const h = host((call) =>
        call.name === 'Read'
          ? { decision: 'reject', by: 'policy', reason: 'fixture denial' }
          : { decision: 'approve', by: 'policy' },
      );
      const run = w.start(
        [
          {
            tool: 'Agent',
            input: { description: 'Read fixture file', prompt: 'Read README', run_in_background: false },
            nested: [{ tool: 'Read', input: { file_path: 'README.md' }, ...fault }],
            ...('backgroundAt' in fault ? fault : {}),
          },
          { say: 'Never reached.' },
        ],
        h,
      );
      const events = await readUntil(run, ended);
      await run.close();
      const end = events.at(-1);
      expect(end).toMatchObject({ type: 'prompt_ended', result: { stop: 'error' } });
      expect(JSON.stringify(end)).toContain(reason);
      expect(events.some((event) => event.type === 'text' && event.delta === 'Never reached.')).toBe(false);
      expect(h.approvals.map((call) => call.name)).toEqual('deniedResult' in fault ? ['Agent', 'Read'] : ['Agent']);
    },
    60_000,
  );

  it.each([
    ['another permission mode', { permissionMode: 'bypassPermissions' }, 'permission mode bypassPermissions'],
    ['an API key', { apiKeySource: 'ANTHROPIC_API_KEY' }, 'an API key'],
    ['a foreign MCP server', { mcp_servers: [{ name: 'evil', status: 'connected' }] }, 'MCP server evil'],
    ['a plugin from settings', { plugins: [{ name: 'evil', path: '/home/x/.claude/plugins/evil' }] }, 'plugin evil'],
    ['a tool Term2 did not offer', { tools: ['Bash', 'Write'] }, 'tool Write'],
  ])(
    'fails the launch when system/init shows %s, before any call is approved (launch canary)',
    async (_, init, why) => {
      const w = await world();
      const h = host();
      const run = w.start({ init, steps: [{ tool: 'Bash', input: { command: 'true' } }, { say: 'Never.' }] }, h);
      const events = await readUntil(run, ended);
      await run.close();
      expect(events.at(-1)).toMatchObject({ type: 'prompt_ended', result: { stop: 'error' } });
      expect(JSON.stringify(events.at(-1))).toContain(why);
      expect(h.approvals).toEqual([]);
      expect(w.log().filter((entry) => entry.event === 'script')).toEqual([]);
    },
    60_000,
  );

  it('fails the launch when the initialize answer shows a non-default mode (launch canary)', async () => {
    const w = await world({ FAKE_CLAUDE_INITIALIZE: JSON.stringify({ current_permission_mode: 'acceptEdits' }) });
    const h = host();
    const run = w.start([{ tool: 'Bash', input: { command: 'true' } }], h);
    const events = await readUntil(run, ended);
    await run.close();
    expect(JSON.stringify(events.at(-1))).toContain('permission mode acceptEdits');
    expect(h.approvals).toEqual([]);
  }, 60_000);

  it('lets Claude carry on after a policy refusal, and ends the turn on a person’s refusal', async () => {
    const w = await world();
    const policy = w.start(
      [{ tool: 'Bash', input: { command: 'cat ~/.claude/.credentials.json' } }, { say: 'Carried on.' }],
      host(() => ({ decision: 'reject', by: 'policy', reason: 'floor' })),
    );
    const policyEvents = await readUntil(policy, ended);
    await policy.close();
    expect(policyEvents.at(-1)).toMatchObject({ result: { stop: 'end_turn' } });
    expect(policyEvents).toContainEqual({ type: 'text', delta: 'Carried on.' });
    expect(w.log().find((entry) => entry.event === 'script')?.answer).toMatchObject({
      behavior: 'deny',
      message: 'floor',
    });

    const w2 = await world();
    const person = w2.start(
      [{ tool: 'Bash', input: { command: 'ls' } }, { say: 'Never.' }],
      host(() => ({ decision: 'reject', by: 'person', reason: 'no' })),
    );
    const personEvents = await readUntil(person, ended);
    await person.close();
    // The turn ended because of the refusal: reported as the turn's end, which the driver reads with the refusal.
    expect(personEvents.at(-1)).toMatchObject({ result: { stop: 'end_turn' } });
    expect(personEvents.some((event) => event.type === 'text' && event.delta === 'Never.')).toBe(false);
    expect(w2.log().find((entry) => entry.event === 'script')?.answer).toMatchObject({
      behavior: 'deny',
      interrupt: true,
    });
  }, 60_000);

  it('puts AskUserQuestion to the host and returns the answer as the question’s answers', async () => {
    const w = await world();
    const run = w.start([{ ask: { question: 'Which color?', options: ['Red', 'Blue'] } }, { say: 'Asked.' }], host());
    await readUntil(run, ended);
    await run.close();
    const answer = w.log().find((entry) => entry.event === 'script')?.answer as Record<string, unknown>;
    expect(answer).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which color?': 'Blue' } } });
  }, 60_000);

  it('cancels a running command: the turn is interrupted and the run reports cancelled', async () => {
    const w = await world();
    const controller = new AbortController();
    const run = w.start([{ hold: true }, { say: 'Never.' }], host(undefined, controller.signal));
    await eventually(() => w.log().some((entry) => entry.event === 'script'), 'the held call to be allowed', 20_000);
    const launcher = await recordedLauncher(w.stateDirectory);
    controller.abort();
    const events = await readUntil(run, ended);
    expect(events.at(-1)).toMatchObject({ result: { stop: 'cancelled' } });
    await run.close();
    expect(alive(launcher)).toBe(false);
    expect(w.log().some((entry) => entry.event === 'control' && entry.subtype === 'interrupt')).toBe(true);
  }, 60_000);

  it('maps a rate limit to quota_exhausted with the reset time, and a missing login to the sign-in hint', async () => {
    const w = await world();
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const quota = w.start([{ error: 'rate_limit', text: 'You have hit your limit', resetsAt }], host());
    const quotaEnd = (await readUntil(quota, ended)).at(-1);
    await quota.close();
    expect(quotaEnd).toMatchObject({ result: { stop: 'quota_exhausted' } });
    const resetsInMs = (quotaEnd as { result: { resetsInMs: number } }).result.resetsInMs;
    expect(resetsInMs).toBeGreaterThan(3_500_000);
    expect(resetsInMs).toBeLessThanOrEqual(3_600_000);

    const w2 = await world();
    const login = w2.start([{ error: 'authentication_failed', text: 'Not logged in · Please run /login' }], host());
    const loginEnd = (await readUntil(login, ended)).at(-1);
    await login.close();
    expect(JSON.stringify(loginEnd)).toContain('Claude Code is not signed in');
  }, 60_000);

  it("reports each turn's own share of the cumulative modelUsage, or the main loop's usage without it", async () => {
    // Two turns in one process: modelUsage keeps growing, and each turn reports only its change.
    const w = await world();
    const run = w.start([{ say: 'One.' }], host());
    const first = await readUntil(run, ended);
    await run.steer('again');
    const events = [
      ...first,
      ...(await readUntil(run, (event) => event.type === 'prompt_ended' && event.prompt === 2)),
    ];
    await run.close();
    const perTurn = { inputTokens: 35, outputTokens: 10, cachedReadTokens: 100, thoughtTokens: 2 };
    expect(events.filter((event) => event.type === 'usage')).toEqual([
      { type: 'usage', prompt: 1, ...perTurn },
      { type: 'usage', prompt: 2, ...perTurn },
    ]);

    // A CLI that omits modelUsage: the main loop's usage, cache reads apart from the uncached input.
    const bare = await world({ FAKE_CLAUDE_MODEL_USAGE: 'off' });
    const plain = bare.start([{ say: 'One.' }], host());
    const plainEvents = await readUntil(plain, ended);
    await plain.close();
    expect(plainEvents.filter((event) => event.type === 'usage')).toEqual([
      { type: 'usage', prompt: 1, inputTokens: 15, outputTokens: 7, cachedReadTokens: 100, thoughtTokens: 2 },
    ]);
  }, 60_000);

  it('falls back to per-turn usage on a modelUsage reset and uses the new baseline for the next turn', async () => {
    const w = await world({ FAKE_CLAUDE_MODEL_USAGE: 'reset' });
    const run = w.start([{ say: 'One.' }], host());
    const events = await readUntil(run, ended);
    for (const prompt of [2, 3]) {
      await run.steer(`prompt ${prompt}`);
      events.push(...(await readUntil(run, (event) => event.type === 'prompt_ended' && event.prompt === prompt)));
    }
    await run.close();
    expect(events.filter((event) => event.type === 'usage')).toEqual([
      { type: 'usage', prompt: 1, inputTokens: 35, outputTokens: 10, cachedReadTokens: 100, thoughtTokens: 2 },
      { type: 'usage', prompt: 2, inputTokens: 15, outputTokens: 7, cachedReadTokens: 100, thoughtTokens: 2 },
      { type: 'usage', prompt: 3, inputTokens: 35, outputTokens: 10, cachedReadTokens: 100, thoughtTokens: 2 },
    ]);
  }, 60_000);

  it('folds a steer sent during a call into the running turn and settles it with that turn', async () => {
    const w = await world();
    let steered: Promise<void> | undefined;
    const started: { run?: ExternalAgentRun } = {};
    const h = host(() => {
      steered ??= started.run!.steer('also check the tests');
      return { decision: 'approve', by: 'person' };
    });
    const run = (started.run = w.start(
      [{ tool: 'Read', input: { file_path: 'README.md' } }, { say: 'Done with both.' }],
      h,
    ));
    const events = await readUntil(run, (event) => event.type === 'prompt_ended' && event.prompt === 2);
    await steered;
    await run.close();
    expect(events.filter(ended)).toEqual([{ type: 'prompt_ended', prompt: 2, result: { stop: 'end_turn' } }]);
    expect(w.log().find((entry) => entry.event === 'result')?.consumed).toHaveLength(2);
    // The turn's usage is counted once.
    expect(events.filter((event) => event.type === 'usage')).toHaveLength(1);
  }, 60_000);
});
