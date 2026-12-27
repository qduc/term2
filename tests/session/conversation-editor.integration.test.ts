import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ExecutionId, TurnId } from '../../src/engine/index.js';
import type { Item, ItemId, Model, ModelRequest, ToolCallId } from '../../src/model/index.js';
import { historyToInput } from '../../src/model/provider-items.js';
import { openAICompatibleMessages } from '../../src/model/providers/openai-chat-completions-messages.js';
import { DirectProjection } from '../../src/protocol/projection.js';
import type { Fact } from '../../src/session/facts.js';
import { createLog, readFacts } from '../../src/session/log.js';
import { createDirectSessionStore, type DirectConversationRuntime } from '../../src/session/store.js';
import type { EditorSnapshot } from '../../src/shared/contracts/conversation-editor.js';
import { injectSkillIntoTurn } from '../../src/shared/types/user-turn.js';

const fault = vi.hoisted(() => ({ link: 'none' as 'none' | 'before' | 'after' }));
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return {
    ...fs,
    linkSync(from: string, to: string) {
      if (fault.link === 'before') throw new Error('interrupted before publication');
      fs.linkSync(from, to);
    },
    unlinkSync(file: string) {
      // As on process death immediately after publish, the private name survives.
      if (fault.link === 'after' && file.includes('pending-edit-')) throw new Error('interrupted after publication');
      fs.unlinkSync(file);
    },
  };
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  fault.link = 'none';
  for (const done of cleanup.splice(0).reverse()) await done();
});

const profile = { id: 'fixture', version: '1', digest: 'test' };
const binding = { client: 'owner', id: 'project' };
const turnId = 'turn-1' as TurnId;
const second = 'turn-2' as TurnId;
const image = { data: 'Zmlyc3Q=', mediaType: 'image/png' };
const user = (id: string, text: string): Item => ({
  type: 'user_message',
  id: id as ItemId,
  content: [{ type: 'text', text }],
});
const begin = (id: TurnId, input: Item): Extract<Fact, { type: 'turn_started' }> => ({
  type: 'turn_started',
  turnId: id,
  input: [input],
});
const end = (id: TurnId): Fact => ({ type: 'turn_ended', turnId: id, outcome: 'completed' });
const reply = (id: TurnId, text: string): Fact => ({
  type: 'item',
  turnId: id,
  item: { type: 'assistant_message', id: (id + '-answer') as ItemId, content: [{ type: 'text', text }] },
});
function tool(n: number, result: boolean, path = n + '.png'): Fact {
  const executionId = ('turn-1:exec:' + n) as ExecutionId;
  // Provider call ids can repeat. Execution identities and result item ids cannot.
  const callId = 'reused' as ToolCallId;
  const item: Item = result
    ? {
        type: 'tool_result',
        id: (executionId + ':result') as ItemId,
        callId,
        isError: n === 2,
        output: 'display copy ' + image.data,
        providerOutput: [
          { type: 'text', text: 'retained text ' + n },
          { type: 'image', image },
        ],
      }
    : { type: 'tool_call', id: 'reused' as ItemId, callId, toolName: 'read_file', input: { path } };
  return { type: 'item', turnId, executionId, item };
}

