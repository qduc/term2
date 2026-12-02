/**
 * Claude Code in the background (docs/plans/subagents/claude-code-external-agent.md §8, Phase 5b): a background
 * explorer through the built headless CLI, its question to the parent model, Claude's own background work refused by
 * policy, steering, crash recovery, and its usage recorded as subscription spend. A loopback root model answers
 * by rule from what it was sent; the scripted stream-json CLI (tests/fixtures/claude-agent/
 * fake-claude.mjs), driven by the real Agent SDK, stands in for `claude` behind the real containment launcher.
 *
 * The outside paths in the scripts are data: the fixture only reports them as tool calls and runs nothing a test does
 * not script, and HOME is a scratch directory.
 */
import { describe, expect, it } from 'vitest';
import { probeContainment } from '../../src/delegation/external/containment/containment.js';
import fs from 'node:fs';
import path from 'node:path';
import { alive, eventually, recordedLauncher } from '../helpers/fake-acp-agent.js';
import {
  world,
  text,
  finishedTasks,
  refusals,
  script,
  background,
  sent,
  once,
  agentSessions,
  continuation,
  type Call,
} from './claude-background-fixture.js';

describe.skipIf(process.platform !== 'linux')('Claude Code in the background', () => {
  it(
    'resumes the interrupted Claude transcript by ID after a SIGKILL and sweeps the old containment state',
    { timeout: 120_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let resume: Call | undefined;
      const w = await world(
        ({ main }) => {
          if (main === 0)
            return { calls: [background({ task: script([{ remember: 'PRICKLY-PEAR' }, { hold: true }]) })] };
          if (resume) {
            const call = resume;
            resume = undefined;
            return { calls: [call] };
          }
          return { text: 'NOTED' };
        },
        { crashFixture: true },
      );
      const placeholder = path.join(w.workspace, '.claude');
      expect(fs.existsSync(placeholder)).toBe(false);
      // Without --in-process this would kill only the headless client, not its daemon or the Claude run.
      const original = w.start('always', ['--in-process', 'Start']);
      await eventually(
        () => agentSessions(w).length === 1 && w.outcomes().includes('1:allow'),
        'the session ID to be durable and its tool to be in flight',
        20_000,
      );
      const [session] = agentSessions(w);
      const runId = String(session?.['taskId']);
      const conversation = String(session?.conversation);
      const sessionId = String(session?.['externalSessionId']);
      expect(fs.existsSync(path.join(w.transcripts, `${sessionId}.jsonl`))).toBe(true);
      expect(fs.lstatSync(placeholder).isDirectory()).toBe(true);
      const launcher = await recordedLauncher(w.stateDirectory);
      const [oldRecord] = fs.readdirSync(w.stateDirectory).filter((name) => name.endsWith('.json'));
      expect(finishedTasks(w)).toEqual([]);
      original.child.kill('SIGKILL');
      expect((await original.completion).signal).toBe('SIGKILL');
      await eventually(() => !alive(launcher), 'the killed CLI’s contained launcher to die', 5_000);
      expect(fs.existsSync(placeholder)).toBe(true);
      expect(fs.existsSync(path.join(w.stateDirectory, oldRecord!))).toBe(true);
      resume = continuation(runId, 'What did you remember?');
      const { status, output } = await w.run('always', ['--in-process', '--resume', conversation, 'Continue']);
      expect(status, output).toBe(0);
      expect(agentSessions(w).map((fact) => fact['externalSessionId'])).toEqual([sessionId, sessionId]);
      expect(
        w
          .agentEvents()
          .filter((event) => event['event'] === 'resume')
          .map((event) => event['sessionId']),
      ).toEqual([sessionId]);
      expect(finishedTasks(w).map((fact) => [fact.taskId, fact.result.kind])).toEqual([
        [runId, 'interrupted'],
        [runId, 'completed'],
      ]);
      expect(sent(w)).toContain('Recalled PRICKLY-PEAR.');
      expect(fs.existsSync(placeholder)).toBe(false);
      expect(fs.existsSync(path.join(w.stateDirectory, oldRecord!))).toBe(false);
      expect(fs.readdirSync(path.join(w.stateDirectory, 'runs'))).toEqual([]);
    },
  );

  it.each(['missing', 'different'] as const)(
    'does not silently switch sessions when resuming Claude (%s)',
    { timeout: 120_000 },
    async (kind) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let resume: Call | undefined;
      const w = await world(({ main }) => {
        if (main === 0) return { calls: [background({ task: script([{ remember: 'PLUM' }, { say: 'Saved.' }]) })] };
        if (resume) {
          const call = resume;
          resume = undefined;
          return { calls: [call] };
        }
        return { text: 'NOTED' };
      });
      const first = await w.run('always');
      expect(first.status, first.output).toBe(0);
      const [session] = agentSessions(w);
      const runId = String(session?.['taskId']);
      const transcript = path.join(w.transcripts, `${session?.['externalSessionId']}.jsonl`);
      expect(fs.existsSync(transcript)).toBe(true);
      if (kind === 'missing') fs.unlinkSync(transcript);
      resume = continuation(runId, `scenario:script ${JSON.stringify({ init: { session_id: 'wrong-session-id' } })}`);
      const second = await w.run('always', ['--resume', String(session?.conversation), 'Continue']);
      expect(second.status, second.output).toBe(0);
      expect(agentSessions(w)).toHaveLength(1);
      if (kind === 'missing') {
        expect(w.agentEvents().filter((event) => event['event'] === 'start')).toHaveLength(1);
        expect(sent(w)).toContain('no longer has this session in the current workspace');
      } else {
        expect(
          finishedTasks(w).map((fact) => fact.result.kind),
          `${second.output}\n${JSON.stringify(w.facts().slice(-10))}`,
        ).toEqual(['completed', 'failed']);
        expect(sent(w)).toContain('opened a different session instead of resuming');
      }
      expect(sent(w)).toContain('start a new run without continue_run_id');
    },
  );

  it('refuses filesystem-wide globs and globs that climb above a wildcard', { timeout: 180_000 }, async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
    const w = await world(
      once(
        background({
          task: script([
            { tool: 'Glob', input: { pattern: '/**' } },
            { tool: 'Glob', input: { pattern: '/*' } },
            { tool: 'Glob', input: { pattern: '*.md' } }, // Break the refusal streak.
            { tool: 'Glob', input: { pattern: '*/../../x/*' } },
            { tool: 'Glob', input: { pattern: '~/*/../../x/*' } },
            { tool: 'Glob', input: { pattern: '*.md' } },
            { tool: 'Glob', input: { pattern: '*\\..' } },
            { tool: 'Glob', input: { pattern: '*/\\../x' } },
            { tool: 'Glob', input: { pattern: '*.md' } },
            { tool: 'Glob', input: { pattern: '*/\\.\\./x' } },
            { say: 'Searches decided.' },
          ]),
        }),
      ),
    );
    const { status, output } = await w.run('off');
    expect(status, output).toBe(0);
    expect(w.outcomes(), sent(w).slice(-4_000)).toEqual([
      '0:deny',
      '1:deny',
      '2:allow',
      '3:deny',
      '4:deny',
      '5:allow',
      '6:deny',
      '7:deny',
      '8:allow',
      '9:deny',
    ]);
    const reasons = refusals(w);
    expect(reasons).toHaveLength(7);
    for (const reason of reasons) expect(reason).toContain("a search of / reaches Term2's credential floor");
    expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
  });

  it(
    'runs a background explorer in Ask mode: workspace searches pass, its own background work and sandbox escape are refused by policy',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(
        once(
          background({
            task: script([
              // No native search tool here: each is decided as a native read of the directories it walks.
              { tool: 'Glob', input: { pattern: '**/*.md' } },
              // Claude's own background work outlives the turn; refused by policy, and Claude carries on.
              { tool: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
              { tool: 'Agent', input: { description: 'look', prompt: 'look around', run_in_background: true } },
              // An allowed call between: three refusals in a row reach the refusal limit, which stops a run.
              { tool: 'Grep', input: { pattern: 'hello', output_mode: 'content' } },
              // Claude Code's own sandbox is always off inside Term2's: the flag means nothing, so it is refused too.
              { tool: 'Bash', input: { command: 'ls', dangerouslyDisableSandbox: true } },
              { tool: 'Task', input: { description: 'look', prompt: 'look around', subagent_type: 'Explore' } },
              { say: 'Explored in the background.' },
            ]),
          }),
        ),
      );
      const { status, output } = await w.run('off');
      expect(status, output).toBe(0);
      expect(
        finishedTasks(w).map((task) => task.result.kind),
        `${output}\n${sent(w).slice(-4_000)}`,
      ).toEqual(['completed']);
      expect(w.outcomes()).toEqual(['0:allow', '1:deny', '2:deny', '3:allow', '4:deny', '5:allow']);
      const reasons = refusals(w);
      expect(reasons).toHaveLength(3);
      for (const reason of reasons.slice(0, 2))
        expect(reason).toContain("Term2 refuses Claude Code's own background work");
      expect(reasons[2]).toContain('Term2 refuses dangerouslyDisableSandbox');
      // A policy refusal is the call's result: no interrupt, one prompt, the run goes on to its answer.
      const answers = w.agentEvents().flatMap((event) => (event['event'] === 'script' ? [event['answer']] : []));
      expect([answers[1], answers[2], answers[4]]).toEqual([
        expect.not.objectContaining({ interrupt: true }),
        expect.not.objectContaining({ interrupt: true }),
        expect.not.objectContaining({ interrupt: true }),
      ]);
      expect(w.agentEvents().filter((event) => event['event'] === 'prompt')).toHaveLength(1);
      expect(sent(w)).toContain('Explored in the background.');
      // The background framing tells Claude its questions reach the delegating agent.
      const initialize = w.agentEvents().find((event) => event['subtype'] === 'initialize');
      expect(JSON.stringify(initialize)).toContain('it reaches the agent that delegated this task');
    },
  );

  it.each([
    [
      'a Grep path',
      (w: { outside: string; workspace: string }) => ({ tool: 'Grep', input: { pattern: 'x', path: w.outside } }),
    ],
    // An absolute pattern inside the workspace does not hide the directory the Glob is given.
    [
      'a Glob path beside an absolute workspace pattern',
      (w: { outside: string; workspace: string }) => ({
        tool: 'Glob',
        input: { pattern: `${w.workspace}/*.md`, path: w.outside },
      }),
    ],
  ])(
    'fails a background explorer in Ask mode when a foreground Task searches outside the workspace (%s)',
    { timeout: 180_000 },
    async (_label, outsideStep) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const late: { step?: unknown } = {};
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  task: script([
                    {
                      tool: 'Task',
                      input: { description: 'Search for text', prompt: 'Search the fixture', run_in_background: false },
                      nested: [{ tool: 'Grep', input: { pattern: 'hello', path: 'README.md' } }, late.step],
                    },
                    { say: 'Never reached.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      late.step = outsideStep(w);
      const { output } = await w.run('off');
      const [task] = finishedTasks(w);
      expect(task?.result.kind, output).toBe('failed');
      expect(task?.result.error?.message).toMatch(/needed approval; a background run can't ask$/);
      // The outside search never got an answer: the run failed while it waited, and Claude was interrupted.
      expect(w.outcomes()).toEqual(['0:allow', '0:allow']);
    },
  );

  it(
    'decides the same outside search in Unattended through the reviewer, and the workspace one by policy',
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      let outside = '';
      const w = await world(({ main }) =>
        main === 0
          ? {
              calls: [
                background({
                  task: script([
                    { tool: 'Glob', input: { pattern: '*.md' } },
                    { tool: 'Glob', input: { pattern: '*.txt', path: outside } },
                    { say: 'Both searched.' },
                  ]),
                }),
              ],
            }
          : { text: 'NOTED' },
      );
      outside = w.outside;
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      expect(w.outcomes()).toEqual(['0:allow', '1:allow']);
      expect(sent(w)).toContain('Both searched.');
    },
  );

  it(
    "asks the parent model a background run's question and gives Claude its answer",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const w = await world(({ messages, main }) => {
        if (main === 0)
          return {
            calls: [
              background({
                name: 'asker',
                task: script([
                  { ask: { question: 'Which color?', options: ['Red', 'Blue'] } },
                  { say: 'Done asking.' },
                ]),
              }),
            ],
          };
        const last = text(messages.at(-1)!);
        const question = /messageId: (\S+) \| target: (\S+)/.exec(last);
        if (last.includes('question pending') && question)
          return {
            calls: [
              {
                name: 'run_code',
                args: {
                  description: 'Answer the question',
                  code: `return await tools.send_message(${JSON.stringify({
                    target: question[2],
                    reply_to: question[1],
                    message: 'Blue',
                  })});`,
                },
              },
            ],
          };
        return { text: 'NOTED' };
      });
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(sent(w)).toContain('question: Which color? Choices: Red; Blue; or answer in your own words.');
      const answer = w.agentEvents().find((event) => event['event'] === 'script')?.['answer'];
      expect(answer).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which color?': 'Blue' } } });
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      expect(sent(w)).toContain('Done asking.');
    },
  );

  it(
    "records each prompt's usage as subscription spend that maxUnpricedTokens does not count",
    { timeout: 180_000 },
    async () => {
      expect(await probeContainment()).toMatchObject({ available: true });
      // A ceiling the agent's usage alone would pass many times over, were it unpriced API spend.
      const w = await world(once(background({ task: script([{ say: 'Explored.' }]) })), {
        agent: { runBudget: { maxUnpricedTokens: 10 } },
      });
      const { status, output } = await w.run('unattended');
      expect(status, output).toBe(0);
      expect(finishedTasks(w).map((task) => task.result.kind)).toEqual(['completed']);
      const facts = w.facts();
      const branch = facts.find((fact) => fact['type'] === 'branch_started') as { branchId: string } | undefined;
      const costs = facts.filter((fact) => fact['type'] === 'request_cost_recorded') as unknown as {
        record: { requestId: string; provider: string; model: string; usage?: Record<string, number> };
      }[];
      const agent = costs.filter((fact) => fact.record.provider === 'claude');
      expect(agent.map((fact) => fact.record.requestId)).toEqual([`${branch!.branchId}:1`]);
      // The turn's share of the cumulative modelUsage (main and side model), cache reads counted once.
      expect(agent[0]!.record.usage).toEqual({
        prompt_tokens: 135,
        completion_tokens: 10,
        cache_read_tokens: 100,
        reasoning_tokens: 2,
        total_tokens: 145,
      });
      const unpriced = facts.flatMap((fact) => {
        const evidence = (fact as { evidence?: { evidence?: { dimension?: string; used?: number } } }).evidence
          ?.evidence;
        return fact['type'] === 'budget_observed' && evidence?.dimension === 'unpriced_tokens' ? [evidence.used] : [];
      });
      expect(unpriced.length).toBeGreaterThan(0);
      expect(unpriced.every((used) => used === 0)).toBe(true);
    },
  );
});
