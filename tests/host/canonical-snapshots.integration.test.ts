import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseAgentEventEnvelopeV2 } from '@qduc/agent-wire';
import { afterEach, expect, it } from 'vitest';
import { runDirectHeadless } from '../../src/clients/headless/direct.js';
import { createSessionIndex } from '../../src/host/daemon/session-index.js';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import type { DirectConnection, DirectReplayConnection } from '../../src/host/in-process-direct-types.js';
import type { WireEventBatch } from '../../src/host/in-process-direct-queue.js';
import { ServerInteractions } from '../../src/host/server-interactions.js';
import { agentWireV2Events, encodeAgentWireV2 } from '../../src/host/server-wire-v2.js';
import type { ItemId, Model, ToolCallId } from '../../src/model/index.js';
import { ModelFailure } from '../../src/model/failure.js';
import { codexQuotaStatus } from '../../src/model/provider-quota.js';
import { reduceWireEvent } from '../../src/protocol/reducer.js';
import type { WireSnapshot } from '../../src/protocol/wire.js';
import type { DirectTaskId } from '../../src/session/background/background-types.js';
import { openLog, readFactLines } from '../../src/session/log.js';
import type { ApprovalReviewPort } from '../../src/session/approval/approval-arbiter.js';
import { createDirectSessionStore } from '../../src/session/store.js';
import type { Tool } from '../../src/tools/index.js';

const principal = { userId: 'fixture', via: 'local' as const };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

async function fixture(stream: Model['stream'], tool?: Tool, approvalReview?: ApprovalReviewPort) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'term2-canonical-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, target: 'local' as const, access: 'read_write' as const };
  const model: Model = { ref: { provider: 'fixture', model: 'canonical' }, contextWindow: 100_000, stream };
  const profile = { id: 'fixture', version: '1', digest: 'fixture' };
  const request = { instructions: 'Fixture', tools: tool ? [tool.spec] : [] };
  const deps = {
    models: { resolve: () => model, list: () => [model.ref] },
    tools: { get: () => tool, available: () => (tool ? [tool] : []) },
    toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
    ...(approvalReview ? { approvalReview } : {}),
  };
  function start() {
    const sessions = createDirectSessionStore({
      directory: path.join(root, 'sessions'),
      resolveWorkspace: () => workspace,
      createRuntime: ({ configuration }) => ({
        appVersion: 'fixture',
        profile,
        request: { ...request, temperature: configuration?.configuration.temperature },
        deps: {
          ...deps,
          configure: async ({ temperature }) => ({
            configuration: { model: model.ref, temperature },
            intent: { modelSelection: model.ref, reasoningEffort: 'default', temperature },
            profile,
            request: { ...request, temperature },
            deps,
            capabilities: {},
            install() {},
            dispose() {},
          }),
        },
      }),
    });
    const index = createSessionIndex({
      listStored: () => sessions.list(),
      resolveVisibility: () => ({ visible: true, workspaceId: 'fixture' }),
    });
    const host = createDirectInProcessHost({
      sessions,
      defaultModel: model.ref,
      authorize: () => {},
      resolveWorkspace: () => workspace,
      onSessionLifecycle: (event) => index.observeLifecycle(event),
    });
    cleanup.push(
      () => index.dispose(),
      () => host.dispose().catch(() => undefined),
    );
    return { host, index, sessions };
  }
  const owner = start();
  const live = await owner.host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
  const id = live.sessionId;
  return {
    ...owner,
    live,
    id,
    logPath: owner.sessions.metadata(id).logPath,
    async restart(options?: { faulted: true }) {
      if (options?.faulted) await owner.host.dispose().catch(() => undefined);
      else await owner.host.dispose();
      return start();
    },
  };
}

function client(connection: DirectConnection | DirectReplayConnection, initial: WireSnapshot) {
  const stream = connection.batches!()[Symbol.asyncIterator]();
  let snapshot = initial;
  const batches: WireEventBatch[] = [];
  return {
    get snapshot() {
      return snapshot;
    },
    batches,
    async until(predicate: (batch: WireEventBatch, state: WireSnapshot) => boolean) {
      for (;;) {
        const { done, value: batch } = await stream.next();
        if (done) throw new Error('Connection ended before the expected observation');
        batches.push(batch);
        for (const event of batch.events) snapshot = reduceWireEvent(snapshot, event);
        if (batch.seq !== null) snapshot = { ...snapshot, seq: batch.seq };
        if (predicate(batch, snapshot)) return snapshot;
      }
    },
  };
}

