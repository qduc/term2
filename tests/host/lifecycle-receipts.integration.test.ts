import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runDirectHeadless } from '../../src/clients/headless/direct.js';
import { createSessionIndex } from '../../src/host/daemon/session-index.js';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import type { DirectAccess, DirectConnection, Principal } from '../../src/host/in-process-direct-types.js';
import type { WireEventBatch } from '../../src/host/in-process-direct-queue.js';
import type { ItemId, Model, ToolCallId } from '../../src/model/index.js';
import { reduceWireEvent } from '../../src/protocol/reducer.js';
import type { WireEvent, WireSnapshot } from '../../src/protocol/wire.js';
import type { DirectNestedAuthorizer } from '../../src/session/branches.js';
import { readFactLines } from '../../src/session/log.js';
import { createDirectSessionStore } from '../../src/session/store.js';
import type { Tool } from '../../src/tools/index.js';

const principal = { userId: 'fixture', via: 'local' as const };
const silent = {
  stdout: { write: () => undefined },
  stderr: { write: () => undefined },
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

function gate() {
  let release!: () => void;
  let opened = false;
  const promise = new Promise<void>((resolve) => {
    release = () => {
      if (opened) return;
      opened = true;
      resolve();
    };
  });
  return {
    promise,
    release,
    get opened() {
      return opened;
    },
  };
}

function texts(snapshot: WireSnapshot): string[] {
  return snapshot.queue.map((entry) => entry.text);
}

function batchesOf(connection: DirectConnection): AsyncIterable<WireEventBatch> {
  if (!connection.batches) throw new Error('Fixture connection has no batch stream');
  return connection.batches();
}

function fold(connection: DirectConnection, initial: WireSnapshot) {
  const stream = batchesOf(connection)[Symbol.asyncIterator]();
  let snapshot = initial;
  return {
    get snapshot() {
      return snapshot;
    },
    async until(predicate: (batch: WireEventBatch, state: WireSnapshot) => boolean): Promise<WireSnapshot> {
      for (;;) {
        const { done, value } = await stream.next();
        if (done) throw new Error('Connection ended before the expected observation');
        for (const event of value.events) snapshot = reduceWireEvent(snapshot, event);
        if (value.seq !== null) snapshot = { ...snapshot, seq: value.seq };
        if (predicate(value, snapshot)) return snapshot;
      }
    },
  };
}

async function openHost(options: {
  stream: Model['stream'];
  tool?: Tool;
  /** Offered only to a nested run whose model name is `child`, so that child can launch its own task. */
  nestedTool?: Tool;
  authorize?: (principal: Principal, access: DirectAccess) => Promise<void> | void;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'term2-lifecycle-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, target: 'local' as const, access: 'read_write' as const };
  const model: Model = {
    ref: { provider: 'fixture', model: 'lifecycle' },
    contextWindow: 100_000,
    stream: options.stream,
  };
  const profile = { id: 'fixture', version: '1', digest: 'fixture' };
  const tool = options.tool;
  const deps = {
    models: {
      resolve: () => model,
      list: () => [
        model.ref,
        { provider: 'fixture', model: 'child' },
        ...(options.nestedTool ? [{ provider: 'fixture', model: 'grandchild' }] : []),
      ],
    },
    tools: {
      get: (name: string) => (tool && name === tool.spec.name ? tool : undefined),
      available: () => (tool ? [tool] : []),
    },
    toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
    ...(tool
      ? {
          authorizeNested: ((request) => {
            const nested = options.nestedTool;
            const tools =
              nested && request.model.model === 'child'
                ? {
                    get: (name: string) => (name === nested.spec.name ? nested : undefined),
                    available: () => [nested],
                  }
                : { get: () => undefined, available: () => [] };
            return {
              request,
              workspace,
              tools,
              role: 'fixture',
              label: request.model.model === 'grandchild' ? 'Grandchild fixture' : 'Child fixture',
            };
          }) satisfies DirectNestedAuthorizer,
        }
      : {}),
  };
  const sessions = createDirectSessionStore({
    directory: path.join(root, 'sessions'),
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile,
      request: { instructions: 'Fixture', tools: tool ? [tool.spec] : [] },
      deps,
    }),
  });
  const index = createSessionIndex({
    listStored: () => sessions.list(),
    resolveVisibility: () => ({ visible: true, workspaceId: 'fixture' }),
  });
  const host = createDirectInProcessHost({
    sessions,
    defaultModel: model.ref,
    authorize: options.authorize ?? (() => {}),
    resolveWorkspace: () => workspace,
    onSessionLifecycle: (event) => index.observeLifecycle(event),
  });
  cleanup.push(
    () => index.dispose(),
    () => host.dispose().catch(() => undefined),
  );
  const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
  const other = await host.connect(principal, live.sessionId);
  cleanup.push(async () => {
    other.close();
    live.close();
  });
  return { host, sessions, live, other, logPath: sessions.metadata(live.sessionId).logPath };
}