async function fixture(events: Fact[]) {
  const root = mkdtempSync(join(tmpdir(), 'term2-editor-'));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const workspace = { target: 'local' as const, root, access: 'read_write' as const };
  const directory = join(root, 'sessions');
  mkdirSync(directory);
  const id = 'conv_' + randomUUID();
  const requests: ModelRequest[] = [];
  const model: Model = {
    ref: { provider: 'fixture', model: 'edited' },
    contextWindow: 100_000,
    async *stream(request) {
      requests.push(structuredClone(request));
      yield { type: 'text_delta', delta: 'new answer' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const capabilities = {
    memory: {
      access: 'read' as const,
      tools: [],
      guidance: '',
      globalContext: '',
      facts: [],
      resolvePersonalContext: () => '',
    },
  };
  const deps: DirectConversationRuntime['deps'] = {
    models: { resolve: () => model, list: () => [model.ref] },
    tools: { get: () => undefined, available: () => [] },
    context: () => capabilities,
    toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
  };
  const request = { instructions: 'Fixture', tools: [] };
  const makeStore = () => {
    const store = createDirectSessionStore({
      directory,
      resolveWorkspace: () => workspace,
      createRuntime: () => ({
        appVersion: 'fixture',
        profile,
        request,
        deps: {
          ...deps,
          rollover: async () => ({
            kind: 'prepared',
            successorId: 'conv_' + randomUUID(),
            generation: {
              configuration: { model: model.ref },
              intent: { modelSelection: model.ref, reasoningEffort: 'default' },
              profile,
              request,
              deps,
              capabilities,
              install() {},
              dispose() {},
            },
          }),
        },
      }),
    });
    cleanup.push(() => store.close());
    return store;
  };
  const log = createLog(directory, id);
  log.append([
    {
      type: 'session_started',
      id,
      workspace: root,
      workspaceIdentity: workspace,
      binding,
      model: model.ref,
      profile,
      appVersion: 'test',
      assistantInstructions: { kind: 'custom', text: 'private instruction' },
    },
    ...events,
  ]);
  log.close();
  const store = makeStore();
  const source = await store.open(id, binding);
  const snapshot = await store.conversationEditor(id, { kind: 'snapshot' });
  expect(snapshot.kind).toBe('snapshot');
  return { id, store, makeStore, source, directory, path: log.path, requests, snapshot: snapshot as EditorSnapshot };
}

it('forks one of two same-id tool calls, reopens without the removed media, and sends only on demand', async () => {
  const f = await fixture([
    begin(turnId, user('u1', 'inspect')),
    tool(1, false),
    tool(2, false),
    tool(2, true),
    tool(1, true),
    reply(turnId, 'the analysis'),
    {
      type: 'model_response_completed',
      turnId,
      modelStep: 1,
      stopReason: 'end_turn',
      continuation: { previousResponseId: 'source-only' },
    },
    end(turnId),
    begin(second, user('u2', 'follow up')),
    reply(second, 'the rest'),
    end(second),
  ]);
  const original = readFileSync(f.path);
  const { revision, turns } = f.snapshot;
  expect(JSON.stringify(f.snapshot)).not.toMatch(/private instruction|Zmlyc3Q=/);
  const [a, b] = turns[0]!.blocks;
  if (a?.type !== 'tool' || b?.type !== 'tool') throw new Error('Expected two visible interactions');
  expect(a.parts[0]).toMatchObject({ text: 'retained text 1' });
  expect(b.parts[0]).toMatchObject({ text: 'retained text 2' });
  expect(a.parts[0]!.order).toBeGreaterThan(b.parts[1]!.order);
  const detail = (id: string) => f.store.conversationEditor(f.id, { kind: 'detail', revision, id });
  expect(await detail(b.id)).toMatchObject({ content: { text: expect.stringContaining('2.png') } });
  expect(await detail(b.parts[1]!.id)).toMatchObject({ content: { type: 'image', ...image } });
  expect(await detail('bogus')).toMatchObject({ kind: 'error', code: 'invalid' });
  const request = {
    kind: 'commit',
    revision,
    clientRequestId: randomUUID(),
    changes: [
      { kind: 'remove', id: a.id },
      { kind: 'remove', id: b.parts[1]!.id },
      { kind: 'edit', id: turns[0]!.id, text: 'corrected' },
    ],
  } as const;
  const result = await f.store.conversationEditor(f.id, request);
  if (result.kind !== 'committed') throw new Error(JSON.stringify(result));
  expect(await f.store.conversationEditor(f.id, request)).toEqual(result);
  expect(readFileSync(f.path)).toEqual(original);
  expect(f.source.acceptedHistory().filter((item) => item.type === 'tool_call')).toHaveLength(2);
  await f.store.close();
  const reboot = f.makeStore();
  await expect(reboot.open(result.sessionId, { ...binding, client: 'other' })).rejects.toThrow(/owner/);
  const child = await reboot.open(result.sessionId, binding);
  const meta = reboot.metadata(child.id);
  expect(meta).toMatchObject({ editedFrom: f.id, binding, assistantInstructions: { text: 'private instruction' } });
  expect(readFileSync(meta.logPath, 'utf8')).not.toMatch(/Zmlyc3Q=|retained text 1|1\.png|inspect|source-only/);
  const capture = child.captureFrom(0, () => {});
  capture.unsubscribe();
  const projection = DirectProjection.forReplay(capture.state);
  for (const event of capture.replay) projection.update(event);
  expect(projection.snapshot.tools).toMatchObject([{ isError: true, output: 'retained text 2' }]);
  expect(projection.snapshot.messages.map((m) => m.text)).toEqual([
    'corrected',
    'the analysis',
    'follow up',
    'the rest',
  ]);
  expect(capture.state.tools).toMatchObject([{ input: { path: '2.png' }, output: 'retained text 2' }]);
  expect(child.rewindTargets().map((target) => target.label)).toEqual(['corrected', 'follow up']);
  expect(f.requests).toHaveLength(0);
  const accepted = child.acceptedHistory();
  const next = await child.submit({ clientRequestId: 'next', content: [{ type: 'text', text: 'continue' }] });
  expect(next.kind).toBe('started');
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  expect(f.requests[0]!.input.slice(0, -1)).toEqual(accepted);
  expect(f.requests[0]!.previousResponseId).toBeFalsy();
  expect(readFileSync(f.path)).toEqual(original);
});

it('keeps execution identity when identical calls finish in reverse order', async () => {
  const f = await fixture([
    begin(turnId, user('ask', 'inspect')),
    tool(1, false, 'same.png'),
    tool(2, false, 'same.png'),
    tool(2, true),
    tool(1, true),
    end(turnId),
  ]);
  const [a, b] = f.snapshot.turns[0]!.blocks;
  expect(a).toMatchObject({ parts: [{ text: 'retained text 1' }, { type: 'image' }] });
  expect(b).toMatchObject({ parts: [{ text: 'retained text 2' }, { type: 'image' }] });
});

it('never reassigns provider reasoning to a later same-id call and still permits result trimming', async () => {
  const stamp = (step: number): Fact => ({
    type: 'item',
    turnId,
    item: {
      type: 'provider_opaque',
      id: ('opaque-' + step) as ItemId,
      provider: 'fixture',
      item: { reasoning_content: 'private reasoning ' + step, term2_turn_tool_call_ids: ['reused'] },
    },
  });
  const f = await fixture([
    begin(turnId, user('u1', 'inspect')),
    stamp(1),
    tool(1, false),
    tool(1, true),
    stamp(2),
    tool(2, false),
    tool(2, true),
    end(turnId),
  ]);
  expect(JSON.stringify(f.snapshot)).not.toContain('private reasoning');
  const block = f.snapshot.turns[0]!.blocks[0]!;
  if (block.type !== 'tool') throw new Error('Expected first tool');
  expect(block.removalBlocked).toBeTruthy();
  const remove = (id: string) =>
    f.store.conversationEditor(f.id, {
      kind: 'commit',
      clientRequestId: randomUUID(),
      revision: f.snapshot.revision,
      changes: [{ kind: 'remove', id }],
    });
  expect(await remove(block.id)).toMatchObject({ kind: 'error', code: 'invalid', id: block.id });
  expect((await f.store.list()).sessions).toHaveLength(1);
  const child = await remove(block.parts[1]!.id);
  if (child.kind !== 'committed') throw new Error(JSON.stringify(child));
  const session = await f.store.open(child.sessionId, binding);
  const messages = openAICompatibleMessages(historyToInput(session.acceptedHistory(), 'fixture'), 'fixture');
  expect(messages.filter((message) => message.tool_calls).map((message) => message.reasoning_content)).toEqual([
    'private reasoning 1',
    'private reasoning 2',
  ]);
  expect(JSON.stringify(messages).split(image.data)).toHaveLength(2);
});

it('edits only active history after rotation, then retry and rewind cannot bring back dropped context', async () => {
  const f = await fixture([begin(turnId, user('before', 'before rotation')), reply(turnId, 'old answer'), end(turnId)]);
  const rotation = await f.source.command({ commandId: 'rotate', operation: { kind: 'rollover' } });
  expect(rotation).toMatchObject({ receipt: { outcome: { kind: 'rolled_over' } } });
  const snapshot = async (id: string) => {
    const result = await vi.waitFor(async () => {
      const current = await f.store.conversationEditor(id, { kind: 'snapshot' });
      if (current.kind === 'error' && current.code === 'busy') throw new Error('Still settling');
      return current;
    });
    if (result.kind !== 'snapshot') throw new Error(JSON.stringify(result));
    return result;
  };
  for (const text of ['after rotation', 'drop me', 'keep me']) {
    await f.source.submit({ clientRequestId: text, content: [{ type: 'text', text }] });
    await snapshot(f.id);
  }
  const next = await snapshot(f.id);
  const active = next.turns.filter((turn) => !turn.readOnly);
  expect(active.map((turn) => turn.text)).toEqual(['after rotation', 'drop me', 'keep me']);
  const result = await f.store.conversationEditor(f.id, {
    kind: 'commit',
    revision: next.revision,
    clientRequestId: randomUUID(),
    changes: [{ kind: 'remove', id: active[1]!.id }],
  });
  if (result.kind !== 'committed') throw new Error(JSON.stringify(result));
  const child = await f.store.open(result.sessionId, binding);
  expect(f.requests).toHaveLength(3);
  expect(child.rewindTargets().map((target) => target.label)).toEqual(['after rotation', 'keep me']);
  const retry = await child.command({
    commandId: 'retry',
    operation: {
      kind: 'edit_retry',
      targetId: child.rewindTargets()[1]!.id,
      content: [{ type: 'text', text: 'ordinary edit' }],
    },
  });
  expect(retry).toMatchObject({ receipt: { outcome: { kind: 'retried' } } });
  const retried = await snapshot(child.id);
  expect(retried.turns.map((t) => t.text)).toEqual(['after rotation', 'ordinary edit']);
  expect(JSON.stringify(f.requests.at(-1)!.input)).not.toMatch(/drop me|before rotation|keep me/);
  const rewind = await child.command({
    commandId: 'rewind',
    operation: { kind: 'rewind', targetId: child.rewindTargets()[1]!.id },
  });
  expect(rewind).toMatchObject({ receipt: { outcome: { kind: 'rewound' } } });
  await f.store.close();
  const reopened = await f.makeStore().open(child.id, binding);
  expect(reopened.rewindTargets().map((target) => target.label)).toEqual(['after rotation']);
  expect(JSON.stringify(reopened.acceptedHistory())).not.toMatch(/drop me|before rotation|keep me|ordinary edit/);
});

it('recovers the same child across a failed link, a lost acknowledgement and a changed source', async () => {
  const f = await fixture([begin(turnId, user('first', 'drop')), reply(turnId, 'answer'), end(turnId)]);
  const request = {
    kind: 'commit',
    revision: f.snapshot.revision,
    clientRequestId: randomUUID(),
    changes: [{ kind: 'remove', id: f.snapshot.turns[0]!.id }],
  } as const;
  const lookup = { kind: 'lookup', clientRequestId: request.clientRequestId } as const;
  fault.link = 'before';
  await expect(f.store.conversationEditor(f.id, request)).rejects.toThrow('before publication');
  expect(await f.store.conversationEditor(f.id, lookup)).toEqual({ kind: 'missing' });
  expect((await f.store.list()).sessions).toHaveLength(1);
  fault.link = 'after';
  await expect(f.store.conversationEditor(f.id, request)).rejects.toThrow('after publication');
  expect(readdirSync(join(f.directory, 'conv_locks')).some((name) => name.startsWith('pending-edit-'))).toBe(true);
  fault.link = 'none';
  await f.store.close();
  const reboot = f.makeStore();
  const parent = await reboot.open(f.id, binding);
  await parent.submit({ clientRequestId: 'source advances', content: [{ type: 'text', text: 'another turn' }] });
  const result = await reboot.conversationEditor(f.id, lookup);
  if (result.kind !== 'committed') throw new Error(JSON.stringify(result));
  expect(await reboot.conversationEditor(f.id, request)).toEqual(result);
  expect(
    await reboot.conversationEditor(f.id, {
      ...request,
      changes: [{ kind: 'edit', id: request.changes[0].id, text: 'different' }],
    }),
  ).toMatchObject({ kind: 'error', code: 'conflict' });
  expect((await reboot.list()).sessions).toHaveLength(2);
  expect(readdirSync(join(f.directory, 'conv_locks')).some((name) => name.startsWith('pending-edit-'))).toBe(false);
  const child = await reboot.open(result.sessionId, binding);
  expect(child.acceptedHistory()).toEqual([]);
  expect(readFacts(reboot.metadata(child.id).logPath)).toHaveLength(1);
});

it('preserves a checkpoint and skill, refuses forged changes and re-edits the fork without reviving old data', async () => {
  const history = user('old', 'archived');
  const skill = injectSkillIntoTurn({
    text: 'prompt',
    skill: { name: 'notes', body: '# Notes\nprivate skill body', description: '' },
  });
  const checkpoint: Item = { type: 'summary', id: 's' as ItemId, replaces: [history.id], text: 'hidden checkpoint' };
  const f = await fixture([
    begin(turnId, history),
    reply(turnId, 'old answer'),
    end(turnId),
    { type: 'history_replaced', reason: 'compaction', history: [checkpoint], retainTranscript: true },
    {
      ...begin(second, {
        type: 'user_message',
        id: 'ask' as ItemId,
        content: [
          { type: 'text', text: skill.text },
          { type: 'image', ...image },
          { type: 'image', ...image },
        ],
      }),
      persistentNotice: 'Prior turn was cancelled',
    },
    { type: 'item', display: false, turnId: second, item: user('hidden', 'private input') },
    reply(second, 'kept reply'),
    end(second),
  ]);
  const [past, active] = f.snapshot.turns;
  expect(past!.readOnly).toBeTruthy();
  expect(active).toMatchObject({ text: 'prompt', skill: 'Notes' });
  expect(JSON.stringify(f.snapshot)).not.toMatch(/hidden checkpoint|private input|private skill body/);
  const commit = { kind: 'commit', revision: f.snapshot.revision, clientRequestId: randomUUID() } as const;
  for (const id of ['s', 'hidden', past!.id, 'unknown']) {
    expect(await f.store.conversationEditor(f.id, { ...commit, changes: [{ kind: 'remove', id }] })).toMatchObject({
      kind: 'error',
      code: 'invalid',
    });
  }
  expect((await f.store.list()).sessions).toHaveLength(1);
  const fork = await f.store.conversationEditor(f.id, {
    ...commit,
    changes: [
      { kind: 'edit', id: active!.id, text: 'corrected' },
      { kind: 'remove', id: active!.images[0]!.id },
    ],
  });
  if (fork.kind !== 'committed') throw new Error(JSON.stringify(fork));
  const child = await f.store.open(fork.sessionId, binding);
  const snapshot = await f.store.conversationEditor(child.id, { kind: 'snapshot' });
  if (snapshot.kind !== 'snapshot') throw new Error(JSON.stringify(snapshot));
  expect(snapshot.turns).toHaveLength(1);
  expect(JSON.stringify(snapshot)).not.toMatch(/private skill body|Prior turn was cancelled/);
  expect(JSON.stringify(child.acceptedHistory())).toContain('Prior turn was cancelled');
  expect(snapshot.turns[0]).toMatchObject({ text: 'corrected', skill: 'Notes', blocks: [{ text: 'kept reply' }] });
  expect(snapshot.turns[0]!.images).toHaveLength(1);
  expect(child.acceptedHistory()[0]).toEqual(checkpoint);
  expect(JSON.stringify(child.acceptedHistory())).toContain('private skill body');
  expect(child.rewindTargets()).toHaveLength(1);
  const again = await f.store.conversationEditor(child.id, {
    ...commit,
    revision: snapshot.revision,
    changes: [{ kind: 'remove', id: snapshot.turns[0]!.images[0]!.id }],
  });
  if (again.kind !== 'committed') throw new Error(JSON.stringify(again));
  const last = await f.store.open(again.sessionId, binding);
  expect(f.store.metadata(last.id).editedFrom).toBe(child.id);
  expect(JSON.stringify(last.acceptedHistory())).not.toMatch(/Zmlyc3Q=|archived|old answer/);
  expect(f.requests).toEqual([]);
});

it.each(['turn-2', 'u2'])(
  'keeps personal context with its admission (%s) and withdraws it when disabled',
  async (admissionId) => {
    const f = await fixture([
      begin(turnId, user('u1', 'first')),
      end(turnId),
      begin(second, user('u2', 'second')),
      { type: 'memory_personal_snapshot', admissionId, snapshot: 'old preference' },
      end(second),
    ]);
    let current = f.source;
    for (const action of ['edit', 'remove'] as const) {
      const snapshot = await f.store.conversationEditor(current.id, { kind: 'snapshot' });
      if (snapshot.kind !== 'snapshot') throw new Error(JSON.stringify(snapshot));
      expect(JSON.stringify(snapshot)).not.toContain('old preference');
      const id = snapshot.turns[0]!.id;
      const fork = await f.store.conversationEditor(current.id, {
        kind: 'commit',
        revision: snapshot.revision,
        clientRequestId: randomUUID(),
        changes: [action === 'edit' ? { kind: action, id, text: 'corrected' } : { kind: action, id }],
      });
      if (fork.kind !== 'committed') throw new Error(JSON.stringify(fork));
      current = await f.store.open(fork.sessionId, binding);
      expect(JSON.stringify(current.acceptedHistory())).toContain('old preference');
    }
    expect(current.rewindTargets().map((t) => t.label)).toEqual(['second']);
    await current.submit({ clientRequestId: 'new', content: [{ type: 'text', text: 'continue' }] });
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    const context = f.requests[0]!.input.filter((item) => item.id.startsWith('personal-memory:'));
    expect(context).toHaveLength(2);
    expect(JSON.stringify(context[1])).toContain('earlier automatic snapshots are withdrawn');
  },
);

it('preserves instructions attached to a user input when the child retries that turn', async () => {
  const question = user('u1', 'question');
  const context: Item = {
    type: 'summary',
    id: 'refresh' as ItemId,
    text: 'private updated instructions',
    replaces: [],
  };
  const f = await fixture([
    { ...begin(turnId, question), input: [question, context] },
    reply(turnId, 'answer'),
    end(turnId),
  ]);
  expect(JSON.stringify(f.snapshot)).not.toContain('private updated instructions');
  const fork = await f.store.conversationEditor(f.id, {
    kind: 'commit',
    revision: f.snapshot.revision,
    clientRequestId: randomUUID(),
    changes: [{ kind: 'edit', id: f.snapshot.turns[0]!.id, text: 'corrected' }],
  });
  if (fork.kind !== 'committed') throw new Error(JSON.stringify(fork));
  const child = await f.store.open(fork.sessionId, binding);
  const retry = await child.command({ commandId: 'retry', operation: { kind: 'retry', target: 'turn' } });
  expect(retry).toMatchObject({ receipt: { outcome: { kind: 'retried' } } });
  await vi.waitFor(() => expect(f.requests).toHaveLength(1));
  expect(f.requests[0]!.input).toEqual([user('u1', 'corrected'), context]);
});

it('never absorbs a hidden admission or a display observation into a neighboring turn', async () => {
  const f = await fixture([
    begin(turnId, user('ask', 'visible')),
    reply(turnId, 'first reply'),
    end(turnId),
    { ...begin(second, user('private', 'protected context')), display: false },
    {
      type: 'transcript_message',
      turnId: second,
      message: {
        role: 'user',
        id: 'private',
        content: [{ type: 'text', text: 'Public observation' }],
      },
    },
    { ...reply(second, 'protected reply'), display: false } as Fact,
    end(second),
  ]);
  const [active, observed] = f.snapshot.turns;
  expect(active).toMatchObject({ text: 'visible' });
  expect(observed).toMatchObject({ text: 'Public observation', readOnly: expect.any(String) });
  expect(JSON.stringify(f.snapshot)).not.toMatch(/protected context|protected reply/);
  const commit = { kind: 'commit', revision: f.snapshot.revision, clientRequestId: randomUUID() } as const;
  const edited = await f.store.conversationEditor(f.id, {
    ...commit,
    changes: [{ kind: 'edit', id: active!.id, text: 'corrected' }],
  });
  if (edited.kind !== 'committed') throw new Error(JSON.stringify(edited));
  const child = await f.store.open(edited.sessionId, binding);
  const next = await f.store.conversationEditor(child.id, { kind: 'snapshot' });
  if (next.kind !== 'snapshot') throw new Error(JSON.stringify(next));
  expect(next.turns).toHaveLength(1);
  expect(JSON.stringify(next)).not.toMatch(/protected context|protected reply|Public observation/);
  expect(next.protectedThrough).toBeGreaterThan(next.turns[0]!.order);
  const removed = await f.store.conversationEditor(child.id, {
    ...commit,
    revision: next.revision,
    changes: [{ kind: 'remove', id: next.turns[0]!.id }],
  });
  if (removed.kind !== 'committed') throw new Error(JSON.stringify(removed));
  const last = await f.store.open(removed.sessionId, binding);
  expect(last.acceptedHistory()).toEqual(f.source.acceptedHistory().slice(2));
  expect(last.rewindTargets()).toHaveLength(0);
  expect(f.requests).toHaveLength(0);
});

it('retains the call and a nonempty result when removing every result part', async () => {
  const f = await fixture([begin(turnId, user('ask', 'inspect')), tool(2, false), tool(2, true), end(turnId)]);
  const block = f.snapshot.turns[0]!.blocks[0]!;
  if (block.type !== 'tool') throw new Error('Expected tool');
  const result = await f.store.conversationEditor(f.id, {
    kind: 'commit',
    revision: f.snapshot.revision,
    clientRequestId: randomUUID(),
    changes: block.parts.map((part) => ({ kind: 'remove', id: part.id })),
  });
  if (result.kind !== 'committed') throw new Error(JSON.stringify(result));
  const child = await f.store.open(result.sessionId, binding);
  expect(child.acceptedHistory().slice(-2)).toMatchObject([
    { type: 'tool_call', callId: 'reused' },
    { type: 'tool_result', callId: 'reused', output: '[Result content removed]', isError: true },
  ]);
  expect(child.acceptedHistory().at(-1)).not.toHaveProperty('providerOutput');
});