async function reattach(owner: Awaited<ReturnType<typeof fixture>>, initial: WireSnapshot) {
  const connection = await owner.host.connect(principal, owner.id, initial.seq!);
  const replay = client(connection, initial);
  try {
    const snapshot = await replay.until(keep);
    return { snapshot, batches: replay.batches };
  } finally {
    connection.close();
  }
}

async function submit(connection: DirectConnection, id: string) {
  const result = await connection.send({ type: 'submit', requestId: id, text: id });
  if (!result.ok || result.kind !== 'admitted' || result.admission.kind !== 'started')
    throw new Error(`Fixture turn admission: ${JSON.stringify(result)}`);
  return result.admission.turnId;
}

const keep = (batch: WireEventBatch) => batch.kind === 'snapshot';
const has = (batch: WireEventBatch, type: string) => batch.events.some((event) => event.type === type);

it('root usage is fresh and includes cache writes at the live, replay-tail and reopened cuts', async () => {
  const usage = { inputTokens: 17, outputTokens: 6, cachedInputTokens: 2, cacheWriteTokens: 3, cacheWrite1hTokens: 4 };
  const quota = { usedPercent: 19, resetAt: 2_000_000_000 };
  const owner = await fixture(async function* () {
    yield codexQuotaStatus(quota, null);
    yield { type: 'usage', usage };
    yield { type: 'done', stopReason: 'end_turn' };
  });
  const initial = owner.live.snapshot;
  const observer = client(owner.live, initial);
  await submit(owner.live, 'measure');
  const liveDelta = await observer.until((batch) => has(batch, 'usage'));
  const live = await observer.until(keep);
  const replay = (await reattach(owner, initial)).snapshot;
  const cold = (await (await owner.restart()).host.connect(principal, owner.id)).snapshot;
  const read = ({ usage, lastUsage }: WireSnapshot) => ({ usage, lastUsage });
  expect({ liveDelta: read(liveDelta), live: read(live), replay: read(replay), cold: read(cold) }).toEqual({
    liveDelta: { usage, lastUsage: usage },
    live: { usage, lastUsage: usage },
    replay: { usage, lastUsage: usage },
    cold: { usage, lastUsage: usage },
  });
  expect(live.codexQuota).toEqual(quota);
  expect(replay.codexQuota).toEqual(quota);
  expect(cold.codexQuota).toBeUndefined();
});

it.each(['explicit', 'legacy'] as const)(
  'retry supersession survives live, cursor reattach and cold reopen (%s)',
  async (source) => {
    let requests = 0;
    const owner = await fixture(async function* () {
      if (++requests === 1) {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 1 } };
        throw new ModelFailure({ kind: 'provider', message: 'Fixture failure', retryable: false });
      } else yield { type: 'done', stopReason: 'end_turn' };
    });
    const initial = owner.live.snapshot;
    const observer = client(owner.live, initial);
    const id = await submit(owner.live, 'retry this');
    await observer.until((batch, state) => keep(batch) && state.terminal?.turnId === id);
    expect(observer.snapshot.terminal).toMatchObject({ turnId: id, outcome: 'failed' });
    expect(await owner.live.send({ type: 'retry', commandId: 'retry-once', target: 'turn' })).toMatchObject({
      ok: true,
    });
    const live = await observer.until((batch, state) => keep(batch) && state.terminal?.outcome === 'completed');
    const replay = (await reattach(owner, initial)).snapshot;
    if (source === 'legacy') {
      await owner.host.dispose();
      const modern = await readFile(owner.logPath, 'utf8');
      const legacy = modern.replace(/,"supersededTurnId":"[^"]+"/u, '');
      expect(legacy).not.toBe(modern);
      await writeFile(owner.logPath, legacy);
    }
    const cold = (await (await owner.restart()).host.connect(principal, owner.id)).snapshot;
    const read = (snapshot: WireSnapshot) =>
      snapshot.turnResults?.map(({ turnId, outcome, retried }) => ({ turnId, outcome, retried: !!retried }));
    expect({ live: read(live), replay: read(replay), cold: read(cold) }).toEqual(
      Object.fromEntries(
        ['live', 'replay', 'cold'].map((route) => [
          route,
          [
            { turnId: id, outcome: 'failed', retried: true },
            { turnId: live.terminal?.turnId, outcome: 'completed', retried: false },
          ],
        ]),
      ),
    );
    for (const snapshot of [live, replay, cold]) expect(snapshot.lastUsage).toBeUndefined();
  },
);

