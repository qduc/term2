import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { integrationCliPath } from '../helpers/integration-cli.js';
import { spawnTerminal } from '../helpers/terminal-e2e.js';
import {
  HARNESS_IDLE_ENV,
  readHarnessApplied,
  waitForHarnessIdleGeneration,
  sendLine,
} from '../helpers/harness-waits.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  toolResults,
  writeWorldSettings,
  type World,
} from '../helpers/loopback-chat-world.js';

let world: World | undefined;
afterEach(() => {
  removeWorld(world);
  world = undefined;
});

it.skipIf(process.platform === 'win32')(
  'honors the local shell sandbox choice on first assistant launch and explicit retry after resume',
  async () => {
    const w = (world = createWorld('term2-desk-shell'));
    const config = path.join(w.home, '.config', 'gh');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'hosts.yml'), 'disposable-login');
    const command = 'cat "$HOME/.config/gh/hosts.yml"';
    const provider = await startLoopbackProvider({
      turns: [
        { call: { tool: 'shell', args: { command } } },
        { text: 'Checked.' },
        { call: { tool: 'shell', args: { command, sandbox: 'unsandboxed' } } },
        { text: 'Retried.' },
        { call: { tool: 'shell', args: { command, sandbox: 'unsandboxed' } } },
        { text: 'Blocked.' },
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { sandbox: { enabled: false }, shell: { autoApproveMode: 'always' } });
      for (const prompt of ['Check the fixture.', 'Retry outside the sandbox.']) {
        const result = await runCli(w, integrationCliPath(), ['--assistant', '--once', prompt]);
        expect(result.status, result.stderr).toBe(0);
        expect(toolResults(provider.requests().at(-1)!).at(-1)?.text).toContain('disposable-login');
      }
      w.env.SANDBOX_ENABLED = 'true';
      const locked = await runCli(w, integrationCliPath(), ['--assistant', '--once', 'Retry after tightening.']);
      expect(locked.status, locked.stderr).toBe(0);
      expect(toolResults(provider.requests().at(-1)!).at(-1)?.text).toContain('explicit outside-sandbox grant');
    } finally {
      await provider.close();
    }
  },
  30_000,
);

it.skipIf(process.platform === 'win32')(
  'lets a local assistant change a carried sandbox preference and tighten it again in the same terminal',
  async () => {
    const w = (world = createWorld('term2-desk-toggle'));
    const probe = { call: { tool: 'shell', args: { command: 'echo fixture-ran', sandbox: 'unsandboxed' } } };
    const provider = await startLoopbackProvider({
      turns: [probe, { text: 'First.' }, probe, { text: 'Second.' }, probe, { text: 'Third.' }],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { sandbox: { enabled: false }, shell: { autoApproveMode: 'always' } });
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [integrationCliPath(), '--assistant'], {
        cwd: w.workspace,
        env: { ...w.env, SANDBOX_ENABLED: 'true', [HARNESS_IDLE_ENV]: idle },
      });
      const submit = (text: string) => sendLine(terminal, idle, text, { timeoutMs: 15000 });
      const lastResult = () => toolResults(provider.requests().at(-1)!).at(-1)?.text;
      try {
        await terminal.waitForOutput('type a model name to search');
        terminal.write('\r');
        await waitForHarnessIdleGeneration(idle, { timeoutMs: 15000 });
        await submit('Check the inherited setting.');
        expect(lastResult()).toContain('explicit outside-sandbox grant');
        await submit('/sandbox ');
        await submit('Retry locally.');
        expect(lastResult()).toContain('fixture-ran');
        await submit('/sandbox ');
        await submit('Check again.');
        expect(lastResult()).toContain('explicit outside-sandbox grant');
      } finally {
        terminal.dispose();
      }
    } finally {
      await provider.close();
    }
  },
  60000,
);

