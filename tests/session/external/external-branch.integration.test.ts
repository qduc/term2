/**
 * An external agent's run recorded as a Session branch (docs/plans/subagents/acp-external-agents.md §4.6, §6 Phase 1
 * acceptance 2, 5 and 7). The scripted ACP agent runs under the real containment launcher; a root fixture model
 * launches it through `runNested` with an `external` nested authority, as the Phase 2 executor will. Each scenario's
 * session is then reopened from its log by a fresh store, and its branch facts are checked for the native shape.
 */
import { mkdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DirectSubagentSessions } from '../../../src/delegation/direct/subagent-sessions.js';
import { probeContainment } from '../../../src/delegation/external/containment/containment.js';
import type { ItemId, Model, ToolCallId } from '../../../src/model/index.js';
import type { Fact } from '../../../src/session/facts.js';
import type { DirectSession } from '../../../src/session/facade-types.js';
import type {
  ExternalAgentRunner,
  ExternalApprover,
  ExternalAsker,
} from '../../../src/session/external/external-agent-port.js';
import { forkDirectConversation } from '../../../src/session/fork.js';
import { createDirectSessionStore } from '../../../src/session/store.js';
import type { NestedRunResult, SubagentTaskPort, Tool } from '../../../src/tools/index.js';
import {
  alive,
  eventually,
  fakeAgentWorld,
  recordedLauncher,
  type FakeAgentWorld,
} from '../../helpers/fake-acp-agent.js';

type LaunchInput = {
  readonly prompt: string;
  readonly mode?: 'foreground' | 'background';
  readonly continueRunId?: string;
};
type Options = {
  readonly approve?: ExternalApprover;
  readonly ask?: ExternalAsker;
  /** Wraps the fixture runner, as a test that must stand between the agent's events and the driver does. */
  readonly runner?: (inner: ExternalAgentRunner) => ExternalAgentRunner;
};

const person: ExternalApprover = async () => ({ decision: 'approve', by: 'person' });
const childModel = { provider: 'fixture', model: 'external-child' };
const worlds: FakeAgentWorld[] = [];
const sessions: DirectSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => undefined);
  for (const world of worlds.splice(0)) await world.dispose();
});

