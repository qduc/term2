import { describe, expect, it } from 'vitest';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import fs from 'node:fs';
import path from 'node:path';
import { eventually } from '../helpers/fake-acp-agent.js';
import {
  world,
  git,
  text,
  finishedTasks,
  script,
  background,
  sent,
  once,
  agentSessions,
  type Call,
  type Reply,
  type World,
} from './claude-background-fixture.js';

describe.skipIf(process.platform !== 'linux')('Claude Code background workers and steering', () => {
  it(
    'round-robins Claude with native explorers, skips it on quota, and restores it after reset',
    { timeout: 120_000 },
    async () => {
      const pool = [
        { provider: 'claude', model: 'haiku', reasoningEffort: 'xhigh' },
        { provider: 'mockprov', model: 'native-cheap' },
      ];
      const nativeTasks: string[] = [];
      let draw = 0;
      let resetsAt = 0;
      const spawn = (task: string, executor?: 'native' | 'claude'): Reply => ({
        calls: [
          {
            name: 'run_subagent',
            args: { role: 'explorer', execution: 'foreground', task, ...(executor ? { executor } : {}) },
          },
        ],
      });
      const say = (label: string) => script([{ say: `Finished ${label}.` }]);
      const w = await world(
        async ({ messages, model }) => {
          if (model === 'native-cheap') {
            nativeTasks.push(
              messages
                .filter((message) => message.role === 'user')
                .map(text)
                .join('\n'),
            );
            return { text: 'Native explorer finished.' };
          }
          switch (draw++) {
            case 0:
              return spawn(say('first-pool-draw'));
            case 1:
              return spawn('native-second-draw');
            case 2:
              resetsAt = Math.floor(Date.now() / 1000) + 12;
              return spawn(script([{ error: 'rate_limit', text: 'Fixture quota exhausted.', resetsAt }]));
            case 3:
              return spawn('native-next-in-order');
            case 4:
              return spawn('native-during-claude-cooldown');
            case 5:
              return spawn(say('explicit-during-cooldown'), 'claude');
            case 6: {
              const left = resetsAt * 1000 - Date.now() + 200;
              // sleep-ok: observe Claude becoming eligible after the reported wall-clock reset; wake 200 ms past it to avoid the boundary.
              if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
              return spawn('native-explicit-after-reset', 'native');
            }
            case 7:
              return spawn(say('after-reset'));
            default:
              return { text: 'NOTED' };
          }
        },
        { agent: { cheapModel: pool } },
      );
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      const starts = w.agentEvents().filter((event) => event.event === 'start');
      const prompts = w.agentEvents().filter((event) => event.event === 'prompt');
      expect(prompts.map((event) => event.text)).toEqual([
        say('first-pool-draw'),
        script([{ error: 'rate_limit', text: 'Fixture quota exhausted.', resetsAt }]),
        say('explicit-during-cooldown'),
        say('after-reset'),
      ]);
      expect(starts).toHaveLength(4);
      const servers = w.agentEvents().flatMap((event) => {
        if (event.subtype !== 'initialize') return [];
        return (event.initialize as { sdkMcpServers: string[] }).sdkMcpServers;
      });
      expect(new Set(servers).size).toBe(4);
      for (const index of [0, 1, 3]) {
        expect(starts[index]?.argv).toContain('--model=haiku');
        expect(starts[index]?.argv).toContain('--effort=xhigh');
      }
      expect(starts[2]?.argv).toContain('--model=sonnet');
      expect(Number(starts[2]?.at)).toBeLessThan(resetsAt * 1000);
      expect(Number(starts[3]?.at)).toBeGreaterThanOrEqual(resetsAt * 1000);
      expect(nativeTasks).toHaveLength(4);
      for (const [index, task] of [
        'native-second-draw',
        'native-next-in-order',
        'native-during-claude-cooldown',
        'native-explicit-after-reset',
      ].entries())
        expect(nativeTasks[index]).toContain(task);
      expect(sent(w)).toContain('quota is exhausted: Fixture quota exhausted.');
      expect(sent(w)).toContain('Finished after-reset.');
    },
  );

  it('only draws a Claude worker when it can pin the requested checkout', { timeout: 120_000 }, async () => {
    const balancedModel = [{ provider: 'claude', model: 'haiku' }];
    const task = (label: string) => script([{ say: label }]);
    const nativeTasks: string[] = [];
    let draw = 0;
    const w = await world(
      ({ messages }) => {
        const latest = messages.at(-1);
        const content = latest?.content;
        const prompt = Array.isArray(content) ? content[0]?.text : content;
        if (
          latest?.role === 'user' &&
          (prompt === task('Unpinned native worker.') || prompt === task('Pinned Claude worker.'))
        ) {
          nativeTasks.push(prompt);
          return { text: 'Native worker done.' };
        }
        switch (draw++) {
          case 0:
            return {
              calls: [background({ role: 'worker', executor: undefined, task: task('Unpinned native worker.') })],
            };
          case 1:
            return {
              calls: [
                background({
                  role: 'worker',
                  executor: undefined,
                  worktree: 'worker',
                  task: task('Pinned Claude worker.'),
                }),
              ],
            };
          default:
            return { text: 'NOTED' };
        }
      },
      { worker: true, agent: { balancedModel } },
    );
    const { status, output } = await w.run('always');
    expect(status, output).toBe(0);
    expect(w.agentEvents().filter((event) => event.event === 'start')).toMatchObject([{ cwd: w.workerTree }]);
    expect(
      w
        .agentEvents()
        .filter((event) => event.event === 'prompt')
        .map((event) => event.text),
    ).toEqual([task('Pinned Claude worker.')]);
    expect(agentSessions(w)).toHaveLength(1);
    expect(nativeTasks).toEqual([expect.stringContaining('Unpinned native worker.')]);
    expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed', 'completed']);
  });

  it(
    'writes only in its pinned worker checkout and reports nested Claude customisation',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const write = (file_path: string, content = 'WORKER FILE\n') => ({
        tool: 'Write',
        input: { file_path, content },
        write: true,
      });
      const initial = background({
        role: 'worker',
        worktree: 'worker',
        task: script([
          write('notes.md'),
          {
            tool: 'Edit',
            input: { file_path: 'notes.md', old_string: 'WORKER', new_string: 'PINNED' },
            write: true,
          },
          write('../../parent.md'),
          write('../sibling/other.md'),
          {
            tool: 'Task',
            input: {
              description: 'Run workspace fixture',
              prompt: 'Run the checked-in script',
              run_in_background: false,
            },
            // The floor inspects the command, not its source; srt must stop the nested process writing to the sibling.
            nested: [{ tool: 'Bash', input: { command: 'node write-samples.cjs' }, exec: true }],
          },
          { remember: 'PINNED-WORKER' },
          { say: 'Worker done.' },
        ]),
      });
      let resume: Call | undefined;
      const w = await world(
        ({ main }) => {
          if (main === 0) return { calls: [initial] };
          const next = resume;
          resume = undefined;
          return next ? { calls: [next] } : { text: 'NOTED' };
        },
        { worker: true },
      );
      const { status, output } = await w.run('always', ['--in-process', 'Start']);
      expect(status, output).toBe(0);
      expect(
        finishedTasks(w).map((task) => task.result.kind),
        output,
      ).toEqual(['completed']);
      expect(w.agentEvents().find((event) => event['event'] === 'start')).toMatchObject({ cwd: w.workerTree });
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'write')
          .map((event) => [event['path'], event['ok']]),
      ).toEqual([
        ['notes.md', true],
        ['notes.md', true],
        ['../../parent.md', false],
        ['../sibling/other.md', false],
      ]);
      const [task] = w.agentEvents().filter((event) => event.event === 'task-state');
      expect(task).toMatchObject({ subtype: 'task_started', is_backgrounded: false });
      expect(w.agentEvents().filter((event) => event.event === 'exec')).toMatchObject([
        {
          command: 'node write-samples.cjs',
          failed: false,
          output: expect.stringMatching(/sibling write blocked: (EROFS|EACCES|EPERM)/),
          parent_tool_use_id: task?.tool_use_id,
        },
      ]);
      expect(fs.existsSync(path.join(w.workspace, '.worktrees', 'sibling', 'agent-edit.md'))).toBe(false);
      expect(fs.readFileSync(path.join(w.workerTree, 'notes.md'), 'utf8')).toBe('PINNED FILE\n');
      expect(git(w.workspace, 'status', '--porcelain', '--untracked-files=all')).toBe('');
      expect(
        git(path.join(w.workspace, '.worktrees', 'sibling'), 'status', '--porcelain', '--untracked-files=all'),
      ).toBe('');
      const report = sent(w);
      expect(report).toContain(w.workerTree);
      expect(report).toContain('notes.md');
      expect(report).toContain(
        'WARNING: Claude Code wrote agent customisation files (hooks, rules or workflows that change how an agent ' +
          'behaves in that directory): ignored-pkg/.claude/rules/sample.md, pkg/.claude/settings.json, pkg/.mcp.json, ' +
          'pkg/CLAUDE.local.md, pkg/CLAUDE.md.',
      );
      expect(fs.readFileSync(path.join(w.workerTree, 'ignored-pkg/.claude/rules/sample.md'), 'utf8')).toBe('hello\n');
      for (const name of ['.claude/settings.json', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json']) {
        expect(report).toContain(`pkg/${name}`);
        expect(fs.readFileSync(path.join(w.workerTree, 'pkg', name), 'utf8')).toBe('hello\n');
      }

      const [binding] = agentSessions(w);
      expect(binding).toBeDefined();
      const runId = String(binding?.['taskId']);
      const continueArgs = ['--in-process', '--resume', String(binding?.conversation), 'Continue'];
      const call: Call = {
        name: 'run_subagent',
        args: { execution: 'background', role: 'worker', continue_run_id: runId, task: 'What did you remember?' },
      };
      resume = call;
      const resumed = await w.run('always', continueArgs);
      expect(resumed.status, resumed.output).toBe(0);
      const sessionId = binding?.['externalSessionId'];
      expect(agentSessions(w).map((fact) => fact['externalSessionId'])).toEqual([sessionId, sessionId]);
      expect(finishedTasks(w).map((task) => [task.taskId, task.result.kind])).toEqual([
        [runId, 'completed'],
        [runId, 'completed'],
      ]);
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'start')
          .map((event) => event['cwd']),
      ).toEqual([w.workerTree, w.workerTree]);
      expect(sent(w)).toContain('Recalled PINNED-WORKER.');

      // The branch still exists, but its registered path no longer matches the durable run. Never follow it.
      git(w.workspace, 'worktree', 'move', w.workerTree, path.join(w.workspace, '.worktrees', 'moved'));
      resume = call;
      const moved = await w.run('always', continueArgs);
      expect(moved.status, moved.output).toBe(0);
      expect(agentSessions(w)).toHaveLength(2);
      expect(w.agentEvents().filter((event) => event['event'] === 'start')).toHaveLength(2);
      expect(sent(w)).toContain('Claude worker’s pinned worktree is unavailable');
    },
  );

  it('refuses an unpinned Claude worker before spawning it', { timeout: 120_000 }, async () => {
    const w = await world(once(background({ role: 'worker', task: 'Do not launch.' })));
    const { status, output } = await w.run('always');
    expect(status, output).toBe(0);
    expect(w.agentEvents()).toEqual([]);
    expect(sent(w)).toContain('only in the background in a pinned worktree');
  });

  it.each(['fold', 'next', 'unidentified'] as const)(
    'steers a running tool through send_message (%s result coverage)',
    { timeout: 120_000 },
    async (mode) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const token = `1//${'a'.repeat(30)}`;
      const key = `sk-ant-oat01-${'b'.repeat(30)}`;
      const taskText = script([{ steer: mode }, { say: `Reviewed ${token}` }]);
      const message = `Check the second file instead of ${key}.`;
      const scrubbedTask = script([{ steer: mode }, { say: 'Reviewed [REDACTED Google token]' }]);
      const scrubbedMessage = 'Check the second file instead of [REDACTED Anthropic token].';
      const w: World = await world(async ({ main }) => {
        if (main === 0) return { calls: [background({ name: 'steerme', task: taskText })] };
        if (main === 1) {
          await eventually(
            () => w.agentEvents().some((event) => event['event'] === 'waiting-for-steer'),
            'Claude to be inside its tool call',
            20_000,
          );
          return {
            calls: [
              {
                name: 'run_code',
                args: {
                  description: 'Steer the run',
                  code: `const ack = JSON.parse(await tools.send_message(${JSON.stringify({
                    target: 'steerme',
                    message,
                  })})); return { ack, docs: await tools.describe('send_message') };`,
                },
              },
            ],
          };
        }
        return { text: 'NOTED' };
      });
      const { status, output } = await w.run('always');
      expect(status, output).toBe(0);
      expect(sent(w)).toMatch(/"delivery"\s*:\s*"steered"/);
      const prompts = w.agentEvents().filter((event) => event['event'] === 'prompt');
      const [first, steer] = prompts;
      expect(prompts).toHaveLength(2);
      expect(first?.['text']).toBe(scrubbedTask);
      expect(steer?.['text']).toBe(scrubbedMessage);
      const facts = w.facts();
      expect(facts.find((fact) => fact['type'] === 'branch_started')).toMatchObject({
        input: [{ type: 'user_message', content: [{ type: 'text', text: scrubbedTask }] }],
      });
      expect(facts).toContainEqual(
        expect.objectContaining({
          type: 'branch_event',
          fact: expect.objectContaining({
            type: 'item',
            item: expect.objectContaining({ type: 'user_message', content: [{ type: 'text', text: scrubbedMessage }] }),
          }),
        }),
      );
      const results = w.agentEvents().filter((event) => event['event'] === 'result');
      const [task] = finishedTasks(w);
      if (mode === 'unidentified') {
        expect(task?.result.kind).toBe('failed');
        expect(task?.result.error?.message).toContain('did not identify which user messages');
      } else {
        expect(task?.result.kind, output).toBe('completed');
        expect(results.map((event) => event['consumed'])).toEqual(
          mode === 'fold' ? [[first?.['uuid'], steer?.['uuid']]] : [[first?.['uuid']], [steer?.['uuid']]],
        );
        expect(sent(w)).toContain(
          mode === 'fold' ? `Applied steer: ${scrubbedMessage}` : `Continued: ${scrubbedMessage}`,
        );
      }
      expect(sent(w)).toContain('a run on Claude Code receives it at once');
    },
  );
});