it.skipIf(process.platform === 'win32')(
  'opens the actual assistant chat after model selection and leaves discovery to that conversation',
  async () => {
    const w = (world = createWorld('term2-first-chat'));
    const provider = await startLoopbackProvider({
      models: ['mock-alpha', 'mock-beta'],
      turns: [{ text: 'private ordinary reply' }, { text: 'Which launch matters most?' }, { text: 'Understood.' }],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, {
        agent: { smartModel: [{ provider: 'mockprov', model: 'mock-beta' }] },
      });
      const cli = integrationCliPath();
      const seed = await runCli(w, cli, ['Private orchard conversation'], { cwd: w.outside });
      expect(seed.status, seed.stderr).toBe(0);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: w.workspace, env: w.env });
      git('init', '-q', '-b', 'feature/harvest');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'Private harvest forecast',
      );
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [cli, '--assistant'], {
        cwd: w.workspace,
        env: { ...w.env, [HARNESS_IDLE_ENV]: idle },
      });
      try {
        await terminal.waitForOutput('type a model name to search');
        expect(terminal.getVisibleOutput()).toContain('mockprov/mock-beta');
        terminal.write('\r');
        await waitForHarnessIdleGeneration(idle, { timeoutMs: 15000 });
        expect(provider.requests()).toHaveLength(1);
        await sendLine(terminal, idle, 'What needs my attention?', { timeoutMs: 15000 });
        expect(provider.requests()).toHaveLength(2);
        const request = provider.requests()[1];
        expect(request.model).toBe('mock-beta');
        expect(request.tools?.length).toBeGreaterThan(0);
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain('chief of staff');
        expect(sent).toContain('Delegate substantial implementation to background workers by default');
        const delegation = request.tools?.find((tool) => tool.function.name === 'run_subagent');
        expect(delegation?.function).toMatchObject({
          description: expect.stringContaining('Use a background worker for substantial implementation by default'),
        });
        expect(JSON.stringify(delegation)).not.toContain('Do the work yourself by default');
        expect(sent).toContain('What needs my attention?');
        for (const secret of [
          'Private orchard conversation',
          'private ordinary reply',
          'feature/harvest',
          'Private harvest forecast',
        ])
          expect(sent).not.toContain(secret);
      } finally {
        terminal.dispose();
      }
      const reply = await runCli(w, cli, ['--assistant', '--once', 'Lantern in September.']);
      expect(reply.status, reply.stderr).toBe(0);
      expect(JSON.stringify(provider.requests()[2].messages)).toContain('Which launch matters most?');
      const home = await runCli(w, cli, ['--assistant', '--home']);
      expect(home.status, home.stderr).toBe(0);
      expect(fs.existsSync(path.join(home.stdout.trim(), 'desk', 'WORK.json'))).toBe(false);
    } finally {
      await provider.close();
    }
  },
  60000,
);

it.skipIf(process.platform === 'win32')(
  'clears the shared desk only after the active model saves a handoff, with no extra turn on reopen',
  async () => {
    const w = (world = createWorld('term2-desk-clear'));
    const memory = 'Lantern ships October 18.';
    const provider = await startLoopbackProvider({
      models: ['mock-alpha', 'mock-beta'],
      turns: [
        { text: 'Acknowledged the launch.' },
        { text: 'invalid handoff' },
        // Redacting this synthetic credential expands a valid 6000-character response beyond the read limit.
        { text: JSON.stringify({ memory: 'a'.repeat(5982) + ' password=12345678' }) },
        { text: JSON.stringify({ memory }) },
        { text: 'New segment reply.' },
        { text: 'Resumed.' },
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { agent: { favoriteModels: ['mockprov/mock-beta'] } });
      const cli = integrationCliPath();
      const home = await runCli(w, cli, ['--assistant', '--home']);
      expect(home.status, home.stderr).toBe(0);
      const file = path.join(home.stdout.trim(), 'desk', 'HANDOFF.json');
      const prior = JSON.stringify({ memory: 'Earlier launch plan.' });
      fs.writeFileSync(file, prior);
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [cli, '--assistant'], {
        cwd: w.workspace,
        env: { ...w.env, [HARNESS_IDLE_ENV]: idle },
      });
      const submit = (text: string) => sendLine(terminal, idle, text, { timeoutMs: 15000 });
      const clear = async (outcome: 'rejected' | 'rolled_over') => {
        const before = readHarnessApplied(idle)?.rolloverId;
        await submit('/clear');
        const applied = readHarnessApplied(idle);
        expect(applied?.rolloverId).toBeTruthy();
        expect(applied?.rolloverId).not.toBe(before);
        expect(applied?.rolloverOutcome).toBe(outcome);
      };
      try {
        await terminal.waitForOutput('type a model name to search');
        terminal.write('\r');
        await waitForHarnessIdleGeneration(idle, { timeoutMs: 15000 });
        await submit('Lantern on October 18. Scratch number 39402. password=fictional-example-1234');
        await clear('rejected');
        await terminal.waitForOutput('Context kept.');
        expect(fs.readFileSync(file, 'utf8')).toBe(prior);
        await clear('rejected');
        expect(fs.readFileSync(file, 'utf8')).toBe(prior);
        await clear('rolled_over');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ memory });
        await terminal.waitForOutput('Working context cleared.');
        for (const request of provider.requests().slice(1, 4)) {
          expect(request.model).toBe('mock-beta');
          expect(request.tools ?? []).toHaveLength(0);
          const sent = JSON.stringify(request.messages);
          expect(sent).toContain('Earlier launch plan.');
          expect(sent).toContain('39402');
          expect(sent).not.toContain('fictional-example-1234');
          expect(sent).toContain('Acknowledged the launch.');
        }
        await clear('rolled_over');
        expect(provider.requests()).toHaveLength(4);
        await submit('What matters now?');
      } finally {
        terminal.dispose();
      }
      const resume = await runCli(w, cli, ['--assistant', '--once', 'Continue.']);
      expect(resume.status, resume.stderr).toBe(0);
      expect(provider.requests()).toHaveLength(6);
      for (const request of provider.requests().slice(4)) {
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain(memory);
        expect(sent).toContain('What matters now?');
        expect(sent).not.toContain('39402');
        expect(sent).not.toContain('Earlier launch plan.');
      }
    } finally {
      await provider.close();
    }
  },
  60000,
);