function taskChange(
  event: WireEvent,
  change: 'task_started' | 'task_stop_requested' | 'task_finished',
): event is Extract<WireEvent, { type: 'task_changed' }> {
  return event.type === 'task_changed' && event.payload.change === change;
}

it.each(['deadline', 'abort'] as const)(
  'headless waits for the background task it started before returning (%s)',
  async (mode) => {
    const child = gate();
    const childModel = { provider: 'fixture', model: 'child' };
    let rootRequests = 0;
    const launch: Tool = {
      spec: { name: 'launch', description: 'Launch a background fixture child', inputSchema: { type: 'object' } },
      parse: (input) => input,
      approval: () => ({ kind: 'none' }),
      async execute(_input, context) {
        const result = await context.runNested({
          mode: 'background',
          role: 'fixture',
          instructions: 'Child instructions',
          items: [
            { type: 'user_message', id: 'child-input' as ItemId, content: [{ type: 'text', text: 'One child' }] },
          ],
          toolNames: [],
          model: childModel,
          budget: { maxModelCalls: 5, maxToolCalls: 5 },
        });
        return { output: result.outcome.kind, isError: false };
      },
    };
    const opened = await openHost({
      tool: launch,
      stream: async function* (request) {
        if (request.model.model === childModel.model) {
          // Ignore cancellation until the test releases the child. A return here is the task finishing.
          await child.promise;
          return;
        }
        if (++rootRequests === 1) {
          yield {
            type: 'item',
            item: {
              type: 'tool_call',
              id: 'launch-item' as ItemId,
              callId: 'launch-call' as ToolCallId,
              toolName: launch.spec.name,
              input: {},
            },
          };
        } else {
          yield {
            type: 'item',
            item: {
              type: 'assistant_message',
              id: 'root-done' as ItemId,
              content: [{ type: 'text', text: 'The root is done' }],
            },
          };
        }
        yield { type: 'done', stopReason: 'end_turn' };
      },
    });
    const controller = new AbortController();
    let returned = false;
    const headless = runDirectHeadless(opened.live, {
      prompt: 'Start a helper',
      io: silent,
      output: 'plain',
      closeConnection: false,
      backgroundWaitTimeoutMs: mode === 'deadline' ? 40 : 60_000,
      signal: controller.signal,
    }).then((result) => {
      returned = true;
      return result;
    });
    const watched = (async () => {
      let taskStarted = false;
      let turnEnded = false;
      for await (const batch of batchesOf(opened.other)) {
        for (const event of batch.events) {
          if (taskChange(event, 'task_started')) taskStarted = true;
          if (event.type === 'turn_ended') turnEnded = true;
          if (taskChange(event, 'task_stop_requested')) return 'stop' as const;
          if (taskChange(event, 'task_finished')) return 'finished' as const;
        }
        if (mode === 'abort' && taskStarted && turnEnded) controller.abort();
      }
      return 'closed' as const;
    })();
    try {
      const winner = await Promise.race([
        headless.then((result) => ({ kind: 'returned' as const, result })),
        watched.then((kind) => ({ kind })),
      ]);
      if (winner.kind === 'returned') {
        const finished = readFactLines(opened.logPath).some((line) => line.fact.type === 'task_finished');
        expect(finished, 'headless returned before the background task had an accepted terminal').toBe(true);
        return;
      }
      expect(winner.kind).toBe('stop');
      expect(returned).toBe(false);
      child.release();
      const result = await headless;
      const facts = readFactLines(opened.logPath).map((line) => line.fact);
      expect(facts.some((fact) => fact.type === 'task_finished')).toBe(true);
      expect(facts.some((fact) => fact.type === 'queue_settled' && fact.turnId === result.turnId)).toBe(true);
      expect(result.outcome === 'cancelled' || result.outcome === 'error').toBe(true);
    } finally {
      child.release();
      await headless.catch(() => undefined);
    }
  },
);

