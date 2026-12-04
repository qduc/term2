import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Item, ItemId, Model, ModelRequest } from '../../../src/model/index.js';
import { DirectProjection } from '../../../src/protocol/projection.js';
import { createConversation, openConversation } from '../../../src/session/conversation.js';
import { createLog, openLog, readFactLines, readFacts } from '../../../src/session/log.js';
import type { Conversation, Turn } from '../../../src/session/types.js';
import { initialDirectState, reduceDirectFact } from '../../../src/session/state.js';

const fault = vi.hoisted(() => ({ mode: '' as '' | 'short' | 'zero' | 'fsync' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeSync(fd: number, buffer: Buffer, offset: number, length: number) {
      if (fault.mode === 'short') {
        fault.mode = 'zero';
        const endOfFirstLine = buffer.indexOf(0x0a, offset) + 1;
        return fs.writeSync(fd, buffer, offset, Math.min(length, endOfFirstLine - offset + 8));
      }
      if (fault.mode === 'zero') {
        fault.mode = '';
        return 0;
      }
      return fs.writeSync(fd, buffer, offset, length);
    },
    fsyncSync(fd: number) {
      if (fault.mode === 'fsync') {
        fault.mode = '';
        throw new Error('injected fsync failure');
      }
      return fs.fsyncSync(fd);
    },
  };
});