it('keeps earlier work context private to the desk and preserves custom instructions', async () => {
  const w = (world = createWorld('term2-existing-desk'));
  const provider = await startLoopbackProvider({ turns: [{ text: 'Ready.' }, { text: 'Hello.' }] });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const cli = integrationCliPath();
    const home = await runCli(w, cli, ['--assistant', '--home']);
    expect(home.status, home.stderr).toBe(0);
    const desk = path.join(home.stdout.trim(), 'desk');
    const file = path.join(desk, 'WORK.json');
    const saved = JSON.stringify({
      focus: 'Orchard launch in September',
      folders: [w.outside],
      inferred: { opening: 'Earlier guess', folders: [], activityKeys: ['a'.repeat(64)] },
    });
    fs.writeFileSync(file, saved);
    fs.writeFileSync(path.join(desk, 'AGENTS.md'), 'My custom desk instructions');
    const result = await runCli(w, cli, ['--assistant', '--once', 'What matters this week?']);
    expect(result.status, result.stderr).toBe(0);
    const sent = JSON.stringify(provider.requests()[0].messages);
    for (const clue of [
      'chief of staff',
      'My custom desk instructions',
      'Delegate substantial implementation to background workers by default',
      'Orchard launch in September',
      'Earlier guess',
    ])
      expect(sent).toContain(clue);
    expect(sent).not.toContain('activityKeys');
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
    const regular = await runCli(w, cli, ['Ordinary chat']);
    expect(regular.status, regular.stderr).toBe(0);
    const ordinary = JSON.stringify(provider.requests()[1].messages);
    expect(ordinary).not.toContain('chief of staff');
    expect(ordinary).not.toContain('Delegate substantial implementation');
    expect(provider.requests()[1].tools?.find((tool) => tool.function.name === 'run_subagent')?.function).toMatchObject(
      {
        description: expect.stringContaining('Do the work yourself by default'),
      },
    );
    expect(ordinary).not.toContain('Orchard launch in September');
  } finally {
    await provider.close();
  }
}, 30000);

