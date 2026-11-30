import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ItemId, Model, ToolCallId } from '../../src/model/index.js';
import type { Tool } from '../../src/tools/index.js';
import { createDirectSessionStore } from '../../src/session/store.js';

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(['unobserved', 'paused queue', 'foreground cleanup'] as const)(
  'delivers a background completion without a host projection (%s)',
  async (scenario) => {
    const pausedQueue = scenario === 'paused queue';
    const heldCleanup = scenario === 'foreground cleanup';
    const cleanupInput = 'Hold finalization after the accepted terminal';
    const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-notification-owner-'));
    const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
    const child = deferredSignal();
    const failForeground = deferredSignal();
    const finishQueued = deferredSignal();
    const queuedInModel = deferredSignal();
    const deliveredToModel = deferredSignal();
    const inCleanup = deferredSignal();
    const finishCleanup = deferredSignal();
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
          if (pausedQueue && rootRequests === 3) {
            await failForeground.promise;
            throw new Error('Fixture foreground failed');
          }
          if (pausedQueue && rootRequests === 4) {
            queuedInModel.resolve();
            await finishQueued.promise;
          }
          const text =
            rootRequests === 2
              ? 'The root is done'
              : pausedQueue && rootRequests === 4
              ? 'Queued input is done'
              : 'Observed the completed child';
          if (rootRequests === (pausedQueue ? 5 : heldCleanup ? 4 : 3)) deliveredToModel.resolve();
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
          context: () => ({
            automaticMemory: async ({ text }) => {
              if (text === cleanupInput) {
                inCleanup.resolve();
                await finishCleanup.promise;
              }
              return undefined;
            },
          }),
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
      const rootSettled = deferredSignal();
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

      let queuedMessageId: string | undefined;
      let cleaningTurnId: string | undefined;
      if (pausedQueue) {
        const failed = deferredSignal();
        const notice = deferredSignal();
        const observer = session.capture((update) => {
          if (update.type !== 'fact') return;
          if (update.fact.type === 'queue_settled' && update.fact.outcome === 'failed') failed.resolve();
          if (update.fact.type === 'background_notice_enqueued') notice.resolve();
        });
        try {
          const foreground = await session.submit({
            clientRequestId: 'held-foreground',
            content: [{ type: 'text', text: 'A foreground request that will fail' }],
          });
          expect(foreground.kind).toBe('started');
          const queued = await session.submitWithDelivery({
            clientRequestId: 'queued-human-input',
            delivery: 'follow_up',
            content: [{ type: 'text', text: 'Queued input has priority' }],
          });
          expect(queued.kind).toBe('queued');
          if (queued.kind !== 'queued') throw new Error('Fixture did not queue the input');
          queuedMessageId = queued.messageId;
          failForeground.resolve();
          await failed.promise;
          child.resolve();
          await notice.promise;
          // Let the accepted-notice microtask run before inspecting or resuming.
          await new Promise<void>((resolve) => setImmediate(resolve));
          const paused = session.captureFrom(0, () => {});
          paused.unsubscribe();
          expect(paused.state.queue).toMatchObject({ pause: 'failure', pending: [queuedMessageId] });
          expect(paused.replay.some(({ fact }) => fact.type === 'background_notices_delivered')).toBe(false);
          expect(rootRequests).toBe(3);
        } finally {
          observer.unsubscribe();
        }
        await session.resumeQueue();
        await queuedInModel.promise;
        const running = session.captureFrom(0, () => {});
        running.unsubscribe();
        expect(running.state.queue.active?.messageId).toBe(queuedMessageId);
        expect(running.replay.some(({ fact }) => fact.type === 'background_notices_delivered')).toBe(false);
        finishQueued.resolve();
      } else if (heldCleanup) {
        const notice = deferredSignal();
        const observer = session.capture((update) => {
          if (update.type === 'fact' && update.fact.type === 'background_notice_enqueued') notice.resolve();
        });
        try {
          const foreground = await session.submit({
            clientRequestId: 'held-cleanup',
            content: [{ type: 'text', text: cleanupInput }],
          });
          if (foreground.kind !== 'started') throw new Error('Fixture did not start foreground');
          cleaningTurnId = foreground.turnId;
          // This real capability is awaited after the durable terminal, before
          // Conversation releases the iterator and Session settles the queue.
          await inCleanup.promise;
          child.resolve();
          await notice.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          const held = session.captureFrom(0, () => {});
          held.unsubscribe();
          expect(held.state.terminal).toMatchObject({ turnId: cleaningTurnId, outcome: 'completed' });
          expect(held.state.queue.active?.turnId).toBe(cleaningTurnId);
          expect(held.replay.some(({ fact }) => fact.type === 'background_notices_delivered')).toBe(false);
          expect(rootRequests).toBe(3);
        } finally {
          observer.unsubscribe();
          finishCleanup.resolve();
        }
      } else {
        // With no observer at all, the provider tells us when the silent turn runs.
        child.resolve();
      }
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
      expect(wake?.type === 'turn_started' && JSON.stringify(wake.input)).toContain('Exact child evidence');
      if (cleaningTurnId) {
        const terminal = facts.findIndex((fact) => fact.type === 'turn_ended' && fact.turnId === cleaningTurnId);
        const settled = facts.findIndex((fact) => fact.type === 'queue_settled' && fact.turnId === cleaningTurnId);
        expect(terminal).toBeGreaterThanOrEqual(0);
        expect(facts.indexOf(notices[0]!)).toBeGreaterThan(terminal);
        expect(settled).toBeGreaterThan(facts.indexOf(notices[0]!));
        expect(facts.indexOf(wake!)).toBeGreaterThan(settled);
      }
      if (queuedMessageId) {
        const queuedStart = facts.find((fact) => fact.type === 'queue_started' && fact.messageId === queuedMessageId);
        if (queuedStart?.type !== 'queue_started') throw new Error('Queued input did not start');
        const indices = [
          notices[0],
          facts.find((fact) => fact.type === 'queue_resumed'),
          queuedStart,
          facts.find((fact) => fact.type === 'turn_ended' && fact.turnId === queuedStart.turnId),
          facts.find((fact) => fact.type === 'queue_settled' && fact.turnId === queuedStart.turnId),
          wake,
        ].map((fact) => (fact ? facts.indexOf(fact) : -1));
        let previous = -1;
        for (const index of indices) {
          expect(index).toBeGreaterThan(previous);
          previous = index;
        }
      }
    } finally {
      child.resolve();
      failForeground.resolve();
      finishQueued.resolve();
      finishCleanup.resolve();
      await session.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