async function sidebarAfterRecovery(command: 'rewind' | 'configure') {
  const next = gate();
  const owner = await fixture(async function* () {
    await next.wait;
    yield { type: 'done', stopReason: 'end_turn' };
  });
  cleanup.push(async () => next.release());
  const initial = owner.live.snapshot;
  const observer = client(owner.live, initial);
  await submit(owner.live, 'Sidebar title');
  await observer.until((batch) => has(batch, 'turn_started'));
  const running = await owner.index.get(principal, owner.id);
  next.release();
  const settled = await observer.until((batch, snapshot) => keep(batch) && snapshot.terminal?.outcome === 'completed');
  const live = await owner.index.get(principal, owner.id);
  const replay = (await reattach(owner, initial)).snapshot;
  const coldOwner = await owner.restart();
  const dormant = await coldOwner.index.get(principal, owner.id);
  const coldAttach = (await coldOwner.host.connect(principal, owner.id)).snapshot;
  const cold = await coldOwner.index.get(principal, owner.id);
  const fields = {
    status: 'idle',
    title: 'Sidebar title',
    pendingInteractionCount: 0,
    activeBackgroundTaskCount: 0,
    latestSequence: settled.seq,
  };
  expect(running).toMatchObject({ status: 'running', title: 'Sidebar title' });
  for (const row of [live, dormant, cold]) expect(row).toMatchObject(fields);
  expect([settled, replay, coldAttach].map(({ status, seq }) => [status, seq])).toEqual([
    ['idle', settled.seq],
    ['idle', settled.seq],
    ['idle', settled.seq],
  ]);

  await coldOwner.host.dispose();
  // Crash-equivalent accepted prefix: the root is settled but it left detached
  // work behind, with no accepted task outcome. Don't activate a runtime to list it.
  const root = readFactLines(owner.logPath).find(({ fact }) => fact.type === 'turn_started')?.fact;
  if (root?.type !== 'turn_started') throw new Error('Missing fixture root');
  const log = openLog(owner.logPath);
  try {
    log.append([
      {
        type: 'task_started',
        mode: 'background',
        task: {
          taskId: 'detached-fixture' as DirectTaskId,
          sessionId: owner.id,
          parentTurnId: root.turnId,
          kind: 'shell',
          label: 'Detached work',
          startedAt: 1,
        },
      },
    ]);
  } finally {
    log.close();
  }
  const taskOwner = await owner.restart();
  const dormantTask = await taskOwner.index.get(principal, owner.id);
  const connection = await taskOwner.host.connect(principal, owner.id);
  const interruptedTask = connection.snapshot;
  const attachedTask = await taskOwner.index.get(principal, owner.id);
  expect(dormantTask).toMatchObject({
    status: 'interrupted',
    pendingInteractionCount: 0,
    activeBackgroundTaskCount: 0,
    latestSequence: interruptedTask.seq,
  });
  expect(attachedTask).toEqual(dormantTask);
  expect(interruptedTask.tasks).toMatchObject([
    { status: 'interrupted', outcomeUnobserved: true, result: { kind: 'interrupted', reason: 'outcome_unobserved' } },
  ]);

  const afterRecovery = client(connection, interruptedTask);
  const commandId = 'recover-without-a-turn';
  if (command === 'rewind') {
    const targets = await connection.send({ type: 'list_rewind_targets' });
    if (!targets.ok || targets.kind !== 'rewind_targets' || !targets.targets[0])
      throw new Error('Missing rewind target');
    expect(await connection.send({ type: 'rewind', commandId, targetId: targets.targets[0].id })).toMatchObject({
      ok: true,
      receipt: { outcome: { kind: 'rewound' } },
    });
  } else {
    expect(await connection.send({ type: 'configure', commandId, configuration: { temperature: 0.5 } })).toMatchObject({
      ok: true,
      receipt: { outcome: { kind: 'configured' } },
    });
  }
  const finished = await afterRecovery.until((batch) =>
    batch.events.some((event) => event.type === 'task_changed' && event.payload.change === 'task_finished'),
  );
  expect(finished.tasks[0]?.outcomeUnobserved).toBeUndefined();
  const recovered = await afterRecovery.until(keep);
  const recoveredIndex = await taskOwner.index.get(principal, owner.id);
  const replayed = (await reattach({ ...owner, host: taskOwner.host }, settled)).snapshot;
  await taskOwner.host.dispose();
  const reopened = (await (await owner.restart()).host.connect(principal, owner.id)).snapshot;
  const read = (snapshot: WireSnapshot) => ({
    status: snapshot.status,
    seq: snapshot.seq,
    reopened: snapshot.reopenedInterruption,
    tasks: snapshot.tasks.map(({ status, result, outcomeUnobserved }) => ({ status, result, outcomeUnobserved })),
  });
  const expected = {
    status: 'idle',
    seq: reopened.seq,
    reopened: undefined,
    tasks: [
      {
        status: 'interrupted',
        result: { kind: 'interrupted', reason: 'outcome_unobserved' },
        outcomeUnobserved: undefined,
      },
    ],
  };
  expect({
    live: read(recovered),
    replay: read(replayed),
    cold: read(reopened),
    sidebar: recoveredIndex?.status,
  }).toEqual({
    live: expected,
    replay: expected,
    cold: expected,
    sidebar: 'idle',
  });
}