it('headless returns on its own turn settlement while a follow-up it did not start is still running', async () => {
  const rootEntered = gate();
  const releaseRoot = gate();
  const followStarted = gate();
  const releaseFollow = gate();
  let requests = 0;
  const opened = await openHost({
    stream: async function* (request) {
      const body = JSON.stringify(request);
      if (++requests === 1) {
        rootEntered.release();
        await releaseRoot.promise;
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      if (body.includes('FOLLOW-UP stays blocked')) followStarted.release();
      await releaseFollow.promise;
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const headless = runDirectHeadless(opened.live, {
    prompt: 'Answer once',
    io: silent,
    output: 'plain',
    closeConnection: false,
  });
  try {
    await rootEntered.promise;
    const queued = await opened.other.send({
      type: 'submit',
      requestId: 'follow-up',
      text: 'FOLLOW-UP stays blocked',
      delivery: 'follow_up',
    });
    expect(queued).toMatchObject({ ok: true, kind: 'admitted', admission: { kind: 'queued' } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
    }, 1500);
    releaseRoot.release();
    const result = await headless;
    clearTimeout(timer);
    expect(timedOut, 'headless waited for session idle instead of its own queue_settled').toBe(false);
    await followStarted.promise;
    const settled = readFactLines(opened.logPath)
      .map((line) => line.fact)
      .filter((fact) => fact.type === 'queue_settled');
    expect(settled.map((fact) => (fact.type === 'queue_settled' ? fact.turnId : ''))).toEqual([result.turnId]);
    expect(result.outcome).toBe('completed');
  } finally {
    releaseRoot.release();
    releaseFollow.release();
    await headless.catch(() => undefined);
  }
});

it('keeps a queued edit and refuses one that loses the race with the item starting', async () => {
  const rootEntered = gate();
  const releaseRoot = gate();
  const followStarted = gate();
  const releaseFollow = gate();
  const seen: string[] = [];
  let requests = 0;
  const opened = await openHost({
    stream: async function* (request) {
      const body = JSON.stringify(request);
      seen.push(body);
      if (++requests === 1) {
        rootEntered.release();
        await releaseRoot.promise;
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      if (body.includes('FOLLOW-UP')) {
        followStarted.release();
        await releaseFollow.promise;
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const live = fold(opened.live, opened.live.snapshot);
  const other = fold(opened.other, opened.other.snapshot);
  try {
    const running = opened.live.send({ type: 'submit', requestId: 'root', text: 'Hold the turn' });
    await rootEntered.promise;
    const queued = await opened.other.send({
      type: 'submit',
      requestId: 'follow',
      text: 'original FOLLOW-UP',
      delivery: 'follow_up',
    });
    if (!queued.ok || queued.kind !== 'admitted' || queued.admission.kind !== 'queued')
      throw new Error(`expected a queued follow-up, got ${JSON.stringify(queued)}`);
    const messageId = queued.admission.messageId;
    expect(await opened.live.send({ type: 'queue_edit', messageId, text: 'edited FOLLOW-UP' })).toMatchObject({
      ok: true,
    });
    expect(texts(await live.until((_batch, state) => texts(state).includes('edited FOLLOW-UP')))).toEqual([
      'edited FOLLOW-UP',
    ]);
    expect(texts(await other.until((_batch, state) => texts(state).includes('edited FOLLOW-UP')))).toEqual(
      texts(live.snapshot),
    );
    releaseRoot.release();
    await followStarted.promise;
    expect(seen.at(-1)).toContain('edited FOLLOW-UP');
    expect(seen.at(-1)).not.toContain('original FOLLOW-UP');
    expect(await opened.other.send({ type: 'queue_edit', messageId, text: 'late FOLLOW-UP' })).toMatchObject({
      ok: false,
      code: 'too_late',
    });
    expect(await opened.live.send({ type: 'queue_retract', messageId })).toMatchObject({
      ok: false,
      code: 'too_late',
    });
    expect(seen.at(-1)).not.toContain('late FOLLOW-UP');
    expect(texts(await live.until((_batch, state) => !texts(state).includes('edited FOLLOW-UP')))).toEqual(
      texts(await other.until((_batch, state) => !texts(state).includes('edited FOLLOW-UP'))),
    );
    await running;
  } finally {
    releaseRoot.release();
    releaseFollow.release();
  }
});

it('retracts a queued item and leaves both clients with the same remaining order', async () => {
  const rootEntered = gate();
  const releaseRoot = gate();
  const opened = await openHost({
    stream: async function* () {
      rootEntered.release();
      await releaseRoot.promise;
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const live = fold(opened.live, opened.live.snapshot);
  const other = fold(opened.other, opened.other.snapshot);
  try {
    const running = opened.live.send({ type: 'submit', requestId: 'root', text: 'Hold the turn' });
    await rootEntered.promise;
    const first = await opened.other.send({
      type: 'submit',
      requestId: 'first',
      text: 'queued FIRST',
      delivery: 'follow_up',
    });
    const second = await opened.live.send({
      type: 'submit',
      requestId: 'second',
      text: 'queued SECOND',
      delivery: 'follow_up',
    });
    const steer = await opened.other.send({
      type: 'submit',
      requestId: 'steer',
      text: 'queued STEER',
      delivery: 'steer',
    });
    if (!first.ok || first.kind !== 'admitted' || first.admission.kind !== 'queued')
      throw new Error(`expected the first follow-up, got ${JSON.stringify(first)}`);
    expect(second).toMatchObject({ ok: true, kind: 'admitted', admission: { kind: 'queued' } });
    expect(steer).toMatchObject({ ok: true, kind: 'admitted' });
    expect(texts(await live.until((_batch, state) => texts(state).includes('queued STEER')))).toEqual([
      'queued STEER',
      'queued FIRST',
      'queued SECOND',
    ]);
    expect(texts(await other.until((_batch, state) => texts(state).length === 3))).toEqual(texts(live.snapshot));
    expect(await opened.live.send({ type: 'queue_retract', messageId: first.admission.messageId })).toMatchObject({
      ok: true,
    });
    expect(texts(await live.until((_batch, state) => !texts(state).includes('queued FIRST')))).toEqual([
      'queued STEER',
      'queued SECOND',
    ]);
    expect(texts(await other.until((_batch, state) => !texts(state).includes('queued FIRST')))).toEqual(
      texts(live.snapshot),
    );
    await running;
  } finally {
    releaseRoot.release();
  }
});

it('refuses a queue edit that arrives after a cancel discarded the item', async () => {
  const rootEntered = gate();
  const releaseRoot = gate();
  let blockEdit = false;
  let releaseEdit!: () => void;
  const editHeld = new Promise<void>((resolve) => {
    releaseEdit = resolve;
  });
  const opened = await openHost({
    authorize: async (_principal, access) => {
      if (access.kind === 'write' && blockEdit) {
        blockEdit = false;
        await editHeld;
      }
    },
    stream: async function* () {
      rootEntered.release();
      await releaseRoot.promise;
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const live = fold(opened.live, opened.live.snapshot);
  const other = fold(opened.other, opened.other.snapshot);
  try {
    const running = await opened.live.send({ type: 'submit', requestId: 'root', text: 'Hold the turn' });
    if (!running.ok || running.kind !== 'admitted' || running.admission.kind !== 'started' || !running.admission.turnId)
      throw new Error(`expected a started turn, got ${JSON.stringify(running)}`);
    await rootEntered.promise;
    const queued = await opened.other.send({
      type: 'submit',
      requestId: 'follow',
      text: 'queued BEFORE cancel',
      delivery: 'follow_up',
    });
    if (!queued.ok || queued.kind !== 'admitted' || queued.admission.kind !== 'queued')
      throw new Error(`expected a queued follow-up, got ${JSON.stringify(queued)}`);
    blockEdit = true;
    const edit = opened.live.send({
      type: 'queue_edit',
      messageId: queued.admission.messageId,
      text: 'edited AFTER discard',
    });
    const discarded = await opened.other.send({
      type: 'cancel',
      expectedTurnId: running.admission.turnId,
      discardQueue: true,
    });
    expect(discarded.ok).toBe(true);
    releaseEdit();
    expect(await edit).toMatchObject({ ok: false, code: 'too_late' });
    const log = JSON.stringify(readFactLines(opened.logPath));
    expect(log).not.toContain('edited AFTER discard');
    await live.until((_batch, state) => texts(state).includes('queued BEFORE cancel'));
    await other.until((_batch, state) => texts(state).includes('queued BEFORE cancel'));
    expect(texts(await live.until((_batch, state) => !texts(state).includes('queued BEFORE cancel')))).toEqual([]);
    expect(texts(await other.until((_batch, state) => !texts(state).includes('queued BEFORE cancel')))).toEqual(
      texts(live.snapshot),
    );
  } finally {
    releaseEdit();
    releaseRoot.release();
  }
});

it('protects a live turn and queued input from a second UI acting on an older snapshot', async () => {
  const entered = gate();
  const release = gate();
  const opened = await openHost({
    stream: async function* () {
      entered.release();
      await release.promise;
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const live = fold(opened.live, opened.live.snapshot);
  const other = fold(opened.other, opened.other.snapshot);
  try {
    await opened.live.send({ type: 'submit', requestId: 'root', text: 'Hold the turn' });
    await entered.promise;
    await opened.other.send({ type: 'submit', requestId: 'follow', text: 'original', delivery: 'follow_up' });
    const before = await live.until((_batch, state) => texts(state).includes('original'));
    const second = await other.until((_batch, state) => texts(state).includes('original'));
    const expectedQueueRevision = before.queueRevision;
    expect(expectedQueueRevision).toBeGreaterThan(0);
    expect(second.queueRevision).toBe(expectedQueueRevision);
    const messageId = before.queue[0]!.messageId;
    const edit = { type: 'queue_edit' as const, messageId, expectedQueueRevision };
    expect(await opened.live.send({ ...edit, text: 'winner' })).toMatchObject({ ok: true });
    expect(await opened.other.send({ ...edit, text: 'lost update' })).toMatchObject({ ok: false, code: 'too_late' });
    expect(await opened.other.send({ type: 'queue_retract', messageId, expectedQueueRevision })).toMatchObject({
      ok: false,
    });
    expect(await opened.other.send({ type: 'queue_discard', expectedQueueRevision })).toMatchObject({ ok: false });
    expect(await opened.other.send({ type: 'rewind', commandId: 'old', targetId: 'obsolete' })).toMatchObject({
      ok: false,
      code: 'command_rejected',
      receipt: { outcome: { code: 'busy' } },
    });
    const fresh = await other.until((_batch, state) => texts(state).includes('winner'));
    expect(fresh.activeTurnId).toBe(before.activeTurnId);
    expect(
      await opened.other.send({ ...edit, expectedQueueRevision: fresh.queueRevision, text: 'reviewed' }),
    ).toMatchObject({ ok: true });
    expect(texts(await live.until((_batch, state) => texts(state).includes('reviewed')))).toEqual(['reviewed']);
    expect(JSON.stringify(readFactLines(opened.logPath))).not.toContain('lost update');
    expect(
      await opened.other.send({
        type: 'cancel',
        expectedTurnId: before.activeTurnId!,
        discardQueue: true,
        expectedQueueRevision,
      }),
    ).toMatchObject({ ok: true, result: { kind: 'aborted', discardedMessageIds: [] } });
    release.release();
    expect(texts(await live.until((_batch, state) => state.queueState === 'paused'))).toEqual(['reviewed']);
  } finally {
    release.release();
  }
});

it('does not rebase an older edit on a newly fetched rewind target after another UI adds a turn', async () => {
  const opened = await openHost({
    stream: async function* () {
      yield { type: 'text_delta', delta: 'answer' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const ui = fold(opened.live, opened.live.snapshot);
  const submit = async (text: string) => {
    expect(await opened.other.send({ type: 'submit', requestId: text, text })).toMatchObject({ ok: true });
    return ui.until((batch) =>
      batch.events.some((event) => event.type === 'queue_changed' && event.payload.change.type === 'queue_settled'),
    );
  };
  const before = await submit('first');
  const after = await submit('second');
  const targets = await opened.live.send({ type: 'list_rewind_targets' });
  if (!targets.ok || targets.kind !== 'rewind_targets') throw new Error('Missing rewind targets');
  const targetId = targets.targets.find((target) => target.discardedTurns > 0)!.id;
  const edit = {
    type: 'edit_retry' as const,
    commandId: 'older-edit',
    targetId,
    expectedRevision: `${before.sessionId}:through:${before.seq}`,
    content: [{ type: 'text' as const, text: 'stale draft' }],
  };
  expect(await opened.live.send(edit)).toMatchObject({ ok: false, receipt: { outcome: { code: 'stale' } } });
  expect(await opened.live.send(edit)).toMatchObject({ ok: false, replayed: true });
  expect(readFactLines(opened.logPath).some((line) => line.fact.type === 'history_replaced')).toBe(false);
  // Rejected receipts advanced the log but did not invalidate the other UI's history.
  expect(
    await opened.other.send({
      type: 'rewind',
      commandId: 'reviewed',
      targetId,
      expectedRevision: `${after.sessionId}:through:${after.seq}`,
    }),
  ).toMatchObject({ ok: true });
});

it('applies an edit of a still-queued follow-up while a retry waits for the running turn', async () => {
  const rootEntered = gate();
  const releaseRoot = gate();
  const bodies: string[] = [];
  let requests = 0;
  const opened = await openHost({
    stream: async function* (request) {
      bodies.push(JSON.stringify(request));
      if (++requests === 1) {
        rootEntered.release();
        await releaseRoot.promise;
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const live = fold(opened.live, opened.live.snapshot);
  const other = fold(opened.other, opened.other.snapshot);
  try {
    const running = opened.live.send({ type: 'submit', requestId: 'root', text: 'Hold before retry' });
    await rootEntered.promise;
    const queued = await opened.other.send({
      type: 'submit',
      requestId: 'during-retry',
      text: 'original FOLLOW-DURING-RETRY',
      delivery: 'follow_up',
    });
    if (!queued.ok || queued.kind !== 'admitted' || queued.admission.kind !== 'queued')
      throw new Error(`expected a queued follow-up, got ${JSON.stringify(queued)}`);
    const messageId = queued.admission.messageId;
    const retrying = opened.live.send({ type: 'retry', commandId: 'retry-during-edit', target: 'turn' });
    expect(
      await opened.other.send({ type: 'queue_edit', messageId, text: 'edited FOLLOW-DURING-RETRY' }),
    ).toMatchObject({ ok: true });
    releaseRoot.release();
    expect(await retrying).toMatchObject({ ok: true });
    // The retried turn keeps its own input. A cancelled turn pauses follow-ups,
    // so the edited item is still queued; either way it is not the retry's text.
    expect(bodies.some((body) => body.includes('original FOLLOW-DURING-RETRY'))).toBe(false);
    const started = bodies.filter((body) => body.includes('FOLLOW-DURING-RETRY'));

    if (started.length === 0) {
      expect(texts(await live.until((_batch, state) => texts(state).includes('edited FOLLOW-DURING-RETRY')))).toEqual([
        'edited FOLLOW-DURING-RETRY',
      ]);
      expect(texts(await other.until((_batch, state) => texts(state).includes('edited FOLLOW-DURING-RETRY')))).toEqual(
        texts(live.snapshot),
      );
    } else {
      expect(started.every((body) => body.includes('edited FOLLOW-DURING-RETRY'))).toBe(true);
      expect(await opened.live.send({ type: 'queue_edit', messageId, text: 'late retry edit' })).toMatchObject({
        ok: false,
        code: 'too_late',
      });
    }
    await running;
  } finally {
    releaseRoot.release();
  }
});

function backgroundLaunch(childModel: { provider: string; model: string }): Tool {
  return {
    spec: { name: 'launch', description: 'Launch a background fixture child', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(_input, context) {
      const result = await context.runNested({
        mode: 'background',
        role: 'fixture',
        instructions: 'Child instructions',
        items: [{ type: 'user_message', id: 'child-input' as ItemId, content: [{ type: 'text', text: 'One child' }] }],
        toolNames: [],
        model: childModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      return { output: result.outcome.kind, isError: false };
    },
  };
}

it("leaves another client's background task running when this run fails", async () => {
  const foreignHeld = gate();
  const childModel = { provider: 'fixture', model: 'child' };
  let roots = 0;
  const opened = await openHost({
    tool: backgroundLaunch(childModel),
    stream: async function* (request) {
      if (request.model.model === childModel.model) {
        await foreignHeld.promise;
        return;
      }
      if (JSON.stringify(request).includes('HEADLESS FAIL')) throw new Error('provider 400');
      if (++roots === 1) {
        yield {
          type: 'item',
          item: {
            type: 'tool_call',
            id: 'launch-item' as ItemId,
            callId: 'launch-call' as ToolCallId,
            toolName: 'launch',
            input: {},
          },
        };
      } else {
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'foreign-done' as ItemId,
            content: [{ type: 'text', text: 'Foreign root is done' }],
          },
        };
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const started = gate();
  const ended = gate();
  let foreignTaskId: string | undefined;
  const watching = (async () => {
    for await (const batch of batchesOf(opened.other)) {
      for (const event of batch.events) {
        if (taskChange(event, 'task_started')) {
          foreignTaskId = event.payload.task.id;
          started.release();
        }
        if (event.type === 'turn_ended' && foreignTaskId !== undefined) ended.release();
        if (
          foreignTaskId !== undefined &&
          taskChange(event, 'task_stop_requested') &&
          event.payload.task.id === foreignTaskId
        )
          return 'stopped' as const;
      }
    }
    return 'closed' as const;
  })();
  try {
    const admitted = await opened.other.send({
      type: 'submit',
      requestId: 'foreign',
      text: 'Start a FOREIGN helper',
    });
    expect(admitted).toMatchObject({ ok: true });
    await started.promise;
    await ended.promise;
    const headless = runDirectHeadless(opened.live, {
      prompt: 'HEADLESS FAIL',
      io: silent,
      output: 'plain',
      closeConnection: false,
      backgroundWaitTimeoutMs: 40,
    });
    const winner = await Promise.race([
      headless.then((result) => ({ kind: 'returned' as const, result })),
      watching.then((kind) => ({ kind, result: undefined })),
    ]);
    expect(
      winner.kind,
      "headless cancelled another client's background task or waited on it instead of returning",
    ).toBe('returned');
    if (winner.kind !== 'returned') return;
    const facts = readFactLines(opened.logPath).map((line) => line.fact);
    expect(facts.some((fact) => fact.type === 'task_stop_requested')).toBe(false);
    expect(facts.some((fact) => fact.type === 'task_finished')).toBe(false);
    expect(winner.result.outcome === 'failed' || winner.result.outcome === 'error').toBe(true);
  } finally {
    foreignHeld.release();
    opened.other.close();
    await watching.catch(() => undefined);
  }
});

function capturedIo() {
  const stderr: string[] = [];
  return {
    io: {
      stdout: { write: (_text: string) => undefined },
      stderr: {
        write: (text: string) => {
          stderr.push(text);
        },
      },
    },
    text: () => stderr.join(''),
  };
}

it('returns within a bound when its own background task ignores cancellation', async () => {
  const child = gate();
  const childModel = { provider: 'fixture', model: 'child' };
  let roots = 0;
  const opened = await openHost({
    tool: backgroundLaunch(childModel),
    stream: async function* (request) {
      if (request.model.model === childModel.model) {
        await child.promise;
        return;
      }
      if (++roots === 1) {
        yield {
          type: 'item',
          item: {
            type: 'tool_call',
            id: 'launch-item' as ItemId,
            callId: 'launch-call' as ToolCallId,
            toolName: 'launch',
            input: {},
          },
        };
      } else {
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'root-done' as ItemId,
            content: [{ type: 'text', text: 'The root is done' }],
          },
        };
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const io = capturedIo();
  const stops: string[] = [];
  const started = Date.now();
  const headless = runDirectHeadless(opened.live, {
    prompt: 'Start a helper',
    io: io.io,
    output: 'plain',
    closeConnection: false,
    backgroundWaitTimeoutMs: 40,
    onEvent(event) {
      if (event.type === 'task_changed' && event.payload.change === 'task_stop_requested')
        stops.push(event.payload.task.id);
    },
  });
  let timedOut = false;
  try {
    const winner = await Promise.race([
      headless.then((result) => ({ kind: 'returned' as const, result })),
      new Promise<{ readonly kind: 'timeout' }>((resolve) => {
        setTimeout(() => {
          timedOut = true;
          resolve({ kind: 'timeout' });
        }, 7000);
      }),
    ]);
    expect(winner.kind, 'a task that ignores cancel held the run past the settlement bound').toBe('returned');
    expect(Date.now() - started).toBeLessThan(7000);
    expect(timedOut).toBe(false);
    if (winner.kind !== 'returned') return;
    expect(io.text()).toContain('task settlement is not confirmed');
    expect(readFactLines(opened.logPath).some((line) => line.fact.type === 'task_finished')).toBe(false);
    expect(stops.length).toBeGreaterThan(0);
  } finally {
    child.release();
    await headless.catch(() => undefined);
  }
});

it('says settlement is not confirmed when the event stream ends during its own task settlement', async () => {
  const child = gate();
  const childModel = { provider: 'fixture', model: 'child' };
  let roots = 0;
  const opened = await openHost({
    tool: backgroundLaunch(childModel),
    stream: async function* (request) {
      if (request.model.model === childModel.model) {
        await child.promise;
        return;
      }
      if (++roots === 1) {
        yield {
          type: 'item',
          item: {
            type: 'tool_call',
            id: 'launch-item' as ItemId,
            callId: 'launch-call' as ToolCallId,
            toolName: 'launch',
            input: {},
          },
        };
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      throw new Error('provider 400');
    },
  });
  const io = capturedIo();
  const watching = (async () => {
    for await (const batch of batchesOf(opened.other)) {
      for (const event of batch.events) {
        if (taskChange(event, 'task_stop_requested')) {
          opened.live.close();
          return;
        }
      }
    }
  })();
  const started = Date.now();
  const headless = runDirectHeadless(opened.live, {
    prompt: 'Start a helper then fail',
    io: io.io,
    output: 'plain',
    closeConnection: false,
    backgroundWaitTimeoutMs: 40,
  });
  try {
    const result = await headless;
    expect(Date.now() - started, 'stream end waited out the settlement grace').toBeLessThan(2_000);
    expect(io.text()).toContain('task settlement is not confirmed');
    expect(result.outcome === 'failed' || result.outcome === 'error').toBe(true);
  } finally {
    child.release();
    opened.live.close();
    await watching.catch(() => undefined);
  }
});

function untilAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** The background task a nested agent launched, from the accepted log. */
function descendantOf(logPath: string, modelName: string) {
  const facts = readFactLines(logPath).map((line) => line.fact);
  const started = facts.find((fact) => fact.type === 'task_started' && fact.task.model?.model === modelName);
  if (!started || started.type !== 'task_started') return { stopped: false, finished: false, delivered: false };
  const id = started.task.taskId;
  return {
    stopped: facts.some((fact) => fact.type === 'task_stop_requested' && fact.taskId === id),
    finished: facts.some((fact) => fact.type === 'task_finished' && fact.taskId === id),
    delivered: facts.some(
      (fact) =>
        fact.type === 'background_notices_delivered' &&
        fact.notificationIds.some((noticeId) => noticeId === `task:${id}:finished`),
    ),
  };
}

/**
 * Root launches child C in the background. C launches grandchild G in the
 * background, then either keeps running until it is cancelled or finishes
 * while G is still held. The root turn finishes without waiting on G; the
 * child's model can publish once that turn releases the session.
 */
async function openDescendant(mode: 'deadline' | 'completed') {
  const childModel = { provider: 'fixture', model: 'child' };
  const grandchildModel = { provider: 'fixture', model: 'grandchild' };
  const grandchildStarted = gate();
  const childFinished = gate();
  const hold = gate();
  let childCalls = 0;
  let roots = 0;
  const spawn: Tool = {
    spec: { name: 'spawn', description: 'Launch a background grandchild', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(_input, context) {
      const result = await context.runNested({
        mode: 'background',
        role: 'fixture',
        instructions: 'Grandchild instructions',
        items: [
          { type: 'user_message', id: 'grand-input' as ItemId, content: [{ type: 'text', text: 'One grandchild' }] },
        ],
        toolNames: [],
        model: grandchildModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      return { output: result.outcome.kind, isError: false };
    },
  };
  const launch: Tool = {
    spec: { name: 'launch', description: 'Launch a background child', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(_input, context) {
      const result = await context.runNested({
        mode: 'background',
        role: 'fixture',
        instructions: 'Child instructions',
        items: [{ type: 'user_message', id: 'child-input' as ItemId, content: [{ type: 'text', text: 'One child' }] }],
        toolNames: ['spawn'],
        model: childModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      return { output: result.outcome.kind, isError: false };
    },
  };
  const opened = await openHost({
    tool: launch,
    nestedTool: spawn,
    stream: async function* (request, signal) {
      if (request.model.model === grandchildModel.model) {
        await Promise.race([hold.promise, untilAbort(signal)]);
        if (signal.aborted) return;
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'grand-done' as ItemId,
            content: [{ type: 'text', text: 'grandchild-result' }],
          },
        };
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      if (request.model.model === childModel.model) {
        if (++childCalls === 1) {
          yield {
            type: 'item',
            item: {
              type: 'tool_call',
              id: 'spawn-item' as ItemId,
              callId: 'spawn-call' as ToolCallId,
              toolName: spawn.spec.name,
              input: {},
            },
          };
          yield { type: 'done', stopReason: 'end_turn' };
          return;
        }
        if (mode === 'deadline') {
          await untilAbort(signal);
          return;
        }
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'child-done' as ItemId,
            content: [{ type: 'text', text: 'The child is done' }],
          },
        };
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      if (++roots === 1) {
        yield {
          type: 'item',
          item: {
            type: 'tool_call',
            id: 'launch-item' as ItemId,
            callId: 'launch-call' as ToolCallId,
            toolName: launch.spec.name,
            input: {},
          },
        };
        yield { type: 'done', stopReason: 'end_turn' };
        return;
      }
      yield {
        type: 'item',
        item: {
          type: 'assistant_message',
          id: 'root-done' as ItemId,
          content: [{ type: 'text', text: 'The root is done' }],
        },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  });
  const watch = (async () => {
    for await (const batch of batchesOf(opened.other)) {
      for (const event of batch.events) {
        if (taskChange(event, 'task_started') && event.payload.task.model?.model === grandchildModel.model)
          grandchildStarted.release();
        if (taskChange(event, 'task_finished') && event.payload.task.model?.model === childModel.model)
          childFinished.release();
      }
    }
  })();
  return { opened, hold, grandchildStarted, childFinished, watch };
}

it('stops the background task a child subagent launched when the run hits its deadline', async () => {
  const fixture = await openDescendant('deadline');
  const io = capturedIo();
  const headless = runDirectHeadless(fixture.opened.live, {
    prompt: 'Start a helper',
    io: io.io,
    output: 'plain',
    closeConnection: false,
    // The child publishes its tool call only after the root turn releases the
    // session, so the deadline has to outlast that admission. 300ms is enough
    // in-process and still far inside the 3s settlement grace.
    backgroundWaitTimeoutMs: 300,
  });
  try {
    const result = await headless;
    const grandchild = descendantOf(fixture.opened.logPath, 'grandchild');
    const note = io.text();
    expect(
      {
        grandchildStopped: grandchild.stopped,
        grandchildFinished: grandchild.finished,
        // "cancellation was requested." is the settled wording too. What the
        // bug adds is that sentence with the grandchild still short of a terminal.
        unconfirmed: note.includes('not confirmed'),
      },
      'deadline settlement left the grandchild running and reported cancellation as confirmed',
    ).toEqual({ grandchildStopped: true, grandchildFinished: true, unconfirmed: false });
    expect(result.outcome).toBe('error');
  } finally {
    fixture.hold.release();
    fixture.grandchildStarted.release();
    fixture.opened.other.close();
    await fixture.watch.catch(() => undefined);
  }
});

it('waits for a background task a child subagent launched before returning completed', async () => {
  const fixture = await openDescendant('completed');
  const io = capturedIo();
  let returned = false;
  const headless = runDirectHeadless(fixture.opened.live, {
    prompt: 'Start a helper',
    io: io.io,
    output: 'plain',
    closeConnection: false,
    backgroundWaitTimeoutMs: 60_000,
  }).then((result) => {
    returned = true;
    return result;
  });
  try {
    await fixture.grandchildStarted.promise;
    await fixture.childFinished.promise;
    // sleep-ok: headless must not return completed while the grandchild is still running; 3000ms is past the 2s queue_settled bound a run hits when it stops waiting early
    const winner = await Promise.race([
      headless.then((result) => ({ kind: 'returned' as const, result })),
      new Promise<{ readonly kind: 'waiting' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'waiting' }), 3_000);
      }),
    ]);
    if (winner.kind === 'returned') {
      const grandchild = descendantOf(fixture.opened.logPath, 'grandchild');
      expect(
        {
          outcome: winner.result.outcome,
          grandchildFinished: grandchild.finished,
          noticeDelivered: grandchild.delivered,
        },
        'headless returned completed while the grandchild was still running',
      ).toEqual({ outcome: 'completed', grandchildFinished: true, noticeDelivered: true });
      return;
    }
    expect(returned).toBe(false);
    fixture.hold.release();
    const result = await headless;
    const grandchild = descendantOf(fixture.opened.logPath, 'grandchild');
    expect(result.outcome).toBe('completed');
    expect(grandchild.finished).toBe(true);
    expect(grandchild.delivered).toBe(true);
  } finally {
    fixture.hold.release();
    fixture.grandchildStarted.release();
    fixture.childFinished.release();
    fixture.opened.other.close();
    await headless.catch(() => undefined);
    await fixture.watch.catch(() => undefined);
  }
});