it('initializes one private Git home and keeps edits and project worktrees across launches', async () => {
  const w = (world = createWorld('term2-home'));
  const run = (...args: string[]) => runCli(w, integrationCliPath(), ['--assistant', ...args]);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: w.env, encoding: 'utf8' }).trim();
  const [first, second] = await Promise.all([run('--home'), run('--home')]);
  expect(first.status, first.stderr).toBe(0);
  expect(second.status, second.stderr).toBe(0);
  expect(first.stdout).toEqual(second.stdout);
  const root = first.stdout.trim();
  expect(root.startsWith(w.home + path.sep)).toBe(true);
  expect(fs.realpathSync(git(root, 'rev-parse', '--show-toplevel'))).toBe(root);
  expect(git(root, 'remote')).toBe('');
  const desk = path.join(root, 'desk');
  const notes = path.join(desk, 'NOTES.md');
  const guide = path.join(desk, 'AGENTS.md');
  fs.writeFileSync(notes, 'personal note');
  fs.writeFileSync(guide, 'custom manager');
  fs.appendFileSync(path.join(desk, 'STATUS.md'), 'keep this decision\n');
  git(w.workspace, 'init', '-q', '-b', 'main');
  git(
    w.workspace,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'initial',
  );
  const added = await run('--add', 'demo', '.');
  expect(added.status, added.stderr).toBe(0);
  expect(git(w.workspace, 'branch', '--show-current')).toBe('main');
  expect(git(path.join(desk, 'projects/demo'), 'branch', '--show-current')).toBe('assistant/demo');
  expect((await run('--check')).status).toBe(0);
  expect((await run('--status')).stdout).toContain('keep this decision');
  expect(fs.readFileSync(notes, 'utf8')).toBe('personal note');
  expect(fs.readFileSync(guide, 'utf8')).toBe('custom manager');
  expect(git(root, 'status', '--porcelain', '--untracked-files=all').split('\n')).toEqual([
    '?? .gitignore',
    '?? desk/AGENTS.md',
  ]);
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'broken');
  expect((await run('--home')).status).not.toBe(0);
  expect(fs.readFileSync(notes, 'utf8')).toBe('personal note');
}, 30000);

it.skipIf(process.platform === 'win32')(
  'switches a running assistant to a favorite without changing ordinary chats or losing the thread',
  async () => {
    const w = (world = createWorld('term2-home-chat'));
    const provider = await startLoopbackProvider({
      models: ['mock-alpha', 'favorite'],
      turns: [{ text: 'first response' }, { text: 'second response' }, { text: 'regular response' }],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { agent: { favoriteModels: ['mockprov/favorite'] } });
      const askAssistant = async (prompt: string) => {
        const r = await runCli(w, integrationCliPath(), ['--assistant', '--once', prompt]);
        expect(r.status, r.stderr).toBe(0);
      };
      await askAssistant('save the project name callisto');
      const terminal = spawnTerminal('node', [integrationCliPath(), '--assistant', '--onboard'], {
        cwd: w.workspace,
        env: w.env,
      });
      try {
        await terminal.waitForOutput('type a model name to search');
        expect(terminal.getVisibleOutput()).toContain('mockprov/favorite');
        terminal.write('\r');
        expect((await terminal.waitForExit()).exitCode).toBe(0);
      } finally {
        terminal.dispose();
      }
      expect(provider.requests()).toHaveLength(1);
      await askAssistant('what is the name?');
      const regular = await runCli(w, integrationCliPath(), ['ordinary chat']);
      expect(regular.status, regular.stderr).toBe(0);
      const requests = provider.requests();
      expect(requests[0].model).toBe('mock-alpha');
      expect(requests[1].model).toBe('favorite');
      expect(requests[2].model).toBe('mock-alpha');
      expect(JSON.stringify(requests[0].messages)).toContain('## Continuity');
      expect(JSON.stringify(requests[0].messages)).toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[1].messages)).toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[2].messages)).not.toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[1].messages)).toContain('callisto');
      expect(JSON.stringify(requests[2].messages)).not.toContain('callisto');
      expect(fs.readdirSync(w.conversations).filter((f) => f.endsWith('.jsonl'))).toHaveLength(1);
      const models = await runCli(w, integrationCliPath(), ['--assistant', '--models']);
      expect(models.stdout).toContain('Assistant model: mockprov/favorite');
      expect(models.stdout).toContain('favoriteModels: mockprov/favorite');
      expect(models.stdout).not.toContain('test-key');
      expect(models.stdout).not.toContain(provider.baseUrl);
    } finally {
      await provider.close();
    }
  },
  60000,
);