/** A runner wrapper that holds the first prompt's end between the runner and the driver until `release()`. */
function holdFirstEnd() {
  let ended!: () => void;
  const firstEnded = new Promise<void>((resolve) => (ended = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const runner = (inner: ExternalAgentRunner): ExternalAgentRunner => ({
    start(launchSpec, host) {
      const run = inner.start(launchSpec, host);
      const events = (async function* () {
        for await (const event of run.events) {
          if (event.type === 'prompt_ended' && event.prompt === 1) {
            ended();
            await released;
          }
          yield event;
        }
      })();
      return Object.assign(Object.create(run) as typeof run, { events });
    },
  });
  return { runner, firstEnded, release };
}

/** A Session whose root model calls `launch` once per `launch <json>` user message, then answers "done". */
function harness(world: FakeAgentWorld, options: Options = {}) {
  const directory = path.join(world.root, 'sessions');
  const workspace = { root: world.workspace, target: 'local' as const, access: 'read_write' as const };
  const runner = options.runner ? options.runner(world.runner()) : world.runner();
  const results: NestedRunResult[] = [];
  const runIds: string[] = [];
  // The continuation bookkeeping a restarted Term2 has: nothing in memory, so it reads the Session log.
  const continuations = new DirectSubagentSessions(
    (code, message) => Object.assign(new Error(message), { code }),
    () => 10,
  );
  let resume: string | undefined;
  // What the root's `steer` calls returned: send_message's path to a run, through the task port a tool call sees.
  const steers: unknown[] = [];
  const steer: Tool = {
    spec: { name: 'steer', description: 'Send a message to a background run', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(raw, context) {
      const input = raw as { target: string; message: string };
      const tasks = (context.app as { subagents?: SubagentTaskPort }).subagents!;
      const result = tasks.message(input.target, input.message);
      steers.push(result);
      return { output: JSON.stringify(result), isError: false };
    },
  };
  const launch: Tool = {
    spec: { name: 'launch', description: 'Launch the external fixture agent', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(raw, context) {
      const input = raw as LaunchInput;
      resume = undefined;
      if (input.continueRunId) {
        const tasks = (context.app as { subagents?: SubagentTaskPort }).subagents;
        const prior = continuations.prior({ continue_run_id: input.continueRunId, role: 'agent' }, 'background', tasks);
        resume = prior?.external?.externalSessionId;
      }
      const result = await context.runNested({
        mode: input.mode ?? 'foreground',
        ...(input.continueRunId ? { runId: input.continueRunId } : {}),
        role: 'agent',
        instructions: 'Fixture role framing.',
        items: [
          { type: 'user_message', id: 'external-task' as ItemId, content: [{ type: 'text', text: input.prompt }] },
        ],
        toolNames: [],
        model: childModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      results.push(result);
      if (result.runId) runIds.push(result.runId);
      return { output: JSON.stringify({ runId: result.runId, outcome: result.outcome.kind }), isError: false };
    },
  };
  let calls = 0;
  const model: Model = {
    ref: { provider: 'fixture', model: 'root' },
    contextWindow: 100_000,
    async *stream(request) {
      const last = request.input.at(-1);
      if (last?.type === 'user_message') {
        const text = last.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
        const call = /^(launch|steer) /.exec(text)?.[1];
        if (call) {
          yield {
            type: 'item',
            item: {
              type: 'tool_call',
              id: `launch-item-${(calls += 1)}` as ItemId,
              callId: `launch-call-${calls}` as ToolCallId,
              toolName: call,
              input: JSON.parse(text.slice(call.length + 1)),
            },
          };
          yield { type: 'done', stopReason: 'tool_use' };
          return;
        }
      }
      yield {
        type: 'item',
        item: {
          type: 'assistant_message',
          id: `root-${(calls += 1)}` as ItemId,
          content: [{ type: 'text', text: 'done' }],
        },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const store = () =>
    createDirectSessionStore({
      directory,
      resolveWorkspace: () => workspace,
      createRuntime: () => ({
        appVersion: 'fixture',
        profile: { id: 'fixture', version: '1', digest: 'fixture' },
        request: { instructions: 'Root fixture', tools: [launch.spec, steer.spec] },
        deps: {
          models: { resolve: () => model, list: () => [model.ref, childModel] },
          tools: {
            get: (name) => (name === 'launch' ? launch : name === 'steer' ? steer : undefined),
            available: () => [launch, steer],
          },
          toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
          authorizeNested: (request) => {
            const text = request.items
              .map((item) =>
                item.type === 'user_message'
                  ? item.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
                  : '',
              )
              .join('');
            return {
              request,
              workspace,
              tools: { get: () => undefined, available: () => [] },
              role: 'agent',
              label: 'External fixture',
              external: {
                runner,
                launch: world.launch(text, resume ? { resumeSessionId: resume } : {}),
                approve: options.approve ?? person,
                ...(options.ask ? { ask: options.ask } : {}),
              },
            };
          },
        },
      }),
    });
  return { store, workspace, results, runIds, model, directory, steers };
}

/** Submit `launch <input>` and wait for the root turn to settle. */
function launch(session: DirectSession, input: LaunchInput): Promise<void> {
  return rootCall(session, `launch ${JSON.stringify(input)}`);
}

/** Submit a root message (the root model turns `<tool> <json>` into that call) and wait for its turn to settle. */
async function rootCall(session: DirectSession, text: string): Promise<void> {
  const terminals = new Set<string>();
  let wake: (() => void) | undefined;
  const capture = session.capture((update) => {
    if (update.type === 'state' && update.state.terminal) terminals.add(update.state.terminal.turnId);
    wake?.();
  });
  try {
    const admitted = await session.submit({
      clientRequestId: `launch-${Math.random()}`,
      content: [{ type: 'text', text }],
    });
    if (admitted.kind !== 'started') throw new Error(`The launch was not started: ${admitted.kind}`);
    while (!terminals.has(admitted.turnId!)) await new Promise<void>((resolve) => (wake = resolve));
  } finally {
    capture.unsubscribe();
  }
}

function facts(session: DirectSession): Fact[] {
  const capture = session.captureFrom(0, () => {});
  capture.unsubscribe();
  return capture.replay.map(({ fact }) => fact);
}

type BranchFact = Extract<Fact, { type: 'branch_event' }>['fact'];

/** The native branch shape (session/external/README.md, "Log invariants"); returns the branch's own facts. */
function expectNativeBranchShape(all: readonly Fact[], branchId: string): BranchFact[] {
  const started = all.filter((fact) => fact.type === 'branch_started' && fact.branchId === branchId);
  expect(started).toHaveLength(1);
  const branch = all.flatMap((fact) => (fact.type === 'branch_event' && fact.branchId === branchId ? [fact.fact] : []));
  const types = branch.map((fact) => fact.type);
  expect(types).not.toContain('turn_started');
  expect(types.filter((type) => (type as string).startsWith('interaction_'))).toEqual([]);
  expect(types.filter((type) => type === 'turn_ended')).toHaveLength(1);
  expect(types.at(-1)).toBe('turn_ended');
  // Each call: item{tool_call}, tool_started, tool_finished, item{tool_result}, once each, in that order.
  const executions = new Set(
    branch.flatMap((fact) => ('executionId' in fact && fact.executionId ? [fact.executionId] : [])),
  );
  for (const executionId of executions) {
    const steps = branch.flatMap((fact, index) =>
      'executionId' in fact && fact.executionId === executionId
        ? [fact.type === 'item' ? `item:${fact.item.type}` : fact.type].map((kind) => ({ kind, index }))
        : [],
    );
    expect(
      steps.map((step) => step.kind),
      executionId,
    ).toEqual(['item:tool_call', 'tool_started', 'tool_finished', 'item:tool_result']);
  }
  // Text deltas share a step with the assistant item; every step closes once, after its content.
  const completed = branch.flatMap((fact) => (fact.type === 'model_response_completed' ? [fact.modelStep] : []));
  expect(new Set(completed).size).toBe(completed.length);
  for (const [index, fact] of branch.entries()) {
    if (fact.type === 'text_delta' || (fact.type === 'item' && fact.item.type === 'assistant_message')) {
      const close = branch.findIndex(
        (other) => other.type === 'model_response_completed' && other.modelStep === fact.modelStep,
      );
      expect(close, `step ${fact.modelStep} closes`).toBeGreaterThan(index);
    }
    if (fact.type === 'item' && fact.item.type === 'user_message') expect(fact.modelStep).toBeUndefined();
  }
  return branch;
}

const turnEnded = (branch: readonly BranchFact[]) => branch.at(-1) as Extract<BranchFact, { type: 'turn_ended' }>;
const items = (branch: readonly BranchFact[]) => branch.flatMap((fact) => (fact.type === 'item' ? [fact.item] : []));
const texts = (branch: readonly BranchFact[]) =>
  items(branch).flatMap((item) =>
    item.type === 'assistant_message' || item.type === 'user_message'
      ? [
          `${item.type === 'user_message' ? 'user' : 'agent'}: ${item.content
            .map((part) => (part.type === 'text' ? part.text : ''))
            .join('')}`,
        ]
      : [],
  );
const results = (branch: readonly BranchFact[]) =>
  items(branch).flatMap((item) =>
    item.type === 'tool_result' ? [`${item.isError ? 'failed' : 'ok'}: ${item.output}`] : [],
  );

/** Close the Session and open it from its log with a fresh store: replay must accept every fact unchanged. */
async function reopen(h: ReturnType<typeof harness>, session: DirectSession): Promise<Fact[]> {
  const before = facts(session);
  await session.close();
  sessions.splice(sessions.indexOf(session), 1);
  const reopened = await h.store().open(session.id);
  sessions.push(reopened);
  const after = facts(reopened);
  expect(after).toEqual(before);
  return after;
}

/** Resolves when the session's first task finishes. */
function taskFinished(session: DirectSession): Promise<void> {
  return new Promise<void>((resolve) => {
    const capture = session.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished') {
        capture.unsubscribe();
        resolve();
      }
    });
  });
}

/** Run one scenario in a fresh Session, then reopen it from its log with a fresh store and check the branch. */
async function scenario(
  prompt: string,
  options: Options = {},
  during?: (world: FakeAgentWorld, session: DirectSession) => Promise<void>,
) {
  const world = await fakeAgentWorld();
  worlds.push(world);
  const h = harness(world, options);
  const session = await h.store().create(h.workspace, h.model.ref);
  sessions.push(session);
  const running = launch(session, { prompt });
  await during?.(world, session);
  await running;
  const after = await reopen(h, session);
  const [runId] = h.runIds;
  const branch = expectNativeBranchShape(after, runId!);
  const external = after.filter((fact) => fact.type === 'branch_external_session');
  const created = world.log().find((entry) => entry.event === 'new');
  expect(external).toEqual([
    expect.objectContaining({
      branchId: runId,
      taskId: runId,
      agentId: 'antigravity',
      externalSessionId: created?.sessionId,
      agentVersion: '0.0.1-fixture',
    }),
  ]);
  return { branch, result: h.results[0]!, world, facts: after };
}

describe.skipIf(process.platform !== 'linux')('external agent branch', () => {
  beforeAll(async () => {
    expect(await probeContainment()).toMatchObject({ available: true });
  }, 30_000);

  it('records text and thought as one native model step', async () => {
    const { branch, result } = await scenario('scenario:text');
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(texts(branch)).toEqual(['agent: Hello from the fixture.']);
    expect(items(branch).some((item) => item.type === 'reasoning')).toBe(true);
    expect(branch.filter((fact) => fact.type === 'usage')).toHaveLength(1);
  }, 30_000);

  it('records an approved call through the approve seam', async () => {
    const asked: string[] = [];
    const { branch, result } = await scenario('scenario:tool', {
      approve: async (request) => {
        asked.push(`${request.kind}:${request.command}`);
        return { decision: 'approve', by: 'person' };
      },
    });
    expect(asked).toEqual(['execute:echo hi']);
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(results(branch)).toEqual(['ok: hi']);
    expect(result.toolUseCounts).toEqual([{ toolName: 'echo hi', count: 1 }]);
  }, 30_000);

  it('warns in the result when the run replaced a protected link, which Term2 put back', async () => {
    let link = '';
    const { result } = await scenario('scenario:tamper .agents', {
      // The workspace's `.agents` is a link to a shared directory before the run starts.
      runner: (inner) => ({
        start: (launch, host) => {
          const shared = path.join(path.dirname(launch.cwd), 'shared-agents');
          mkdirSync(shared);
          link = path.join(launch.cwd, '.agents');
          symlinkSync(shared, link);
          return inner.start(launch, host);
        },
      }),
    });
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(result.report).toMatch(
      new RegExp(
        `Warning: The contained run replaced protected path ${link} \\(a symbolic link to .*shared-agents\\) with a directory; Term2 restored the link and moved the replacement to `,
      ),
    );
    expect(readlinkSync(link)).toMatch(/shared-agents$/);
  }, 30_000);

  it('ends on a person’s deny and closes the parallel call it dropped', async () => {
    const { branch, result } = await scenario('scenario:deny-parallel', {
      approve: async () => ({ decision: 'reject', by: 'person', reason: 'not that file' }),
    });
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(result.report).toContain('The user rejected an action, so the run ended: not that file');
    // Neither call got an update after the deny; both are closed as failed so replay sees no open call.
    expect(results(branch)).toEqual([
      'failed: The external agent ended before it reported this call’s result.',
      'failed: The external agent ended before it reported this call’s result.',
    ]);
  }, 30_000);

  it('continues once after a policy refusal, inside the same branch turn', async () => {
    const { branch, result, world } = await scenario('scenario:refusal', {
      approve: async () => ({ decision: 'reject', by: 'policy', reason: 'deleting files is outside this role' }),
    });
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(texts(branch)).toEqual([
      'agent: Deleting the scratch file first.',
      expect.stringMatching(/^user: Term2 refused your last action: deleting files is outside this role\n/),
      'agent: Continuing without deleting it.',
      'agent: Finished the rest.',
    ]);
    expect(results(branch)).toEqual(['failed: Rejected.', 'ok: notes']);
    expect(
      world
        .log()
        .filter((entry) => entry.event === 'prompt')
        .map((entry) => entry.index),
    ).toEqual([1, 2]);
  }, 30_000);

  it('answers an elicitation form through the ask seam', async () => {
    const { branch, result, world } = await scenario('scenario:elicit', {
      ask: async (question) => {
        expect(question.questions).toEqual([
          expect.objectContaining({
            id: 'q1',
            choices: [
              { id: 'red', title: 'Red' },
              { id: 'blue', title: 'Blue' },
            ],
          }),
        ]);
        return { q1: 'blue' };
      },
    });
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(texts(branch)).toEqual(['agent: I need to ask.', 'agent: You chose blue.']);
    expect(world.log().find((entry) => entry.event === 'elicitation')?.answer).toEqual({
      action: 'accept',
      content: { q1: 'blue' },
    });
  }, 30_000);

  it('steers a background run through send_message: a mid-turn user item, and the newest prompt is the result', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    let closing!: () => void;
    const closeStarted = new Promise<void>((resolve) => (closing = resolve));
    let release!: () => void;
    const closeReleased = new Promise<void>((resolve) => (release = resolve));
    const h = harness(world, {
      runner: (inner) => ({
        start(spec, host) {
          const run = inner.start(spec, host);
          return Object.assign(Object.create(run) as typeof run, {
            async close() {
              closing();
              await closeReleased;
              return run.close();
            },
          });
        },
      }),
    });
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    const finished = taskFinished(session);
    try {
      await launch(session, { prompt: 'scenario:steer', mode: 'background' });
      // Steer once the first prompt's text is recorded, so the steer lands mid-turn.
      await eventually(
        () => facts(session).some((fact) => fact.type === 'branch_event' && fact.fact.type === 'text_delta'),
        'the first text',
      );
      const [runId] = h.runIds;
      await rootCall(session, `steer ${JSON.stringify({ target: runId, message: '  Also check B ' })}`);
      // Hold shutdown after the final prompt and before task_finished: the run can no longer take a steer.
      await closeStarted;
      expect(facts(session).some((fact) => fact.type === 'task_finished')).toBe(false);
      await rootCall(session, `steer ${JSON.stringify({ target: runId, message: 'During shutdown' })}`);
    } finally {
      release();
    }
    await finished;
    const [runId] = h.runIds;
    // A settled run takes no more steering.
    await rootCall(session, `steer ${JSON.stringify({ target: runId, message: 'Too late' })}`);
    expect(h.steers).toEqual([
      { ok: true, runId, status: 'running', delivery: 'steered' },
      { ok: false, code: 'not_active', target: runId },
      { ok: false, code: 'not_active', target: runId },
    ]);
    const all = await reopen(h, session);
    const branch = expectNativeBranchShape(all, runId!);
    expect(texts(branch)).toEqual([
      'agent: Working on the first request.',
      'user: Also check B',
      'agent: Steered: Also check B',
    ]);
    expect(all.find((fact) => fact.type === 'task_finished')).toMatchObject({ result: { kind: 'completed' } });
  }, 30_000);

  it('settles on the steer when it goes out after the first prompt ended but before the driver read that end', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    // Hold the first prompt's end between the runner and the driver, and steer in that window: the end is queued,
    // the driver has not read it (the Phase 1 verifier's race, made deterministic).
    const { runner, firstEnded, release } = holdFirstEnd();
    const h = harness(world, { runner });
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    const finished = taskFinished(session);
    const taskToken = `ya29.${'a'.repeat(30)}`;
    const steerToken = `sk-ant-oat01-${'b'.repeat(30)}`;
    const githubTokens = ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].map((prefix) => `${prefix}${'c'.repeat(36)}`);
    githubTokens.push(`github_pat_${'d'.repeat(22)}_${'e'.repeat(59)}`);
    const taskPrompt = `scenario:text ${taskToken}`;
    const steerText = `Also check B ${steerToken} ${githubTokens.join(' ')}`;
    const scrubbedPrompt = 'scenario:text [REDACTED Google token]';
    const scrubbedSteer = `Also check B [REDACTED Anthropic token]${' [REDACTED GitHub token]'.repeat(
      githubTokens.length,
    )}`;
    try {
      await launch(session, { prompt: taskPrompt, mode: 'background' });
      await firstEnded;
      await rootCall(session, `steer ${JSON.stringify({ target: h.runIds[0], message: steerText })}`);
    } finally {
      release();
    }
    await finished;
    const [runId] = h.runIds;
    expect(h.steers).toEqual([{ ok: true, runId, status: 'running', delivery: 'steered' }]);
    const all = await reopen(h, session);
    expect(
      world
        .log()
        .filter((entry) => entry.event === 'prompt')
        .map((entry) => entry.text),
    ).toEqual([expect.stringContaining(scrubbedPrompt), scrubbedSteer]);
    expect(all.find((fact) => fact.type === 'branch_started')).toMatchObject({
      input: [{ type: 'user_message', content: [{ type: 'text', text: scrubbedPrompt }] }],
    });
    expect(all).toContainEqual(
      expect.objectContaining({
        type: 'item',
        item: expect.objectContaining({
          type: 'tool_call',
          toolName: 'launch',
          input: { prompt: taskPrompt, mode: 'background' },
        }),
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        type: 'item',
        item: expect.objectContaining({
          type: 'tool_call',
          toolName: 'steer',
          input: { target: runId, message: steerText },
        }),
      }),
    );
    const branch = expectNativeBranchShape(all, runId!);
    expect(texts(branch)).toEqual([
      'agent: Hello from the fixture.',
      `user: ${scrubbedSteer}`,
      `agent: Follow-up: ${scrubbedSteer}`,
    ]);
    const task = all.find((fact) => fact.type === 'task_finished');
    expect(task).toMatchObject({ result: { kind: 'completed' } });
    expect(JSON.stringify(task)).toContain(`Follow-up: ${scrubbedSteer}`);
  }, 30_000);

  it('sends no refusal continuation when a steer went out after the refusal', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    // The refused first prompt has ended but the driver has not read it when the steer goes out: the steer resumes
    // the agent, so the refusal's own continuation prompt would be a third, redundant prompt.
    const { runner, firstEnded, release } = holdFirstEnd();
    const h = harness(world, {
      runner,
      approve: async () => ({ decision: 'reject', by: 'policy', reason: 'deleting files is outside this role' }),
    });
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    const finished = taskFinished(session);
    await launch(session, { prompt: 'scenario:refusal', mode: 'background' });
    await firstEnded;
    const [runId] = h.runIds;
    await rootCall(session, `steer ${JSON.stringify({ target: runId, message: 'Leave the scratch file' })}`);
    release();
    await finished;
    expect(h.steers).toEqual([{ ok: true, runId, status: 'running', delivery: 'steered' }]);
    expect(
      world
        .log()
        .filter((entry) => entry.event === 'prompt')
        .map((entry) => entry.text),
    ).toEqual([expect.stringContaining('scenario:refusal'), 'Leave the scratch file']);
    const branch = expectNativeBranchShape(await reopen(h, session), runId!);
    expect(texts(branch).filter((text) => text.startsWith('user: '))).toEqual(['user: Leave the scratch file']);
  }, 30_000);

  it('fails a run whose agent exits mid-turn, closing its open call', async () => {
    const { branch, result } = await scenario('scenario:exit');
    expect(result.outcome).toMatchObject({
      kind: 'failed',
      error: { message: expect.stringContaining('The external agent failed') },
    });
    expect(results(branch)).toEqual(['failed: The external agent ended before it reported this call’s result.']);
    expect(turnEnded(branch)).toMatchObject({ outcome: 'failed' });
  }, 30_000);

  it('stops a run whose agent completes an edit it never asked for', async () => {
    const { result } = await scenario('scenario:unrequested-edit');
    expect(result.outcome).toMatchObject({
      kind: 'failed',
      error: { message: expect.stringContaining('completed a call that was never approved') },
    });
  }, 30_000);

  it('records a repeated call once and drops updates for unknown or settled calls', async () => {
    const { branch, result } = await scenario('scenario:ids');
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(items(branch).filter((item) => item.type === 'tool_call')).toHaveLength(1);
    expect(results(branch)).toEqual(['ok: contents']);
  }, 30_000);

  it('cancels a background run: the pending request is answered cancelled and the task settles after unshare exits', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    let asked!: () => void;
    const approvalAsked = new Promise<void>((resolve) => (asked = resolve));
    const h = harness(world, {
      approve: () => {
        asked();
        return new Promise(() => {});
      },
    });
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    await launch(session, { prompt: 'scenario:hang permission', mode: 'background' });
    await approvalAsked;
    const launcher = await recordedLauncher(world.stateDirectory);
    const [runId] = h.runIds;
    let launcherAliveAtSettle: boolean | undefined;
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => (settled = resolve));
    const capture = session.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished' && update.fact.taskId === runId) {
        launcherAliveAtSettle = alive(launcher!);
        settled();
      }
    });
    session.cancel({ kind: 'task', id: runId! });
    await finished;
    capture.unsubscribe();
    expect(launcherAliveAtSettle).toBe(false);
    const all = await reopen(h, session);
    const branch = expectNativeBranchShape(all, runId!);
    expect(turnEnded(branch)).toMatchObject({ outcome: 'cancelled' });
    expect(all.find((fact) => fact.type === 'task_finished')).toMatchObject({ result: { kind: 'cancelled' } });
    expect(world.log().find((entry) => entry.event === 'permission')).toMatchObject({ outcome: 'cancelled' });
  }, 30_000);

  it('fails a background approval nobody can answer, as a native background branch does', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    const h = harness(world, {
      // Phase 2's projection raises the approval through the task's own interaction, as here.
      approve: async (request, context) => {
        expect(context.background).toBe(true);
        const decision = await context.interact({
          kind: 'approval',
          toolName: request.name,
          input: request.rawInput,
          summary: `Run ${request.command}`,
        });
        return decision.kind === 'allow' ? { decision: 'approve', by: 'person' } : { decision: 'reject', by: 'person' };
      },
    });
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => (settled = resolve));
    const capture = session.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished') settled();
    });
    await launch(session, { prompt: 'scenario:tool', mode: 'background' });
    await finished;
    capture.unsubscribe();
    const all = await reopen(h, session);
    const branch = expectNativeBranchShape(all, h.runIds[0]!);
    // With no unattended reviewer the task cannot wait for a person: the run stops (the pending request is
    // answered cancelled) and fails with the native branch's error.
    expect(results(branch)).toEqual(['failed: Rejected.']);
    expect(turnEnded(branch)).toMatchObject({
      outcome: 'failed',
      error: { message: "echo hi needed approval; a background run can't ask" },
    });
    expect(world.log().find((entry) => entry.event === 'permission')).toMatchObject({ outcome: 'cancelled' });
  }, 30_000);

  it('restores the external session map on reopen and resumes the agent’s session on continuation', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    const first = harness(world);
    const session = await first.store().create(first.workspace, first.model.ref);
    sessions.push(session);
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => (settled = resolve));
    const capture = session.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished') settled();
    });
    await launch(session, { prompt: 'scenario:text', mode: 'background' });
    await finished;
    capture.unsubscribe();
    const [runId] = first.runIds;
    const externalSessionId = world.log().find((entry) => entry.event === 'new')?.sessionId as string;
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);

    // A restarted Term2: a new store, a new runner and empty continuation bookkeeping.
    const second = harness(world);
    const reopened = await second.store().open(session.id);
    sessions.push(reopened);
    let again!: () => void;
    const continued = new Promise<void>((resolve) => (again = resolve));
    const watch = reopened.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished' && update.fact.taskId === runId) again();
    });
    await launch(reopened, { prompt: 'scenario:text', mode: 'background', continueRunId: runId! });
    // Admitted, not refused: a native run unknown to this process would be "not found" here.
    expect(second.results.map((result) => result.outcome)).toEqual([{ kind: 'background', runId }]);
    await continued;
    watch.unsubscribe();
    expect(second.runIds).toEqual([runId]);
    expect(
      world
        .log()
        .filter((entry) => entry.event === 'resume')
        .map((entry) => entry.sessionId),
    ).toEqual([externalSessionId]);
    const all = facts(reopened);
    // The continuation is a second branch of the same task, with the run's epoch in its ID.
    const branch = expectNativeBranchShape(all, `${runId}#2`);
    // The agent's session remembers the first run's task (the fixture keeps it across its process, as agy does).
    expect(texts(branch)).toEqual([
      `agent: Resumed ${externalSessionId} remembering "scenario:text". Hello from the fixture.`,
    ]);
    expect(
      all
        .filter((fact) => fact.type === 'branch_external_session')
        .map((fact) => fact.type === 'branch_external_session' && fact.externalSessionId),
    ).toEqual([externalSessionId, externalSessionId]);
  }, 60_000);
  it('fails a continuation the agent can no longer resume with an actionable error', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    const h = harness(world);
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    const first = taskFinished(session);
    await launch(session, { prompt: 'scenario:text', mode: 'background' });
    await first;
    const [runId] = h.runIds;
    const externalSessionId = world.log().find((entry) => entry.event === 'new')?.sessionId as string;
    // The agent forgot the session (agy drops old ones): its resume answers JSON-RPC's internal error.
    await rm(`${world.logFile}.memory.json`, { force: true });
    const again = taskFinished(session);
    await launch(session, { prompt: 'scenario:text', mode: 'background', continueRunId: runId! });
    await again;
    const branch = expectNativeBranchShape(facts(session), `${runId}#2`);
    expect(turnEnded(branch)).toMatchObject({
      outcome: 'failed',
      error: {
        message: expect.stringContaining(
          `The agent no longer has session ${externalSessionId} (Internal error); start a new run without continue_run_id.`,
        ),
      },
    });
  }, 30_000);

  it('copies the external session record into a fork without the right to resume it', async () => {
    const world = await fakeAgentWorld();
    worlds.push(world);
    const h = harness(world);
    const session = await h.store().create(h.workspace, h.model.ref);
    sessions.push(session);
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => (settled = resolve));
    const capture = session.capture((update) => {
      if (update.type === 'fact' && update.fact.type === 'task_finished') settled();
    });
    await launch(session, { prompt: 'scenario:text', mode: 'background' });
    await finished;
    capture.unsubscribe();
    const [runId] = h.runIds;
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const { id } = await forkDirectConversation({
      directory: h.directory,
      sourceId: session.id,
      resolveWorkspace: () => h.workspace,
    });
    const forked = await harness(world).store().open(id);
    sessions.push(forked);
    expect(facts(forked).filter((fact) => fact.type === 'branch_external_session')).toEqual([
      expect.objectContaining({ taskId: runId, copied: true }),
    ]);
    await launch(forked, { prompt: 'scenario:text', mode: 'background', continueRunId: runId! });
    const refused = facts(forked).flatMap((fact) =>
      fact.type === 'item' && fact.item.type === 'tool_result' && fact.item.isError ? [fact.item.output] : [],
    );
    expect(refused).toEqual([expect.stringContaining(`Async subagent run not found: ${runId}`)]);
    expect(world.log().some((entry) => entry.event === 'resume')).toBe(false);
  }, 30_000);
});