it.each(['rewind', 'configure'] as const)(
  'sidebar activity and dormant task recovery agree after %s',
  sidebarAfterRecovery,
);

it('approval advice comes from the accepted open; review progress and wait availability are overlays', async () => {
  const review = gate();
  const advice = {
    kind: 'reviewed',
    approved: false,
    advisoryOnly: true,
    advisory: { approved: true, reasoning: 'Fixture advice only', model: 'fixture' },
  } as const;
  const tool: Tool = {
    spec: { name: 'fixture_tool', description: 'No external effect', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'ask', summary: 'Approve fixture' }),
    async execute() {
      throw new Error('Advice alone must not execute the tool');
    },
  };
  const owner = await fixture(
    async function* () {
      yield {
        type: 'item',
        item: {
          type: 'tool_call',
          id: 'call-item' as ItemId,
          callId: 'call' as ToolCallId,
          toolName: tool.spec.name,
          input: {},
        },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    },
    tool,
    {
      willReview: () => true,
      mayApprove: () => false,
      route: () => ({ kind: 'advise' }),
      unattended: () => false,
      async review() {
        await review.wait;
        return advice;
      },
    },
  );
  cleanup.push(async () => review.release());
  const initial = owner.live.snapshot;
  const observer = client(owner.live, initial);
  await submit(owner.live, 'Advice');
  const reviewing = await observer.until((batch) => has(batch, 'approval_review'));
  expect(reviewing.reviewingApprovals).toHaveLength(1);
  expect(reviewing.pendingInteractions).toEqual([]);
  const whileReviewing = (await reattach(owner, initial)).snapshot;
  expect(whileReviewing.pendingInteractions).toEqual([]);
  expect(whileReviewing.reviewingApprovals).toBeUndefined();
  review.release();
  const live = await observer.until((batch) => has(batch, 'interaction_opened'));
  const replay = (await reattach(owner, initial)).snapshot;
  // Cold reopen cannot revive a human wait. Check the accepted interaction in
  // the cold process's replay tail, not an invented approval in its snapshot.
  const stoppedAtOpen = await readFile(owner.logPath, 'utf8');
  await owner.host.dispose();
  // Restore the actual crash cut, without the graceful shutdown's cancellation.
  await writeFile(owner.logPath, stoppedAtOpen);
  const coldOwner = await owner.restart();
  const coldReplay = await reattach({ ...owner, host: coldOwner.host }, initial);
  const coldOpen = coldReplay.batches
    .flatMap(({ events }) => events)
    .find((event) => event.type === 'interaction_opened');
  const read = (snapshot: WireSnapshot) => snapshot.pendingInteractions[0]?.review;
  expect({ live: read(live), replay: read(replay), cold: coldOpen?.payload.interaction.review }).toEqual({
    live: expect.objectContaining(advice),
    replay: expect.objectContaining(advice),
    cold: expect.objectContaining(advice),
  });
  expect(coldReplay.snapshot.pendingInteractions).toEqual([]);
  expect(coldReplay.snapshot.reviewingApprovals).toBeUndefined();
  expect(coldReplay.snapshot.reopenedInterruption).toEqual({ turnId: live.activeTurnId });
  expect(coldReplay.snapshot.seq).toBe(live.seq);
  expect(await readFile(owner.logPath, 'utf8')).toBe(stoppedAtOpen);
});

