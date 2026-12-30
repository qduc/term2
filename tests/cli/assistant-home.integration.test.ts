import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { integrationCliPath } from '../helpers/integration-cli.js';
import { spawnTerminal } from '../helpers/terminal-e2e.js';
import { HARNESS_IDLE_ENV, waitForHarnessIdleGeneration, sendLine } from '../helpers/harness-waits.js';
import {
  createWorld,
  removeWorld,
  runCli,
  startLoopbackProvider,
  writeWorldSettings,
  type World,
} from '../helpers/loopback-chat-world.js';

let world: World | undefined;
afterEach(() => {
  removeWorld(world);
  world = undefined;
});

it.skipIf(process.platform === 'win32')(
  'uses only approved previews for a conversational introduction and remembers the reply in assistant chats',
  async () => {
    const w = (world = createWorld('term2-intro'));
    const opening = 'You seem to be planning an orchard launch. What’s the deadline?';
    const provider = await startLoopbackProvider({
      models: ['mock-alpha', 'mock-beta'],
      turns: [
        { text: 'private ordinary reply' },
        { text: JSON.stringify({ opening, projects: ['p0', '/untrusted/model/path'] }) },
        { text: 'assistant reply' },
        { text: 'invalid JSON' },
        { text: 'follow-up' },
        { text: 'ordinary again' },
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, {
        agent: {
          smartModel: [
            { provider: 'claude', model: 'external' },
            { provider: 'mockprov', model: 'mock-beta' },
          ],
        },
      });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: w.outside, env: w.env });
      git('init', '-q', '-b', 'feature/harvest');
      for (const subject of ['Prepare harvest forecast', 'password=private-canary']) {
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', subject);
      }
      const ask = async (assistant: boolean) => {
        const reply = await runCli(
          w,
          integrationCliPath(),
          [
            ...(assistant ? ['--assistant', '--once'] : []),
            'Plan orchard launch. ' + 'Details '.repeat(30) + 'private prompt tail',
          ],
          { cwd: w.outside },
        );
        expect(reply.status, reply.stderr).toBe(0);
      };
      await ask(false);
      const intro = async (consent: boolean, expected: string, focus: string) => {
        const terminal = spawnTerminal('node', [integrationCliPath(), '--assistant', '--onboard'], {
          cwd: w.workspace,
          env: w.env,
        });
        try {
          await terminal.waitForOutput('type a model name to search');
          expect(terminal.getVisibleOutput()).toContain('mockprov/mock-beta');
          terminal.write('\r');
          await terminal.waitForOutput('Type yes to catch up');
          expect(terminal.getVisibleOutput()).toContain('recent work in outside');
          // submit-ok: This readline prompt runs before TUI startup, with no idle generation or composer.
          terminal.write('preview\r');
          await terminal.waitForOutput('Send this activity?');
          expect(terminal.getVisibleOutput()).toContain('Prepare harvest forecast');
          terminal.write(consent ? 'yes\r' : 'n\r');
          if (consent) {
            await terminal.waitForOutput(expected);
            terminal.write(focus + '\r');
          }
          expect((await terminal.waitForExit()).exitCode).toBe(0);
          // absence-ok: The introduction process has exited; its entire preview is in the captured transcript.
          expect(terminal.getOutput()).not.toContain('private-canary');
        } finally {
          terminal.dispose();
        }
      };
      await intro(false, '', '');
      expect(provider.requests()).toHaveLength(1);
      await intro(true, 'What’s the deadline?', 'By mid September');
      expect(provider.requests()).toHaveLength(2);
      const request = provider.requests()[1];
      expect(request.model).toBe('mock-beta');
      expect(request.tools ?? []).toHaveLength(0);
      const sent = JSON.stringify(request.messages);
      for (const clue of ['Plan orchard launch', 'feature/harvest', 'Prepare harvest forecast'])
        expect(sent).toContain(clue);
      for (const secret of [w.root, 'private-canary', 'private ordinary reply', 'private prompt tail'])
        expect(sent).not.toContain(secret);
      await ask(true);
      const context = JSON.stringify(provider.requests()[2].messages);
      expect(provider.requests()[2].model).toBe('mock-beta');
      expect(context).toContain(opening);
      expect(context).toContain('By mid September');
      expect(context).toContain(w.outside);
      expect(context).not.toContain('/untrusted/model/path');
      expect(context).not.toContain('Prepare harvest forecast');
      await intro(true, 'What would you like me to remember', 'Organize the harvest');
      await ask(true);
      expect(JSON.stringify(provider.requests()[4].messages)).toContain('Organize the harvest');
      await ask(false);
      expect(provider.requests()[5].model).toBe('mock-alpha');
      expect(JSON.stringify(provider.requests()[5].messages)).not.toContain('Organize the harvest');
    } finally {
      await provider.close();
    }
  },
  60000,
);

