import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { integrationCliPath } from '../helpers/integration-cli.js';
import { spawnTerminal } from '../helpers/terminal-e2e.js';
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
  'offers recent projects locally and shares only the chosen work with the assistant',
  async () => {
    const w = (world = createWorld('term2-intro'));
    const provider = await startLoopbackProvider({
      turns: [
        { text: 'ordinary reply' },
        { text: 'assistant reply' },
        { text: 'follow-up' },
        { text: 'ordinary again' },
      ],
    });
    try {
      writeWorldSettings(w, provider.baseUrl);
      const ask = async (assistant: boolean) => {
        const reply = await runCli(
          w,
          integrationCliPath(),
          [...(assistant ? ['--assistant', '--once'] : []), 'What is my current focus?'],
          { cwd: w.outside },
        );
        expect(reply.status, reply.stderr).toBe(0);
      };
      await ask(false);
      const intro = async (focus: string, selection: string) => {
        const terminal = spawnTerminal('node', [integrationCliPath(), '--assistant', '--onboard'], {
          cwd: w.workspace,
          env: w.env,
        });
        try {
          await terminal.waitForOutput('What are you working on?');
          terminal.write(focus + '\r');
          await terminal.waitForOutput('Numbers or paths');
          expect(terminal.getVisibleOutput()).toContain(w.workspace);
          expect(terminal.getVisibleOutput()).toContain(w.outside);
          terminal.write(selection + '\r');
          expect((await terminal.waitForExit()).exitCode).toBe(0);
        } finally {
          terminal.dispose();
        }
      };
      await intro('Prepare the orchard launch', '2');
      expect(provider.requests()).toHaveLength(1);
      await ask(true);
      const request = JSON.stringify(provider.requests()[1].messages);
      expect(request).toContain('Prepare the orchard launch');
      expect(request).toContain(w.outside);
      expect(request).not.toContain(w.workspace);
      await intro('Organize the harvest', '');
      await ask(true);
      const revised = JSON.stringify(provider.requests()[2].messages);
      expect(revised).toContain('Organize the harvest');
      expect(revised).toContain(w.outside);
      await ask(false);
      expect(JSON.stringify(provider.requests()[3].messages)).not.toContain('Organize the harvest');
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
  'uses the configured provider and resumes the assistant independently of ordinary chats',
  async () => {
    const w = (world = createWorld('term2-home-chat'));
    const provider = await startLoopbackProvider({
      turns: [{ text: 'first response' }, { text: 'second response' }, { text: 'regular response' }],
    });
    try {
      writeWorldSettings(w, provider.baseUrl, { agent: { favoriteModels: ['mockprov/favorite'] } });
      for (const prompt of ['save the project name callisto', 'what is the name?']) {
        const r = await runCli(w, integrationCliPath(), ['--assistant', '--once', prompt]);
        expect(r.status, r.stderr).toBe(0);
      }
      const regular = await runCli(w, integrationCliPath(), ['ordinary chat']);
      expect(regular.status, regular.stderr).toBe(0);
      const requests = provider.requests();
      expect(requests[0].model).toBe('mock-alpha');
      expect(JSON.stringify(requests[0].messages)).toContain('## Continuity');
      expect(JSON.stringify(requests[1].messages)).toContain('callisto');
      expect(JSON.stringify(requests[2].messages)).not.toContain('callisto');
      expect(fs.readdirSync(w.conversations).filter((f) => f.endsWith('.jsonl'))).toHaveLength(1);
      const models = await runCli(w, integrationCliPath(), ['--assistant', '--models']);
      expect(models.stdout).toContain('mockprov/favorite');
      expect(models.stdout).not.toContain('test-key');
      expect(models.stdout).not.toContain(provider.baseUrl);
    } finally {
      await provider.close();
    }
  },
  60000,
);
