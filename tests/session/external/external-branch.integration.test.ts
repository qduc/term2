/**
 * An external agent's run recorded as a Session branch (docs/plans/subagents/acp-external-agents.md §4.6, §6 Phase 1
 * acceptance 2, 5 and 7). The scripted ACP agent runs under the real containment launcher; a root fixture model
 * launches it through `runNested` with an `external` nested authority, as the Phase 2 executor will. Each scenario's
 * session is then reopened from its log by a fresh store, and its branch facts are checked for the native shape.
 */
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DirectSubagentSessions } from '../../../src/delegation/direct/subagent-sessions.js';
import { probeContainment } from '../../../src/delegation/external/containment.js';
import type { ItemId, Model, ToolCallId } from '../../../src/model/index.js';
import type { Fact } from '../../../src/session/facts.js';
import type { DirectSession } from '../../../src/session/facade-types.js';
import type {
  ExternalApprover,
  ExternalAsker,
  ExternalNestedAuthority,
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
  readonly steerable?: ExternalNestedAuthority['steerable'];
};

const person: ExternalApprover = async () => ({ decision: 'approve', by: 'person' });
const childModel = { provider: 'fixture', model: 'external-child' };
const worlds: FakeAgentWorld[] = [];
const sessions: DirectSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => undefined);
  for (const world of worlds.splice(0)) await world.dispose();
});

/** A Session whose root model calls `launch` once per `launch <json>` user message, then answers "done". */
function harness(world: FakeAgentWorld, options: Options = {}) {
  const directory = path.join(world.root, 'sessions');
  const workspace = { root: world.workspace, target: 'local' as const, access: 'read_write' as const };
  const runner = world.runner();
  const results: NestedRunResult[] = [];
  const runIds: string[] = [];
  // The continuation bookkeeping a restarted Term2 has: nothing in memory, so it reads the Session log.
  const continuations = new DirectSubagentSessions(
    (code, message) => Object.assign(new Error(message), { code }),
    () => 10,
  );
  let resume: string | undefined;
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
        if (text.startsWith('launch ')) {
          yield {
            type: 'item',
            item: {
              type: 'tool_call',
              id: `launch-item-${(calls += 1)}` as ItemId,
              callId: `launch-call-${calls}` as ToolCallId,
              toolName: 'launch',
              input: JSON.parse(text.slice('launch '.length)),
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
        request: { instructions: 'Root fixture', tools: [launch.spec] },
        deps: {
          models: { resolve: () => model, list: () => [model.ref, childModel] },
          tools: { get: (name) => (name === 'launch' ? launch : undefined), available: () => [launch] },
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
                ...(options.steerable ? { steerable: options.steerable } : {}),
              },
            };
          },
        },
      }),
    });
  return { store, workspace, results, runIds, model, directory };
}

/** Submit `launch <input>` and wait for the root turn to settle. */
async function launch(session: DirectSession, input: LaunchInput): Promise<void> {
  const terminals = new Set<string>();
  let wake: (() => void) | undefined;
  const capture = session.capture((update) => {
    if (update.type === 'state' && update.state.terminal) terminals.add(update.state.terminal.turnId);
    wake?.();
  });
  try {
    const admitted = await session.submit({
      clientRequestId: `launch-${Math.random()}`,
      content: [{ type: 'text', text: `launch ${JSON.stringify(input)}` }],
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

  it('records a steer as a mid-turn user item and reports only the newest prompt', async () => {
    let steer: ((text: string) => Promise<void>) | undefined;
    const { branch, result } = await scenario(
      'scenario:steer',
      { steerable: (handle) => (steer = handle) },
      async (_world, session) => {
        // Steer once the first prompt's text is recorded, so the steer lands mid-turn.
        await eventually(
          () => facts(session).some((fact) => fact.type === 'branch_event' && fact.fact.type === 'text_delta'),
          'the first text',
        );
        await steer!('Also check B');
      },
    );
    expect(result.outcome).toEqual({ kind: 'completed' });
    expect(texts(branch)).toEqual([
      'agent: Working on the first request.',
      'user: Also check B',
      'agent: Steered: Also check B',
    ]);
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
    expect(texts(branch)).toEqual([`agent: Resumed ${externalSessionId}. Hello from the fixture.`]);
    expect(
      all
        .filter((fact) => fact.type === 'branch_external_session')
        .map((fact) => fact.type === 'branch_external_session' && fact.externalSessionId),
    ).toEqual([externalSessionId, externalSessionId]);
  }, 60_000);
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