it.skipIf(process.platform === 'win32')(
  'takes a catch-up correction in the shared conversation and keeps it on resume',
  async () => {
    const w = (world = createWorld('term2-first-chat'));
    const opening = 'You seem to be finishing checkout. Should I check for duplicate payments?';
    const provider = await startLoopbackProvider({
      turns: [
        { text: 'ordinary' },
        { text: JSON.stringify({ opening, projects: ['p0'] }) },
        { text: 'Understood.' },
        { text: 'Resumed.' },
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl);
      const cli = integrationCliPath();
      const seed = await runCli(w, cli, ['Check the checkout flow'], { cwd: w.outside });
      expect(seed.status, seed.stderr).toBe(0);
      const idle = path.join(w.root, 'assistant-idle');
      const terminal = spawnTerminal('node', [cli, '--assistant'], {
        cwd: w.workspace,
        env: { ...w.env, [HARNESS_IDLE_ENV]: idle },
      });
      const correction = 'Checkout shipped. Focus on refunds for Friday.';
      try {
        await terminal.waitForOutput('type a model name to search');
        terminal.write('\r');
        await terminal.waitForOutput('Type yes to catch up');
        // submit-ok: This is a pre-TUI consent question. The chat publishes its first idle generation afterward.
        terminal.write('yes\r');
        await terminal.waitForOutput('Should I check for duplicate payments?');
        await waitForHarnessIdleGeneration(idle, { timeoutMs: 15000 });
        expect(provider.requests()).toHaveLength(2);
        await sendLine(terminal, idle, correction, { timeoutMs: 15000 });
        const response = JSON.stringify(provider.requests()[2].messages);
        expect(response).toContain(opening);
        expect(response).not.toContain('activityKeys');
        expect(response).toContain(correction);
      } finally {
        terminal.dispose();
      }
      const reopen = async (name: string, expectOffer: boolean) => {
        const again = path.join(w.root, name);
        const resumed = spawnTerminal('node', [cli, '--assistant'], {
          cwd: w.workspace,
          env: { ...w.env, [HARNESS_IDLE_ENV]: again },
        });
        try {
          if (expectOffer) {
            await resumed.waitForOutput('Type yes to catch up');
            resumed.write('\r');
          }
          await waitForHarnessIdleGeneration(again, { timeoutMs: 15000 });
          expect(provider.requests()).toHaveLength(3);
        } finally {
          resumed.dispose();
        }
      };
      await reopen('unchanged', false);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: w.outside, env: w.env });
      git('init', '-q', '-b', 'refunds');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'Refunds');
      await reopen('changed', true);
      await reopen('dismissed', false);
      const resume = await runCli(w, cli, ['--assistant', '--once', 'What matters next?']);
      expect(resume.status, resume.stderr).toBe(0);
      expect(JSON.stringify(provider.requests()[3].messages)).toContain(correction);
      expect(JSON.stringify(provider.requests()[3].messages)).toContain(opening);
    } finally {
      await provider.close();
    }
  },
  60000,
);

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
        await terminal.waitForOutput('What would you like me to remember');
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
