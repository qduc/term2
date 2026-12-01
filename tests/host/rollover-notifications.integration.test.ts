/**
 * Lifecycle audit case 14: after a rollover, background completions already delivered to predecessor turns must not
 * reach the successor's public snapshot (#535/#536). A client has nowhere to place them but after the newest reply,
 * which buried that reply under old "Background … finished" cards. A completion still waiting for delivery must
 * survive: it is how the successor learns the task finished. Live fold, fresh attach and cold reopen must agree.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import type { DirectConnection } from '../../src/host/in-process-direct-types.js';
import type { ItemId, Model, ToolCallId } from '../../src/model/index.js';
import { reduceWireEvent } from '../../src/protocol/reducer.js';
import type { WireSnapshot } from '../../src/protocol/wire.js';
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

function follow(connection: DirectConnection) {
  const stream = connection.batches!()[Symbol.asyncIterator]();
  let snapshot = connection.snapshot;
  return {
    async until(predicate: (state: WireSnapshot) => boolean) {
      for (;;) {
        if (predicate(snapshot)) return snapshot;
        const { done, value: batch } = await stream.next();
        if (done) throw new Error('Connection ended before the expected observation');
        for (const event of batch.events) snapshot = reduceWireEvent(snapshot, event);
        if (batch.seq !== null) snapshot = { ...snapshot, seq: batch.seq };
      }
    },
  };
}

const notices = (state: WireSnapshot) => state.notifications?.notices.map((notice) => notice.id) ?? [];

it('a rollover drops delivered background completions and keeps the pending one on every route', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'term2-rollover-notices-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, target: 'local' as const, access: 'read_write' as const };
  const children = { A: gate(), B: gate() };
  const childModel = { provider: 'fixture', model: 'child' };
  let rootRequests = 0;
  const launch: Tool = {
    spec: { name: 'launch', description: 'Launch a background fixture child', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(input, context) {
      const which = (input as { which: 'A' | 'B' }).which;
      const result = await context.runNested({
        mode: 'background',
        role: 'fixture',
        instructions: 'Child instructions',
        items: [
          {
            type: 'user_message',
            id: `child-input-${which}` as ItemId,
            content: [{ type: 'text', text: `Child ${which}` }],
          },
        ],
        toolNames: [],
        model: childModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      return { output: result.outcome.kind, isError: false };
    },
  };
  const model: Model = {
    ref: { provider: 'fixture', model: 'root' },
    contextWindow: 100_000,
    async *stream(request) {
      if (request.model.model === childModel.model) {
        const which = JSON.stringify(request).includes('Child A') ? 'A' : 'B';
        await children[which].wait;
        const item = { type: 'assistant_message' as const, id: `child-answer-${which}` as ItemId };
        yield { type: 'item', item: { ...item, content: [{ type: 'text', text: `Child ${which} evidence` }] } };
      } else if (++rootRequests === 1) {
        for (const which of ['A', 'B'] as const)
          yield {
            type: 'item',
            item: {
              type: 'tool_call',
              id: `launch-item-${which}` as ItemId,
              callId: `launch-call-${which}` as ToolCallId,
              toolName: launch.spec.name,
              input: { which },
            },
          };
      } else {
        const item = { type: 'assistant_message' as const, id: `root-answer-${rootRequests}` as ItemId };
        yield { type: 'item', item: { ...item, content: [{ type: 'text', text: `Root answer ${rootRequests}` }] } };
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const profile = { id: 'fixture', version: '1', digest: 'fixture' };
  const request = { instructions: 'Root fixture', tools: [launch.spec] };
  const deps = {
    models: { resolve: () => model, list: () => [model.ref, childModel] },
    tools: { get: (name: string) => (name === launch.spec.name ? launch : undefined), available: () => [launch] },
    toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
    authorizeNested: (nested: unknown) => ({
      request: nested,
      workspace,
      tools: { get: () => undefined, available: () => [] },
      role: 'fixture',
      label: 'Child fixture',
    }),
  };
  const prepared = () => ({
    configuration: { model: model.ref },
    intent: { modelSelection: model.ref, reasoningEffort: 'default' as const },
    profile,
    request,
    deps,
    capabilities: {},
    install() {},
    dispose() {},
  });
  function start() {
    const sessions = createDirectSessionStore({
      directory: path.join(root, 'sessions'),
      resolveWorkspace: () => workspace,
      createRuntime: () => ({
        appVersion: 'fixture',
        profile,
        request,
        deps: {
          ...deps,
          rollover: async () => ({
            kind: 'prepared' as const,
            successorId: 'conv_00000000-0000-4000-8000-000000000002',
            generation: prepared(),
          }),
        },
      }),
    } as Parameters<typeof createDirectSessionStore>[0]);
    const host = createDirectInProcessHost({
      sessions,
      defaultModel: model.ref,
      authorize: () => {},
      resolveWorkspace: () => workspace,
      // No automatic wake-up: the test chooses which completion is delivered before the rollover.
      autoDrainBackgroundNotifications: false,
    });
    cleanup.push(() => host.dispose().catch(() => undefined));
    return host;
  }

  const host = start();
  const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
  const watcher = follow(live);
  const submitted = await live.send({ type: 'submit', requestId: 'start', text: 'Start a helper' });
  expect(submitted).toMatchObject({ ok: true, kind: 'admitted' });
  await watcher.until((state) => state.status === 'idle' && rootRequests === 2);
  // A finishes and is delivered to a silent turn; B finishes afterwards and is still waiting at the rollover.
  children.A.release();
  const [deliveredId] = notices(await watcher.until((state) => notices(state).length === 1));
  const drained = await live.send({ type: 'drain_background_notifications', requestId: 'drain-a' });
  expect(drained).toMatchObject({ ok: true, kind: 'background_drain' });
  const delivered = await watcher.until(
    (state) =>
      (state.notifications?.deliveries.length ?? 0) === 1 &&
      rootRequests === 3 &&
      state.queueState === 'idle' &&
      state.activeTurnId === null,
  );
  expect(delivered.notifications!.deliveries.flatMap((delivery) => delivery.notificationIds)).toEqual([deliveredId]);
  children.B.release();
  const beforeRollover = await watcher.until((state) => notices(state).length === 2);
  const pendingId = notices(beforeRollover).find((id) => id !== deliveredId)!;
  expect(beforeRollover.notifications!.deliveries).toHaveLength(1);

  // The wake-up turn's settlement is published before Session releases that turn's admission, so a rollover sent at
  // that instant is refused as busy, as it would be for a TUI user. Re-send only while that refusal stands.
  let attempt = 0;
  let rolled = await live.send({ type: 'rollover', commandId: `roll-${attempt}` });
  const busy = (result: typeof rolled) =>
    !result.ok &&
    'receipt' in result &&
    result.receipt.outcome.kind === 'rejected' &&
    result.receipt.outcome.code === 'busy';
  await expect
    .poll(
      async () => {
        if (busy(rolled)) rolled = await live.send({ type: 'rollover', commandId: `roll-${++attempt}` });
        return busy(rolled);
      },
      { timeout: 5_000, interval: 10 },
    )
    .toBe(false);
  expect(rolled, JSON.stringify(rolled)).toMatchObject({ ok: true });
  const successor = await watcher.until(
    (state) => state.backingSessionId === 'conv_00000000-0000-4000-8000-000000000002',
  );
  // The live fold, a fresh attach and a cold reopen all drop the delivered completion with its predecessor turn,
  // and all keep the one still waiting for delivery.
  expect(notices(successor), 'live fold after rollover').toEqual([pendingId]);
  expect(successor.notifications?.deliveries ?? []).toEqual([]);
  const attached = await host.connect(principal, live.sessionId);
  expect(notices(attached.snapshot), 'fresh attach after rollover').toEqual([pendingId]);
  expect(attached.snapshot.backingSessionId).toBe(successor.backingSessionId);
  attached.close();
  live.close();
  await host.dispose();

  const reopened = await start().connect(principal, live.sessionId);
  expect(notices(reopened.snapshot), 'cold reopen after rollover').toEqual([pendingId]);
  expect(reopened.snapshot.backingSessionId).toBe(successor.backingSessionId);
  reopened.close();
});
