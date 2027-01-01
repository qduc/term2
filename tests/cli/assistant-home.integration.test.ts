import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

function delivered(message: string) {
  return [{ call: { tool: 'tell_user', args: { message } } }, { text: 'Idle.' }];
}

let world: World | undefined;
afterEach(() => {
  removeWorld(world);
  world = undefined;
});

it('reserves bare commands and sends command-like prompts only when requested', async () => {
  const w = (world = createWorld('term2-entrypoint'));
  const cli = integrationCliPath();
  const provider = await startLoopbackProvider({ turns: [{ text: 'First.' }, { text: 'Second.' }] });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const unknown = await runCli(w, cli, ['explain this']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('--prompt');
    const network = await runCli(w, cli, ['assistant', '--network']);
    expect(network.stderr).toMatch(/--lan.*--remote/);
    expect(provider.requests()).toHaveLength(0);
    for (const args of [
      ['--prompt', 'assistant'],
      ['--', '--remote'],
    ]) {
      const result = await runCli(w, cli, args);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.stringify(provider.requests().at(-1)?.messages.at(-1))).toContain(args[1]);
    }
    expect(provider.requests()).toHaveLength(2);
  } finally {
    await provider.close();
  }
}, 30_000);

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
        ...delivered('Checked.'),
        { call: { tool: 'shell', args: { command, sandbox: 'unsandboxed' } } },
        ...delivered('Retried.'),
        { call: { tool: 'shell', args: { command, sandbox: 'unsandboxed' } } },
        ...delivered('Blocked.'),
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { sandbox: { enabled: false }, shell: { autoApproveMode: 'always' } });
      for (const prompt of ['Check the fixture.', 'Retry outside the sandbox.']) {
        const result = await runCli(w, integrationCliPath(), ['--assistant', '--once', prompt]);
        expect(result.status, result.stderr).toBe(0);
        expect(toolResults(provider.requests().at(-2)!).at(-1)?.text).toContain('disposable-login');
      }
      w.env.SANDBOX_ENABLED = 'true';
      const locked = await runCli(w, integrationCliPath(), ['--assistant', '--once', 'Retry after tightening.']);
      expect(locked.status, locked.stderr).toBe(0);
      expect(toolResults(provider.requests().at(-2)!).at(-1)?.text).toContain('explicit outside-sandbox grant');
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
      turns: [probe, ...delivered('First.'), probe, ...delivered('Second.'), probe, ...delivered('Third.')],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { sandbox: { enabled: false }, shell: { autoApproveMode: 'always' } });
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [integrationCliPath(), '--assistant'], {
        cwd: w.workspace,
        env: { ...w.env, SANDBOX_ENABLED: 'true', [HARNESS_IDLE_ENV]: idle },
      });
      const submit = (text: string) => sendLine(terminal, idle, text, { timeoutMs: 15000 });
      const lastResult = () => toolResults(provider.requests().at(-2)!).at(-1)?.text;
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
      turns: [
        { text: 'private ordinary reply' },
        { call: { tool: 'tell_user', args: { message: 'Which launch matters most?' } } },
        { text: 'Idle.' },
        ...delivered('Understood.'),
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, {
        agent: { smartModel: [{ provider: 'mockprov', model: 'mock-beta' }] },
      });
      const cli = integrationCliPath();
      const seed = await runCli(w, cli, ['--prompt', 'Private orchard conversation'], { cwd: w.outside });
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
      const terminal = spawnTerminal('node', [cli, 'assistant'], {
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
        expect(provider.requests()).toHaveLength(3);
        await terminal.waitForOutput('Which launch matters most?');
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
      expect(JSON.stringify(provider.requests()[3].messages)).toContain('Which launch matters most?');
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
  'starts a new Assistant chat without a handoff or goal and keeps the old log',
  async () => {
    const w = (world = createWorld('term2-desk-new'));
    const provider = await startLoopbackProvider({
      turns: [...delivered('Old response.'), ...delivered('Fresh response.'), ...delivered('Resumed.')],
    });
    try {
      writeWorldSettings(w, provider.baseUrl);
      const cli = integrationCliPath();
      const first = await runCli(w, cli, ['--assistant', '--once', 'Old chat marker 82741']);
      expect(first.status, first.stderr).toBe(0);
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [cli, 'assistant'], {
        cwd: w.workspace,
        env: { ...w.env, [HARNESS_IDLE_ENV]: idle },
      });
      const submit = (text: string) => sendLine(terminal, idle, text, { timeoutMs: 15000 });
      try {
        await terminal.waitForOutput('type a model name to search');
        terminal.write('\r');
        await waitForHarnessIdleGeneration(idle, { timeoutMs: 15000 });
        await submit('/help');
        await terminal.waitForOutput('/new — Start a new chat without a model handoff');
        await submit('/goal set Carry the old goal');
        await submit('/new');
        await submit('/goal show');
        await terminal.waitForOutput('No durable goal is set.');
        expect(provider.requests()).toHaveLength(2);
        await submit('Fresh chat marker 43921');
        await terminal.waitForOutput('Fresh response.');
      } finally {
        terminal.dispose();
      }
      const resume = await runCli(w, cli, ['--assistant', '--once', 'Continue.']);
      expect(resume.status, resume.stderr).toBe(0);
      expect(provider.requests()).toHaveLength(6);
      for (const request of provider.requests().slice(2)) {
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain('Fresh chat marker 43921');
        expect(sent).not.toContain('Old chat marker 82741');
        expect(sent).not.toContain('Carry the old goal');
      }
      const logs = fs
        .readdirSync(w.home, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.jsonl') && path.basename(path.dirname(file)) === 'conversations')
        .map((file) => fs.readFileSync(path.join(w.home, file), 'utf8'));
      expect(logs).toHaveLength(2);
      const old = logs.find((log) => log.includes('Old chat marker 82741'));
      expect(old).toContain('Carry the old goal');
      expect(old).not.toContain('Fresh chat marker 43921');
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
        { call: { tool: 'tell_user', args: { message: 'Acknowledged the launch.' } } },
        { text: 'Idle.' },
        { text: 'invalid handoff' },
        // Redacting this synthetic credential expands a valid 6000-character response beyond the read limit.
        { text: JSON.stringify({ memory: 'a'.repeat(5982) + ' password=12345678' }) },
        { text: JSON.stringify({ memory }) },
        ...delivered('New segment reply.'),
        ...delivered('Resumed.'),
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
      const terminal = spawnTerminal('node', [cli, 'assistant'], {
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
        for (const request of provider.requests().slice(2, 5)) {
          expect(request.model).toBe('mock-beta');
          expect(request.tools ?? []).toHaveLength(0);
          const sent = JSON.stringify(request.messages);
          expect(sent).toContain('Earlier launch plan.');
          expect(sent).toContain('39402');
          expect(sent).not.toContain('fictional-example-1234');
          expect(sent).toContain('Acknowledged the launch.');
        }
        await clear('rolled_over');
        expect(provider.requests()).toHaveLength(5);
        await submit('What matters now?');
      } finally {
        terminal.dispose();
      }
      const resume = await runCli(w, cli, ['--assistant', '--once', 'Continue.']);
      expect(resume.status, resume.stderr).toBe(0);
      expect(provider.requests()).toHaveLength(9);
      for (const request of provider.requests().slice(5)) {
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
  const provider = await startLoopbackProvider({ turns: [...delivered('Ready.'), { text: 'Hello.' }] });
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
    const regular = await runCli(w, cli, ['--prompt', 'Ordinary chat']);
    expect(regular.status, regular.stderr).toBe(0);
    const ordinary = JSON.stringify(provider.requests()[2].messages);
    expect(ordinary).not.toContain('chief of staff');
    expect(ordinary).not.toContain('Delegate substantial implementation');
    expect(provider.requests()[2].tools?.find((tool) => tool.function.name === 'run_subagent')?.function).toMatchObject(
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
      turns: [...delivered('first response'), ...delivered('second response'), { text: 'regular response' }],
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
      expect(provider.requests()).toHaveLength(2);
      await askAssistant('what is the name?');
      const regular = await runCli(w, integrationCliPath(), ['--prompt', 'ordinary chat']);
      expect(regular.status, regular.stderr).toBe(0);
      const requests = provider.requests();
      expect(requests).toHaveLength(5);
      expect(JSON.stringify(requests[2].messages)).toContain('Assistant desk communication');
      expect(requests[0].model).toBe('mock-alpha');
      expect(requests[2].model).toBe('favorite');
      expect(requests[4].model).toBe('mock-alpha');
      expect(JSON.stringify(requests[0].messages)).toContain('## Continuity');
      expect(JSON.stringify(requests[0].messages)).toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[2].messages)).toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[4].messages)).not.toContain('You are Term2 Assistant');
      expect(JSON.stringify(requests[2].messages)).toContain('callisto');
      expect(JSON.stringify(requests[4].messages)).not.toContain('callisto');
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

it('publishes only tell_user messages by default, continues working, and resumes the same Assistant desk', async () => {
  const w = (world = createWorld('term2-assistant-channels'));
  const notesMarker = 'Assistant desk notes marker';
  const tellMessage = 'Assistant desk check noted for the user.';
  const resumedMessage = 'Resumed Assistant desk update for the user.';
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
      { call: { tool: 'tell_user', args: { message: 'Notes checked.' } } },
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
    const home = await runCli(w, cli, ['--assistant', '--home']);
    expect(home.status, home.stderr).toBe(0);
    expect(path.basename(home.stdout.trim())).toBe('assistant');
    const notes = path.join(home.stdout.trim(), 'desk', 'NOTES.md');
    fs.writeFileSync(notes, `# Notes\n\n${notesMarker}\n`);

    const result = await runCli(w, cli, ['assistant', '--prompt', 'Check the Assistant desk.']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(tellMessage);
    for (const privateText of [
      'private channel reasoning',
      'private channel prose',
      'private silent reasoning',
      'private silent prose',
    ])
      expect(result.stdout).not.toContain(privateText);
    // The first delivery predates the read result. Recover the missing answer without another read.
    expect(result.stdout).toBe(tellMessage + '\n\nNotes checked.\n');
    expect(provider.requests()).toHaveLength(3);
    expect(provider.requests()[2].tools?.map((tool) => tool.function.name)).toEqual(['tell_user']);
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
    expect(JSON.stringify(first.messages)).toContain('Check the Assistant desk.');
    // Both calls from the single first response ran: the read_file result came back
    // to the model in the next request, from the Assistant desk's NOTES.md.
    const results = toolResults(provider.requests()[1]);
    expect(results).toHaveLength(2);
    expect(results.map((entry) => entry.text).join('\n')).toContain(notesMarker);
    expect(JSON.stringify(provider.requests()[1].messages)).toContain('Check the Assistant desk.');
    expect(fs.readFileSync(notes, 'utf8')).toContain(notesMarker);

    const resumed = await runCli(w, cli, ['--assistant', '--once', 'Continue the desk check.']);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(resumedMessage);
    expect(resumed.stdout).not.toContain(tellMessage);
    for (const privateText of ['private channel prose', 'private resumed reasoning', 'private resumed prose'])
      expect(resumed.stdout).not.toContain(privateText);
    expect(provider.requests()).toHaveLength(5);
    const resumedRequest = provider.requests()[3];
    const resumedSent = JSON.stringify(resumedRequest.messages);
    expect(resumedSent).toContain('Check the Assistant desk.');
    expect(resumedSent).toContain(tellMessage);
    expect(resumedSent).toContain('Notes checked.');
    expect(resumedSent).not.toContain('private silent prose');
    expect(resumedSent).toContain(notesMarker);
    expect(resumedSent).toContain('Continue the desk check.');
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
    const result = await runCli(w, integrationCliPath(), ['--assistant', '--once', 'Ask an explorer about notes.']);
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
    const result = await runCli(w, integrationCliPath(), ['--assistant', '--once', 'Status?']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('Build succeeded.\n\nDeploy requires approval.\n');
    expect(result.stderr).not.toContain('tell_user');
  } finally {
    await provider.close();
  }
});

it('reminds a reopened desk after a plain reply without persisting the reminder', async () => {
  const w = (world = createWorld('term2-plain-history'));
  const provider = await startLoopbackProvider({
    turns: [{ text: 'The launch is Friday.' }, ...delivered('Friday.'), ...delivered('Yes.')],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    // Seed the old unwrapped path with the ordinary CLI so the saved reply has no delivery receipt.
    const desk = 'desk-' + createHash('sha256').update(w.workspace).digest('hex');
    const env = { ...w.env, TERM2_CONVERSATIONS_DIR: path.join(w.root, desk, 'conversations') };
    const cli = integrationCliPath();
    const seed = await runCli({ ...w, env }, cli, ['--in-process', '--prompt', 'When do we launch?']);
    expect(seed.status, seed.stderr).toBe(0);
    const shared = {
      ...env,
      TERM2_DAEMON_MODE: '1',
      TERM2_ASSISTANT_DESK: w.workspace,
      TERM2_ASSISTANT_MODEL: 'mockprov/mock-alpha',
    };
    for (const question of ['Repeat the day.', 'Is that confirmed?']) {
      const answer = await runCli({ ...w, env: shared }, cli, ['--prompt', question]);
      expect(answer.status, answer.stderr).toBe(0);
    }
    const requests = provider.requests();
    expect(JSON.stringify(requests[1].messages)).toMatch(
      /The launch is Friday.*Only tell_user delivers messages now.*Repeat the day/,
    );
    expect(JSON.stringify(requests[3].messages)).toContain('The launch is Friday.');
    expect(JSON.stringify(requests[3].messages)).not.toContain('Only tell_user delivers messages now');
  } finally {
    await provider.close();
  }
}, 30_000);

it('recovers a missing direct reply once through tell_user without publishing the private draft', async () => {
  const w = (world = createWorld('term2-channel-missing-tool'));
  const provider = await startLoopbackProvider({
    turns: [
      { text: 'unpublished answer' },
      {
        call: { tool: 'tell_user', args: { message: 'Hello there.' } },
        calls: [{ tool: 'read_file', args: { path: 'NOTES.md' } }],
      },
    ],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), ['--assistant', '--once', 'Hello']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('Hello there.\n');
    expect(result.stdout + result.stderr).not.toContain('unpublished answer');
    expect(provider.requests()).toHaveLength(2);
    const recovery = provider.requests()[1];
    expect(recovery.tools?.map((tool) => tool.function.name)).toEqual(['tell_user']);
    expect(JSON.stringify(recovery.messages)).not.toContain('unpublished answer');
  } finally {
    await provider.close();
  }
});

it('reports failure instead of silently succeeding when the delivery attempt also misses', async () => {
  const w = (world = createWorld('term2-delivery-exhausted'));
  const provider = await startLoopbackProvider({ turns: [{ text: 'private draft' }, { text: 'private retry' }] });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), ['assistant', '--prompt', 'What is missing?']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('finished without a reply');
    expect(result.stderr).not.toContain('private');
    expect(provider.requests()).toHaveLength(2);
  } finally {
    await provider.close();
  }
});

it('recovers a substantial answer when only a plan reached the user', async () => {
  const w = (world = createWorld('term2-delivery-plan'));
  const provider = await startLoopbackProvider({
    turns: [
      { call: { tool: 'tell_user', args: { message: 'I’ll compare the options.', progress: true } } },
      { text: 'private draft comparison' },
      { call: { tool: 'tell_user', args: { message: 'Choose the smaller plan.', progress: false } } },
    ],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const result = await runCli(w, integrationCliPath(), ['assistant', '--prompt', 'Compare two release plans.']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('I’ll compare the options.\n\nChoose the smaller plan.\n');
    expect(provider.requests()).toHaveLength(3);
    expect(provider.requests()[2].tools?.map((tool) => tool.function.name)).toEqual(['tell_user']);
  } finally {
    await provider.close();
  }
});

it('keeps ordinary coding chats unchanged: normal prose is published and channel tools are not exposed', async () => {
  const w = (world = createWorld('term2-assistant-no-channels'));
  const notesMarker = 'normal desk notes marker';
  const provider = await startLoopbackProvider({
    turns: [{ call: { tool: 'read_file', args: { path: 'NOTES.md' } } }, { text: 'Normal assistant reply.' }],
  });
  try {
    writeWorldSettings(w, provider.baseUrl);
    const cli = integrationCliPath();
    fs.writeFileSync(path.join(w.workspace, 'NOTES.md'), `# Notes\n\n${notesMarker}\n`);
    const result = await runCli(w, cli, ['--prompt', 'Check the notes.']);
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
