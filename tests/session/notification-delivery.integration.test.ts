import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ItemId, Model, ToolCallId } from '../../src/model/index.js';
import type { Tool } from '../../src/tools/index.js';
import { createDirectSessionStore } from '../../src/session/store.js';

it('delivers a real background completion without constructing a host projection', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-notification-owner-'));
  const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
  const child = Promise.withResolvers<void>();
  const deliveredToModel = Promise.withResolvers<void>();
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
        items: [{ type: 'user_message', id: 'child-input' as ItemId, content: [{ type: 'text', text: 'One child' }] }],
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
        await child.promise;
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'child-answer' as ItemId,
            content: [{ type: 'text', text: 'Exact child evidence' }],
          },
        };
      } else if (++rootRequests === 1) {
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
        const text = rootRequests === 2 ? 'The root is done' : 'Observed the completed child';
        if (rootRequests === 3) deliveredToModel.resolve();
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: `root-answer-${rootRequests}` as ItemId,
            content: [{ type: 'text', text }],
          },
        };
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const store = createDirectSessionStore({
    directory,
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile: { id: 'fixture', version: '1', digest: 'fixture' },
      request: { instructions: 'Root fixture', tools: [launch.spec] },
      deps: {
        models: { resolve: () => model, list: () => [model.ref, childModel] },
        tools: { get: (name) => (name === launch.spec.name ? launch : undefined), available: () => [launch] },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
        authorizeNested: (request) => ({
          request,
          workspace,
          tools: { get: () => undefined, available: () => [] },
          role: 'fixture',
          label: 'Child fixture',
        }),
      },
    }),
  });
  const session = await store.create(workspace, model.ref);
  try {
    session.enableBackgroundNotificationDelivery();
    session.enableBackgroundNotificationDelivery();
    const rootSettled = Promise.withResolvers<void>();
    const initial = session.capture((update) => {
      if (update.type === 'state' && update.state.terminal?.outcome === 'completed') rootSettled.resolve();
    });
    const admitted = await session.submit({
      clientRequestId: 'notify-fixture',
      content: [{ type: 'text', text: 'Start a helper' }],
    });
    expect(admitted.kind).toBe('started');
    await rootSettled.promise;
    initial.unsubscribe();
    expect(rootRequests).toBe(2);

    // Release the child with no observer at all. The provider, not an attachment,
    // tells the test when the silent completion turn actually runs.
    child.resolve();
    await deliveredToModel.promise;
    const capture = session.captureFrom(0, () => {});
    capture.unsubscribe();
    const facts = capture.replay.map(({ fact }) => fact);
    const finished = facts.find((fact) => fact.type === 'task_finished');
    const notices = facts.filter((fact) => fact.type === 'background_notice_enqueued');
    const deliveries = facts.filter((fact) => fact.type === 'background_notices_delivered');
    expect(finished?.result.kind).toBe('completed');
    expect(notices).toHaveLength(1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.notificationIds).toEqual([notices[0]?.notice.id]);
    const wake = facts.find((fact) => fact.type === 'turn_started' && fact.turnId === deliveries[0]?.turnId);
    expect(wake).toMatchObject({ type: 'turn_started', silent: true });
    expect(JSON.stringify(wake?.input)).toContain('Exact child evidence');
  } finally {
    child.resolve();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
