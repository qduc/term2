import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import type { WireEventBatch } from '../../src/host/in-process-direct-queue.js';
import type { ItemId, Model } from '../../src/model/index.js';
import { createDirectSessionStore } from '../../src/session/store.js';

it.each([
  { via: 'local', end: 'close', drains: true },
  { via: 'local', end: 'revoke', drains: false },
  { via: 'local', end: 'close then revoke', drains: false },
  { via: 'local', end: 'revoke then close', drains: false },
  { via: 'local', end: 'cleanup failure', drains: false },
  { via: 'assertion', end: 'close', drains: false },
  { via: 'assertion', end: 'revoke', drains: false },
] as const)('retains accepted backlog only for trusted local close ($via, $end)', async ({ via, end, drains }) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-close-prefix-'));
  const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
  const principal = { userId: 'fixture', via };
  let reachedCleanup!: () => void;
  let releaseCleanup!: () => void;
  const cleaning = new Promise<void>((resolve) => {
    reachedCleanup = resolve;
  });
  const allowCleanup = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  const model: Model = {
    ref: { provider: 'fixture', model: 'fixture' },
    contextWindow: 100_000,
    async *stream() {
      yield {
        type: 'item',
        item: {
          type: 'assistant_message',
          id: 'accepted-close-answer' as ItemId,
          content: [{ type: 'text', text: 'Keep this accepted answer' }],
        },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const sessions = createDirectSessionStore({
    directory,
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile: { id: 'fixture', version: '1', digest: 'fixture' },
      request: { instructions: 'Fixture', tools: [] },
      async dispose() {
        reachedCleanup();
        if (end === 'cleanup failure') throw new Error('Fixture runtime cleanup failed');
        if (end === 'close then revoke' || end === 'revoke then close') await allowCleanup;
      },
      deps: {
        models: { resolve: () => model, list: () => [model.ref] },
        tools: { get: () => undefined, available: () => [] },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
      },
    }),
  });
  const host = createDirectInProcessHost({
    sessions,
    defaultModel: model.ref,
    authorize: () => {},
    resolveWorkspace: () => workspace,
  });
  try {
    const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
    const initialSeq = live.snapshot.seq!;
    const replay = await host.connect(principal, live.sessionId, initialSeq);
    const send = await live.send({ type: 'submit', requestId: 'close-prefix', text: 'Run once' });
    if (!send.ok || send.kind !== 'admitted' || send.admission.kind !== 'started') {
      throw new Error(`Expected admitted turn: ${JSON.stringify(send)}`);
    }
    const turnId = send.admission.turnId;
    // The queue's acknowledgments advance when the host publishes batches, even
    // though neither slow reader has started consuming them.
    const terminalSeq = await live.acks!.awaitSettled({ turnId, timeoutMs: 2_000 });
    expect(terminalSeq).toBeGreaterThan(initialSeq);
    const close = () => host.closeSession!(principal, live.sessionId);
    const revoke = () => host.closeWorkspaceSessions!(directory);
    if (end === 'close') await close();
    else if (end === 'revoke') expect(await revoke()).toBe(1);
    else if (end === 'cleanup failure') await expect(close()).rejects.toThrow('Fixture runtime cleanup failed');
    else {
      const first = end === 'close then revoke' ? close() : revoke();
      await cleaning;
      const second = end === 'close then revoke' ? revoke() : close();
      releaseCleanup();
      await Promise.all([first, second]);
    }

    for (const connection of [live, replay]) {
      const received: WireEventBatch[] = [];
      for await (const batch of connection.batches!()) received.push(batch);
      const accepted = received.filter(({ kind }) => kind === 'accepted');
      if (!drains) {
        expect(accepted).toEqual([]);
        continue;
      }
      expect(accepted.filter(({ seq }) => seq! <= terminalSeq).map(({ seq }) => seq)).toEqual(
        Array.from({ length: terminalSeq - initialSeq }, (_, offset) => initialSeq + offset + 1),
      );
      expect(accepted.flatMap(({ events }) => events)).toContainEqual(
        expect.objectContaining({
          type: 'turn_ended',
          turnId,
          payload: expect.objectContaining({ outcome: 'completed', finalText: 'Keep this accepted answer' }),
        }),
      );
      expect(received.at(-1)?.events.at(-1)).toMatchObject({
        type: 'snapshot',
        payload: { snapshot: { status: 'closed' } },
      });
    }
  } finally {
    releaseCleanup();
    await host.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