it('writer fault is a session interruption, never a turn result, while an accepted failed turn survives reopen', async () => {
  const next = gate();
  let requests = 0;
  const owner = await fixture(async function* () {
    if (++requests === 1) {
      throw new ModelFailure({ kind: 'provider', message: 'Accepted failure', retryable: false });
    }
    await next.wait;
    yield { type: 'done', stopReason: 'end_turn' };
  });
  cleanup.push(async () => next.release());
  const initial = owner.live.snapshot;
  const observer = client(owner.live, initial);
  const accepted = await submit(owner.live, 'Accepted turn');
  await observer.until((batch, state) => keep(batch) && state.terminal?.turnId === accepted);
  // Queue recovery is explicit after the accepted failure; only then start the next turn.
  expect(await owner.live.send({ type: 'queue_resume' })).toMatchObject({ ok: true });
  const headless = await owner.host.connect(principal, owner.id);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = runDirectHeadless(headless, {
    prompt: 'Writer fault turn',
    output: 'json',
    io: { stdout: { write: (line) => stdout.push(line) }, stderr: { write: (line) => stderr.push(line) } },
  });
  const started = await observer.until((batch) => has(batch, 'turn_started'));
  const interrupted = started.activeTurnId;
  expect(interrupted).not.toBeNull();
  // Simulate another writer's partial append. The live writer rejects the size
  // change; the cold reader can still read the complete accepted prefix.
  await appendFile(owner.logPath, '{partial');
  next.release();
  const live = await observer.until((batch, state) => keep(batch) && state.status === 'interrupted');
  const replay = await reattach(owner, initial);
  const coldOwner = await owner.restart({ faulted: true });
  const cold = (await coldOwner.host.connect(principal, owner.id)).snapshot;
  const outcomes = (snapshot: WireSnapshot) => snapshot.turnResults?.map(({ turnId, outcome }) => [turnId, outcome]);
  expect({ live: outcomes(live), replay: outcomes(replay.snapshot), cold: outcomes(cold) }).toEqual({
    live: [[accepted, 'failed']],
    replay: [[accepted, 'failed']],
    cold: [[accepted, 'failed']],
  });
  expect(
    readFactLines(owner.logPath)
      .filter(({ fact }) => fact.type === 'turn_ended')
      .map(({ fact }) => fact),
  ).toEqual([expect.objectContaining({ turnId: accepted, outcome: 'failed' })]);
  const ends = [...observer.batches, ...replay.batches]
    .flatMap(({ events }) => events)
    .filter((event) => event.type === 'turn_ended' && event.turnId === interrupted);
  expect(ends, 'writer fault must not reuse the accepted terminal vocabulary').toEqual([]);
  expect(live.lastError?.message).toMatch(/changed by another program/);
  expect(live.sessionFault).toEqual({ turnId: interrupted, error: live.lastError });
  expect(replay.snapshot.sessionFault).toEqual(live.sessionFault);
  expect(cold).toMatchObject({
    status: 'interrupted',
    activeTurnId: null,
    terminal: null,
    lastError: null,
    reopenedInterruption: { turnId: interrupted },
    seq: live.seq,
  });
  expect(cold.sessionFault).toBeUndefined();
  for (const batches of [observer.batches, replay.batches]) {
    const errors = batches.flatMap(({ events }) => events).filter(({ type }) => type === 'error');
    expect(errors).toEqual([
      expect.objectContaining({ turnId: interrupted, seq: null, payload: { scope: 'session', error: live.lastError } }),
    ]);
    const interactions = new ServerInteractions();
    const compat = errors.flatMap((error) =>
      Array.from(agentWireV2Events(error), (event) =>
        parseAgentEventEnvelopeV2(encodeAgentWireV2(event, interactions), owner.id),
      ),
    );
    const envelope = { schemaVersion: 2, kind: 'live', sessionId: owner.id };
    expect(compat).toEqual([
      { ...envelope, changes: [{ type: 'error', payload: { error: live.lastError } }] },
      {
        ...envelope,
        changes: [
          {
            type: 'turn_failed',
            payload: {
              turnId: interrupted,
              outcome: 'failed',
              reason: 'provider_error',
              errorMessage: live.lastError?.message,
            },
          },
        ],
      },
    ]);
  }
  expect(await result).toMatchObject({ exitCode: 1, outcome: 'error', turnId: interrupted, finalText: '' });
  expect(stdout.join('')).toContain('changed by another program');
  expect(
    stdout.flatMap((line) =>
      line
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((part) => JSON.parse(part).type),
    ),
  ).not.toContain('final');
});