const modelRef = { provider: 'openai', model: 'fixture' };
const settings = { model: modelRef, instructions: 'Continue.', tools: [] };
const roots: string[] = [];
const conversations: Conversation[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  fault.mode = '';
  for (const conversation of conversations.splice(0)) await conversation.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const user = (id: string): Item => ({
  type: 'user_message',
  id: id as ItemId,
  content: [{ type: 'text', text: id }],
});
const edited = [
  { type: 'text' as const, text: 'Edited question' },
  { type: 'image' as const, mediaType: 'image/png', data: 'YWJj', detail: 'high' },
];
async function drain(turn: Turn) {
  for await (const event of turn.events) if (event.type === 'turn_ended') expect(event.result.kind).toBe('completed');
}
function fixture(secondRequest?: { ready(): void; release: Promise<void> }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'term2-edit-retry-'));
  roots.push(root);
  const requests: ModelRequest[] = [];
  const model: Model = {
    ref: modelRef,
    contextWindow: 100_000,
    catalogContextWindow: 100_000,
    async *stream(request) {
      requests.push(structuredClone(request));
      if (secondRequest && requests.length === 2) {
        secondRequest.ready();
        await secondRequest.release;
      }
      yield { type: 'text_delta', delta: 'answer' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const deps = { models: { resolve: () => model, list: () => [modelRef] } };
  const log = createLog(root, 'fixture');
  const projection = DirectProjection.forReplay({
    id: 'fixture',
    workspace: { root, access: 'read_write', target: 'local' },
    model: modelRef,
  });
  const observedLog = {
    ...log,
    append(facts: Parameters<typeof log.append>[0]) {
      const entries = log.append(facts);
      for (const entry of entries)
        projection.update({ type: 'fact', position: entry.seq, seq: entry.seq, at: entry.at, fact: entry.fact });
      return entries;
    },
  };
  const conversation = createConversation({
    ...deps,
    log: observedLog,
    meta: {
      id: 'fixture',
      workspace: root,
      model: modelRef,
      profile: { id: 'fixture', version: '1', digest: 'x' },
      appVersion: 'test',
    },
  });
  conversations.push(conversation);
  return { root, log, conversation, requests, deps, projection };
}

it('deduplicates and conflicts while the original edit awaits foreground settlement', async () => {
  const f = fixture();
  await drain(f.conversation.run({ ...settings, input: [user('first')] }));
  const request = {
    commandId: 'pending-edit',
    operation: { kind: 'edit_retry' as const, targetId: f.conversation.rewindTargets()[0]!.id, content: edited },
  };
  const gate = deferred();
  let settlements = 0;
  const original = f.conversation.command(request, settings, async () => {
    settlements++;
    await gate.promise;
  });
  try {
    const duplicate = await f.conversation.command(request, settings, async () => {
      settlements++;
    });
    expect(duplicate.result).toMatchObject({ kind: 'pending', replayed: true, receipt: { request } });
    expect(duplicate.started).toBeUndefined();
    const conflict = await f.conversation.command(
      { ...request, operation: { ...request.operation, content: [{ type: 'text', text: 'different' }] } },
      settings,
      async () => {
        settlements++;
      },
    );
    expect(conflict.result.kind).toBe('conflict');
    expect(settlements).toBe(1);
    expect(f.requests).toHaveLength(1);
    expect(readFacts(f.log.path).filter((fact) => fact.type === 'command_started')).toHaveLength(1);
    expect(readFacts(f.log.path).some((fact) => fact.type === 'history_replaced')).toBe(false);
  } finally {
    gate.resolve();
  }
  const result = await original;
  expect(result.result).toMatchObject({ kind: 'finished', replayed: false, receipt: { outcome: { kind: 'retried' } } });
  await drain(result.started!.turn);
  expect(f.requests).toHaveLength(2);
});

it('rejects an idle-only edit racing an active turn without cancelling it or changing history', async () => {
  const ready = deferred();
  const release = deferred();
  const f = fixture({ ready: () => ready.resolve(), release: release.promise });
  await drain(f.conversation.run({ ...settings, input: [user('first')] }));
  const targetId = f.conversation.rewindTargets()[0]!.id;
  const active = drain(f.conversation.run({ ...settings, input: [user('second')] }));
  await ready.promise;
  try {
    const result = await f.conversation.command(
      { commandId: 'busy-edit', admission: 'idle', operation: { kind: 'edit_retry', targetId, content: edited } },
      settings,
      async () => {
        throw new Error('Busy edit must not settle or cancel the foreground');
      },
    );
    expect(result.result).toMatchObject({ receipt: { outcome: { kind: 'rejected', code: 'busy' } } });
    expect(result.started).toBeUndefined();
    expect(f.conversation.acceptedHistory().filter((item) => item.type === 'user_message')).toEqual([
      user('first'),
      user('second'),
    ]);
  } finally {
    release.resolve();
    await active;
  }
  expect(f.requests).toHaveLength(2);
});

it('edits an earlier retained admission with images, retries once and replays the receipt', async () => {
  const f = fixture();
  await drain(f.conversation.run({ ...settings, input: [user('first')] }));
  const stale = f.conversation.rewindTargets()[0]!.id;
  await drain(f.conversation.run({ ...settings, input: [user('second')] }));
  const rejected = await f.conversation.command(
    { commandId: 'stale', operation: { kind: 'edit_retry', targetId: stale, content: edited } },
    settings,
    async () => {},
  );
  expect(rejected.result).toMatchObject({ receipt: { outcome: { kind: 'rejected', code: 'stale' } } });
  const targetId = f.conversation.rewindTargets()[0]!.id;
  const request = { commandId: 'edit', operation: { kind: 'edit_retry' as const, targetId, content: edited } };
  const result = await f.conversation.command(request, settings, async () => {});
  expect(result.result).toMatchObject({ kind: 'finished', replayed: false, receipt: { outcome: { kind: 'retried' } } });
  expect(result.started).toBeDefined();
  await drain(result.started!.turn);
  expect(f.requests.at(-1)!.input).toEqual([{ ...user('first'), content: edited }]);
  expect(f.conversation.acceptedHistory()[0]).toEqual({ ...user('first'), content: edited });
  const facts = readFacts(f.log.path);
  expect(facts.find((fact) => fact.type === 'command_started' && fact.commandId === 'edit')).toMatchObject({ request });
  const replacement = facts.find((fact) => fact.type === 'history_replaced' && fact.editedMessageId === 'first');
  expect(replacement).toMatchObject({ reason: 'retry_turn', history: [{ ...user('first'), content: edited }] });
  const liveMessages = structuredClone(f.projection.snapshot.messages);
  expect(liveMessages.find((message) => message.id === 'first')).toMatchObject({ role: 'user', content: edited });
  expect(liveMessages.some((message) => message.id === 'second')).toBe(false);
  // A pre-existing independent transcript observation must not mask the accepted edit.
  const workspace = { root: f.root, access: 'read_write' as const, target: 'local' };
  let state = initialDirectState('fixture', workspace, modelRef);
  for (const fact of facts) {
    if (fact === replacement)
      state = reduceDirectFact(state, {
        type: 'transcript_message',
        message: { id: 'first', role: 'user', content: [{ type: 'text', text: 'display observation' }] },
      });
    state = reduceDirectFact(state, fact);
  }
  expect(state.messages.find((message) => message.id === 'first')?.content).toEqual(edited);
  const repeated = await f.conversation.command(request, settings, async () => {});
  expect(repeated.result).toMatchObject({ kind: 'finished', replayed: true });
  expect(repeated.started).toBeUndefined();
  expect(
    (
      await f.conversation.command(
        { ...request, operation: { ...request.operation, content: [{ type: 'text', text: 'different' }] } },
        settings,
        async () => {},
      )
    ).result.kind,
  ).toBe('conflict');
  await f.conversation.close();
  const reopened = openConversation({ ...f.deps, log: openLog(f.log.path), facts: readFacts(f.log.path) });
  conversations.push(reopened);
  const replay = DirectProjection.forReplay({ id: 'fixture', workspace, model: modelRef });
  for (const entry of readFactLines(f.log.path))
    replay.update({ type: 'fact', position: entry.seq, seq: entry.seq, at: entry.at, fact: entry.fact });
  expect(replay.snapshot.messages).toEqual(liveMessages);
  expect(reopened.acceptedHistory()[0]).toEqual({ ...user('first'), content: edited });
  expect((await reopened.command(request, settings, async () => {})).result).toMatchObject({
    kind: 'finished',
    replayed: true,
  });
  expect(f.requests).toHaveLength(3);
});

it.each(['short', 'fsync'] as const)(
  'poisons the actual log after an edit %s failure and never replays the durable intent',
  async (mode) => {
    const f = fixture();
    await drain(f.conversation.run({ ...settings, input: [user('first')] }));
    await drain(f.conversation.run({ ...settings, input: [user('second')] }));
    const request = {
      commandId: 'failed-edit',
      operation: { kind: 'edit_retry' as const, targetId: f.conversation.rewindTargets()[0]!.id, content: edited },
    };
    await expect(
      f.conversation.command(request, settings, async () => {
        fault.mode = mode;
      }),
    ).rejects.toThrow('write failed');
    expect(fault.mode).toBe('');
    expect(f.log.unwritable()).toContain('write failed');
    expect(() => f.log.append([{ type: 'command_started', commandId: 'unused', request, revision: 'unused' }])).toThrow(
      'unusable after an earlier write failure',
    );
    const facts = readFacts(f.log.path);
    expect(facts.find((fact) => fact.type === 'command_started' && fact.commandId === request.commandId)).toMatchObject(
      {
        request,
      },
    );
    expect(facts.find((fact) => fact.type === 'history_replaced' && fact.editedMessageId === 'first')).toMatchObject({
      history: [{ ...user('first'), content: edited }],
    });
    expect(facts.some((fact) => fact.type === 'command_finished' && fact.commandId === request.commandId)).toBe(
      mode === 'fsync',
    );
    expect(f.requests).toHaveLength(2);
    await f.conversation.close();
    const reopened = openConversation({ ...f.deps, log: openLog(f.log.path), facts: readFacts(f.log.path) });
    conversations.push(reopened);
    const result = await reopened.command(request, settings, async () => {
      throw new Error('An accepted command must not execute again');
    });
    expect(result.result).toMatchObject({
      kind: 'finished',
      replayed: true,
      receipt: { request, outcome: { kind: mode === 'short' ? 'interrupted' : 'retried' } },
    });
    expect(result.started).toBeUndefined();
    expect(f.requests).toHaveLength(2);
    expect(reopened.acceptedHistory()[0]).toEqual({ ...user('first'), content: edited });
  },
);

it.each(['command_started', 'history_replaced', 'turn_started'] as const)(
  'recovers a durable %s prefix without replaying the edit or losing its receipt',
  async (prefix) => {
    const f = fixture();
    await drain(f.conversation.run({ ...settings, input: [user('first')] }));
    await drain(f.conversation.run({ ...settings, input: [user('second')] }));
    const request = {
      commandId: 'edit',
      operation: { kind: 'edit_retry' as const, targetId: f.conversation.rewindTargets()[0]!.id, content: edited },
    };
    const result = await f.conversation.command(request, settings, async () => {});
    await drain(result.started!.turn);
    const facts = readFacts(f.log.path);
    const start = facts.findIndex((fact) => fact.type === 'command_started' && fact.commandId === 'edit');
    const end =
      prefix === 'command_started' ? start : facts.findIndex((fact, index) => index > start && fact.type === prefix);
    expect(end).toBeGreaterThanOrEqual(start);
    const log = createLog(f.root, `prefix-${prefix}`);
    log.append(facts.slice(0, end + 1));
    log.close();
    // A killed multi-line append may leave an incomplete next line after any durable prefix.
    appendFileSync(log.path, '{"v":2');
    const recovered = openConversation({ ...f.deps, log: openLog(log.path), facts: readFacts(log.path) });
    conversations.push(recovered);
    const count = f.requests.length;
    const replayed = await recovered.command(request, settings, async () => {});
    expect(replayed.result).toMatchObject({
      kind: 'finished',
      replayed: true,
      receipt: { request, outcome: { kind: 'interrupted' } },
    });
    expect(replayed.started).toBeUndefined();
    expect(f.requests).toHaveLength(count);
    expect(recovered.acceptedHistory()[0]).toEqual(
      prefix === 'command_started' ? user('first') : { ...user('first'), content: edited },
    );
    expect(
      readFacts(log.path).find((fact) => fact.type === 'command_started' && fact.commandId === 'edit'),
    ).toMatchObject({ request });
  },
);