it('publishes only tell_user messages with --channels, continues work from the same response, finishes silently, and resumes the prototype conversation', async () => {
  const w = (world = createWorld('term2-assistant-channels'));
  const notesMarker = 'prototype desk notes marker';
  const tellMessage = 'Prototype desk check noted for the user.';
  const resumedMessage = 'Resumed prototype desk update for the user.';
  const provider = await startLoopbackProvider({
    turns: [
      {
        reasoning: 'private channel reasoning',
        text: 'private channel prose',
        call: { tool: 'tell_user', args: { message: tellMessage } },
        calls: [{ tool: 'read_file', args: { path: 'NOTES.md' } }],
      },
      {
        reasoning: 'private silent reasoning',
        text: 'private silent prose',
      },
      {
        reasoning: 'private resumed reasoning',
        text: 'private resumed prose',
        call: { tool: 'tell_user', args: { message: resumedMessage } },
      },
      { text: 'private final prose' },
    ],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const cli = integrationCliPath();
    const channelsHomeRun = await runCli(w, cli, ['--assistant', '--channels', '--home']);
    expect(channelsHomeRun.status, channelsHomeRun.stderr).toBe(0);
    const channelsHome = channelsHomeRun.stdout.trim();
    expect(channelsHome.startsWith(w.home + path.sep)).toBe(true);
    const normalHomeRun = await runCli(w, cli, ['--assistant', '--home']);
    expect(normalHomeRun.status, normalHomeRun.stderr).toBe(0);
    const normalHome = normalHomeRun.stdout.trim();
    expect(channelsHome).not.toBe(normalHome);
    const channelsHomeAgain = await runCli(w, cli, ['--assistant', '--channels', '--home']);
    expect(channelsHomeAgain.stdout.trim()).toBe(channelsHome);
    // The printed home may be the desk itself or its repository root; either way
    // NOTES.md resolves to the desk the prototype --once run works in.
    const deskOf = (home: string) => (fs.existsSync(path.join(home, 'NOTES.md')) ? home : path.join(home, 'desk'));
    const prototypeDesk = deskOf(channelsHome);
    fs.writeFileSync(path.join(prototypeDesk, 'NOTES.md'), `# Notes\n\n${notesMarker}\n`);

    const result = await runCli(w, cli, ['--assistant', '--channels', '--once', 'Check the prototype desk.']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(tellMessage);
    for (const privateText of [
      'private channel reasoning',
      'private channel prose',
      'private silent reasoning',
      'private silent prose',
    ])
      expect(result.stdout).not.toContain(privateText);
    // A response without calls ends the turn without a further provider request.
    expect(provider.requests()).toHaveLength(2);
    const first = provider.requests()[0];
    const toolNames = first.tools?.map((tool) => tool.function.name) ?? [];
    expect(toolNames).not.toContain('finish_silently');
    for (const name of ['tell_user', 'run_subagent', 'run_code', 'read_file']) expect(toolNames).toContain(name);
    expect(JSON.stringify(first.tools)).toContain('send_message');
    expect(first.tools?.find((tool) => tool.function.name === 'tell_user')?.function.parameters).toMatchObject({
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    });
    const finishParameters = (first.tools?.find((tool) => tool.function.name === 'finish_silently')?.function
      .parameters ?? {}) as { properties?: unknown; required?: string[] };
    expect(finishParameters.properties ?? {}).toEqual({});
    expect(finishParameters.required ?? []).toEqual([]);
    expect(JSON.stringify(first.messages)).toContain('Check the prototype desk.');
    // Both calls from the single first response ran: the read_file result came back
    // to the model in the next request, from the prototype desk's NOTES.md.
    const results = toolResults(provider.requests()[1]);
    expect(results).toHaveLength(2);
    expect(results.map((entry) => entry.text).join('\n')).toContain(notesMarker);
    expect(JSON.stringify(provider.requests()[1].messages)).toContain('Check the prototype desk.');
    expect(fs.readFileSync(path.join(deskOf(normalHome), 'NOTES.md'), 'utf8')).not.toContain(notesMarker);

    const resumed = await runCli(w, cli, ['--assistant', '--channels', '--once', 'Continue the prototype check.']);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(resumedMessage);
    expect(resumed.stdout).not.toContain(tellMessage);
    for (const privateText of ['private channel prose', 'private resumed reasoning', 'private resumed prose'])
      expect(resumed.stdout).not.toContain(privateText);
    expect(provider.requests()).toHaveLength(4);
    const resumedRequest = provider.requests()[2];
    const resumedSent = JSON.stringify(resumedRequest.messages);
    expect(resumedSent).toContain('Check the prototype desk.');
    expect(resumedSent).toContain(tellMessage);
    expect(resumedSent).not.toContain('private silent prose');
    expect(resumedSent).toContain(notesMarker);
    expect(resumedSent).toContain('Continue the prototype check.');
    const resumedToolNames = resumedRequest.tools?.map((tool) => tool.function.name) ?? [];
    expect(resumedToolNames).toContain('tell_user');
    expect(resumedToolNames).not.toContain('finish_silently');
  } finally {
    await provider.close();
  }
}, 30000);

it('keeps the explorer response on the agent channel until the Assistant reports back', async () => {
  const w = (world = createWorld('term2-channel-worker'));
  const provider = await startLoopbackProvider({
    turns: [
      { call: { tool: 'tell_user', args: { message: 'I’ll ask an explorer.' } } },
      {
        call: {
          tool: 'run_subagent',
          args: { execution: 'foreground', role: 'explorer', task: 'Identify the notes file.' },
        },
      },
      { text: 'explorer evidence: NOTES.md' },
      { call: { tool: 'tell_user', args: { message: 'Your notes are in NOTES.md.' } } },
      { text: 'Done.' },
    ],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), [
      '--assistant',
      '--channels',
      '--once',
      'Ask an explorer about notes.',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('I’ll ask an explorer.\n\nYour notes are in NOTES.md.\n');
    expect(result.stderr).not.toMatch(/\[tool\]|\[subagent:|explorer evidence/);
    expect(result.stdout).not.toContain('explorer evidence');
    expect(provider.requests()).toHaveLength(5);
    const childTools = provider.requests()[2].tools?.map((t) => t.function.name) ?? [];
    expect(childTools).not.toContain('tell_user');
    expect(childTools).not.toContain('finish_silently');
    expect(JSON.stringify(provider.requests()[3].messages)).toContain('explorer evidence');
  } finally {
    await provider.close();
  }
});

it('separates messages delivered together and does not print their tool receipts', async () => {
  const w = (world = createWorld('term2-channel-batch'));
  const provider = await startLoopbackProvider({
    turns: [
      {
        call: { tool: 'tell_user', args: { message: 'Build succeeded.' } },
        calls: [{ tool: 'tell_user', args: { message: 'Deploy requires approval.' } }],
      },
      { text: 'Not for delivery.' },
    ],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), ['--assistant', '--channels', '--once', 'Status?']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('Build succeeded.\n\nDeploy requires approval.\n');
    expect(result.stderr).not.toContain('tell_user');
  } finally {
    await provider.close();
  }
});

it('goes idle successfully without publishing a plain-text response', async () => {
  const w = (world = createWorld('term2-channel-missing-tool'));
  const provider = await startLoopbackProvider({ turns: [{ text: 'unpublished answer' }] });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), ['--assistant', '--channels', '--once', 'Hello']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stdout + result.stderr).not.toContain('unpublished answer');
    expect(provider.requests()).toHaveLength(1);
  } finally {
    await provider.close();
  }
});

it('keeps normal Assistant unchanged: normal prose is published and channel tools are not exposed', async () => {
  const w = (world = createWorld('term2-assistant-no-channels'));
  const notesMarker = 'normal desk notes marker';
  const provider = await startLoopbackProvider({
    turns: [{ call: { tool: 'read_file', args: { path: 'NOTES.md' } } }, { text: 'Normal assistant reply.' }],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const cli = integrationCliPath();
    const homeRun = await runCli(w, cli, ['--assistant', '--home']);
    expect(homeRun.status, homeRun.stderr).toBe(0);
    const desk = path.join(homeRun.stdout.trim(), 'desk');
    fs.writeFileSync(path.join(desk, 'NOTES.md'), `# Notes\n\n${notesMarker}\n`);
    const result = await runCli(w, cli, ['--assistant', '--once', 'Check the normal desk.']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Normal assistant reply.');
    expect(provider.requests()).toHaveLength(2);
    const toolNames = provider.requests()[0].tools?.map((tool) => tool.function.name) ?? [];
    for (const name of ['run_subagent', 'run_code', 'read_file']) expect(toolNames).toContain(name);
    expect(toolNames).not.toContain('tell_user');
    expect(toolNames).not.toContain('finish_silently');
    expect(
      toolResults(provider.requests()[1])
        .map((entry) => entry.text)
        .join('\n'),
    ).toContain(notesMarker);
  } finally {
    await provider.close();
  }
}, 30000);