it('reopened unfinished turn shows interrupted queue outcome read-only and agrees after materialized recovery', async () => {
  const next = gate();
  let requests = 0;
  const owner = await fixture(async function* () {
    requests++;
    await next.wait;
    yield { type: 'done', stopReason: 'end_turn' };
  });
  cleanup.push(async () => next.release());
  const initial = owner.live.snapshot;
  const observer = client(owner.live, initial);
  const firstTurnId = await submit(owner.live, 'Unfinished turn');
  await observer.until((batch) => has(batch, 'turn_started'));
  expect(
    await owner.live.send({ type: 'submit', requestId: 'follow-up', text: 'Pending follow-up', delivery: 'follow_up' }),
  ).toMatchObject({ ok: true, kind: 'admitted', admission: { kind: 'queued' } });
  const beforeCrash = await observer.until((_, state) =>
    state.queue.some((entry) => entry.clientRequestId === 'follow-up'),
  );
  const crashCut = await readFile(owner.logPath, 'utf8');
  next.release();
  await owner.host.dispose();
  await writeFile(owner.logPath, crashCut);

  const coldOwner = await owner.restart();
  const connection = await coldOwner.host.connect(principal, owner.id);
  const cold = connection.snapshot;
  const coldReplay = (await reattach({ ...owner, host: coldOwner.host }, initial)).snapshot;
  const readQueue = (snapshot: WireSnapshot) => ({
    activeTurnId: snapshot.activeTurnId,
    queueState: snapshot.queueState,
    queuePauseReason: snapshot.queuePauseReason,
    queue: snapshot.queue.map(({ clientRequestId, delivery }) => ({ clientRequestId, delivery })),
    submissions: snapshot.submissions?.map(({ clientRequestId, stage, outcome, turnId }) => ({
      clientRequestId,
      stage,
      outcome,
      turnId,
    })),
  });
  const expectedQueue = {
    activeTurnId: null,
    queueState: 'paused',
    queuePauseReason: 'recovered_interrupted',
    queue: [{ clientRequestId: 'follow-up', delivery: 'queued' }],
    submissions: [
      { clientRequestId: 'Unfinished turn', stage: 'finished', outcome: 'interrupted', turnId: firstTurnId },
      { clientRequestId: 'follow-up', stage: 'queued', outcome: undefined, turnId: expect.any(String) },
    ],
  };
  for (const snapshot of [cold, coldReplay]) {
    expect(snapshot.status).toBe('interrupted');
    expect(snapshot.reopenedInterruption).toEqual({ turnId: firstTurnId });
    expect(snapshot.seq).toBe(beforeCrash.seq);
    expect(readQueue(snapshot)).toEqual(expectedQueue);
  }
  expect(await readFile(owner.logPath, 'utf8')).toBe(crashCut);

  const afterRecovery = client(connection, cold);
  expect(
    await connection.send({
      type: 'configure',
      commandId: 'materialize-recovery',
      configuration: { temperature: 0.4 },
    }),
  ).toMatchObject({ ok: true, receipt: { outcome: { kind: 'configured' } } });
  const recovered = await afterRecovery.until(keep);
  expect(requests).toBe(1);
  expect(readQueue(recovered)).toEqual(expectedQueue);
  expect(recovered.seq).toBeGreaterThan(beforeCrash.seq!);
  expect(readFactLines(owner.logPath).map(({ fact }) => fact.type)).toEqual(
    expect.arrayContaining(['turn_ended', 'queue_settled']),
  );
  expect(readFactLines(owner.logPath).find(({ fact }) => fact.type === 'queue_settled')?.fact).toEqual({
    type: 'queue_settled',
    turnId: firstTurnId,
    outcome: 'interrupted',
  });

  await coldOwner.host.dispose();
  const reopened = (await (await owner.restart()).host.connect(principal, owner.id)).snapshot;
  expect(readQueue(reopened)).toEqual(expectedQueue);
});

it.each(['completed', 'failed'] as const)(
  'reopened log with written %s terminal before queue_settled preserves that outcome before and after recovery',
  async (outcome) => {
    let requests = 0;
    const owner = await fixture(async function* () {
      requests++;
      if (outcome === 'failed') {
        throw new ModelFailure({ kind: 'provider', message: 'Written failure', retryable: false });
      }
      yield {
        type: 'item',
        item: { type: 'assistant_message', id: 'done-msg' as ItemId, content: [{ type: 'text', text: 'Done reply' }] },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    });
    const observer = client(owner.live, owner.live.snapshot);
    const turnId = await submit(owner.live, `Written ${outcome}`);
    await observer.until((batch, state) => keep(batch) && state.terminal?.turnId === turnId);
    await owner.host.dispose();

    const lines = (await readFile(owner.logPath, 'utf8')).trimEnd().split('\n');
    expect(JSON.parse(lines.at(-1)!).fact.type).toBe('queue_settled');
    const crashCut = `${lines.slice(0, -1).join('\n')}\n`;
    await writeFile(owner.logPath, crashCut);
    const cutSeq = readFactLines(owner.logPath).at(-1)!.seq;

    const coldOwner = await owner.restart();
    const connection = await coldOwner.host.connect(principal, owner.id);
    const cold = connection.snapshot;
    const expectedSubmission = {
      clientRequestId: `Written ${outcome}`,
      turnId,
      stage: 'finished',
      outcome,
      finalText: outcome === 'completed' ? 'Done reply' : null,
    };
    expect(cold.activeTurnId).toBeNull();
    expect(cold.seq).toBe(cutSeq);
    expect(cold.queueState).toBe('idle');
    expect(cold.queuePauseReason).toBeNull();
    expect(cold.submissions).toEqual([expect.objectContaining(expectedSubmission)]);
    expect(await readFile(owner.logPath, 'utf8')).toBe(crashCut);

    const afterRecovery = client(connection, cold);
    expect(
      await connection.send({
        type: 'configure',
        commandId: 'materialize-terminal',
        configuration: { temperature: 0.3 },
      }),
    ).toMatchObject({ ok: true, receipt: { outcome: { kind: 'configured' } } });
    const recovered = await afterRecovery.until(keep);
    expect(requests).toBe(1);
    expect(recovered.activeTurnId).toBeNull();
    expect(recovered.queueState).toBe('idle');
    expect(recovered.submissions).toEqual([expect.objectContaining(expectedSubmission)]);
    expect(readFactLines(owner.logPath).find(({ fact }) => fact.type === 'queue_settled')?.fact).toEqual({
      type: 'queue_settled',
      turnId,
      outcome,
    });
  },
);
