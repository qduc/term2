import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { afterEach, expect, it } from 'vitest';
import { createDirectInProcessHost } from '../../../src/host/in-process-direct.js';
import { createDirectServerHost, createServerAuthentication } from '../../../src/host/server.js';
import { createGatewayAssertion, MemoryReplayLedger } from '../../../src/host/server-auth.js';
import type { AssertionPurpose } from '../../../src/host/server-contracts.js';
import type { PendingInteractionEntry } from '../../../src/host/server-sse.js';
import type { ItemId, Model, ToolCallId } from '../../../src/model/index.js';
import type { WireSnapshot } from '../../../src/protocol/wire.js';
import { readFacts } from '../../../src/session/log.js';
import { createDirectSessionStore } from '../../../src/session/store.js';
import type { AgentDetail, AgentViewFrame } from '../../../src/shared/contracts/remote-agent.js';
import type { Tool } from '../../../src/tools/index.js';

type View = AgentViewFrame<
  WireSnapshot,
  PendingInteractionEntry | { state: 'unavailable'; turnId: string; requestId: string } | null
>;
const prompt = 'Check the reports for December';
const answer = 'The report is ready.';
const argument = 'PRIVATE_INPUT_CANARY';
const output = 'PRIVATE_OUTPUT_CANARY' + '🌲abc'.repeat(14_000);
const reasoning = 'PRIVATE_REASONING_CANARY';
const operation = { target: 'publish-december' };
const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

// Exercise the browser's signed gateway boundary, including disconnects. The only fixtures
// behind the real persisted Session are the provider and two tools with observable effects.
async function gateway(mode: 'approval' | 'question' | 'redacted' | 'oversized' | 'failure' | 'rewind') {
  const question = mode === 'question' || mode === 'redacted';
  const reply = mode === 'rewind' ? answer + '🌲'.repeat(17_000) : answer;
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-view-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, target: 'local' as const, access: 'read_write' as const };
  const directory = path.join(root, 'sessions');
  const effects: unknown[] = [];
  let release!: () => void;
  const waitForDetach = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read: Tool = {
    spec: { name: 'read_report', description: 'Read report', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute() {
      await waitForDetach;
      return { output, isError: false };
    },
  };
  const action: Tool = {
    spec: {
      name: question ? 'ask_user' : 'publish',
      description: 'Next step',
      inputSchema: { type: 'object' },
    },
    parse: (input) => input,
    approval: () => (question ? { kind: 'none' } : { kind: 'ask', summary: 'Publish report', grants: [] }),
    async execute(input, context) {
      if (question) {
        const decision = await context.interact!({
          kind: 'question',
          toolName: 'ask_user',
          input,
          summary: 'Select report',
        });
        effects.push(decision.kind === 'answer' ? decision.answer : decision.kind);
      } else effects.push(input);
      return { output: 'PRIVATE_EFFECT_CANARY', isError: false };
    },
  };
  const tools = [read, action];
  const nextInput = question
    ? {
        questions: [
          { question: 'Month?', options: [{ label: 'December' }, { label: 'January' }] },
          mode === 'redacted'
            ? { question: 'Which file?', options: [{ label: '/work/old' }, { label: '/work/current' }] }
            : { question: 'Title?' },
        ],
      }
    : mode === 'oversized'
    ? { target: 'PRIVATE_OVERSIZED_CANARY' + 'x'.repeat(20_000) }
    : operation;
  let step = 0;
  const model: Model = {
    ref: { provider: 'fixture', model: 'remote' },
    contextWindow: 100_000,
    async *stream() {
      if (mode === 'failure') throw new Error('PRIVATE_PROVIDER_CANARY');
      const index = step++;
      const tool = mode === 'approval' ? tools[index] : index === 0 && mode !== 'rewind' ? action : undefined;
      if (tool === read) yield { type: 'item', item: { type: 'reasoning', id: 'plan' as ItemId, summary: reasoning } };
      if (tool === read)
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: 'intermediate' as ItemId,
            content: [{ type: 'text', text: 'PRIVATE_INTERMEDIATE_CANARY' }],
          },
        };
      yield {
        type: 'item',
        item: tool
          ? {
              type: 'tool_call',
              id: `item-${index}` as ItemId,
              callId: `call-${index}` as ToolCallId,
              toolName: tool.spec.name,
              input: tool === read ? { argument } : nextInput,
            }
          : { type: 'assistant_message', id: 'reply' as ItemId, content: [{ type: 'text', text: reply }] },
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
      request: { instructions: 'Fixture', tools: tools.map((tool) => tool.spec) },
      deps: {
        models: { resolve: () => model, list: () => [model.ref] },
        tools: { get: (name) => tools.find((tool) => tool.spec.name === name), available: () => tools },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
      },
    }),
  });
  const host = createDirectInProcessHost({
    sessions,
    defaultModel: model.ref,
    resolveWorkspace: () => workspace,
    closeUnattached: () => true,
    authorize(principal) {
      if (principal.userId !== 'owner') throw Object.assign(new Error('Denied'), { code: 'workspace_owner_mismatch' });
    },
  });
  const { id: sessionId } = await sessions.create(workspace, model.ref, { client: 'owner', id: 'workspace' });
  const facts = () => readFacts(path.join(directory, sessionId + '.jsonl'));
  const socketPath = path.join(root, 'gateway.sock');
  const replayLedger = new MemoryReplayLedger();
  const identity = { issuer: 'fixture', audience: 'gateway' };
  const transport = createDirectServerHost(
    { host, localOwnerUserId: 'owner' },
    {
      transport: { socketPath },
      authentication: createServerAuthentication({ ...identity, publicKeys: { test: keys.publicKey }, replayLedger }),
    },
  );
  cleanup.push(async () => {
    release();
    await transport.stop();
    await host.dispose();
    replayLedger.close();
  });
  await transport.start();

  function request(
    purpose: AssertionPurpose,
    suffix: string,
    body?: unknown,
    headers: http.OutgoingHttpHeaders = {},
    subject = 'owner',
  ) {
    const token = createGatewayAssertion({
      ...identity,
      privateKey: keys.privateKey,
      kid: 'test',
      subject,
      purpose,
      sessionId,
    });
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method: encoded ? 'POST' : 'GET',
          path: `/private/agent/v1/sessions/${sessionId}/${suffix}`,
          signal: AbortSignal.timeout(5000),
          headers: {
            'x-term2-assertion': token,
            ...headers,
            ...(encoded ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) } : {}),
          },
        },
        resolve,
      );
      req.on('error', reject);
      req.end(encoded);
    });
  }
  async function post(purpose: AssertionPurpose, suffix: string, body: unknown, expected = 202) {
    const response = await request(purpose, suffix, body);
    const result = await json(response);
    expect(response.statusCode, JSON.stringify(result)).toBe(expected);
    return result;
  }
  const events = (query: string, headers?: http.OutgoingHttpHeaders, subject?: string) =>
    request('events_connect', 'events?format=' + query, undefined, headers, subject);
  async function observe() {
    const response = await events('agent-view-v1');
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-term2-event-format']).toBe('agent-view-v1');
    expect(response.headers['x-term2-replay']).toBe('unavailable');
    const reader = frames<View>(response);
    const received: View[] = [];
    async function until(matches: (frame: View) => boolean) {
      for (;;) {
        const { value, done } = await reader.next();
        if (done) throw new Error('Observation closed before the expected update');
        expect(value).toMatchObject({
          sessionId,
          format: 'agent-view-v1',
          kind: received.length ? 'update' : 'snapshot',
        });
        expect(JSON.stringify(value)).not.toContain('PRIVATE_');
        received.push(value);
        if (matches(value)) return value;
      }
    }
    const snapshot = await until(() => true);
    return {
      snapshot,
      received,
      until,
      async close() {
        response.destroy();
        await expect.poll(() => host.connectionCount!(sessionId)).toBe(0);
      },
    };
  }
  async function detail(ref: string, offset = 0) {
    const response = await events(`agent-detail-v1&ref=${ref}&offset=${offset}`);
    expect(response.statusCode).toBe(200);
    const reader = frames<{ detail: AgentDetail | null }>(response);
    const { value, done } = await reader.next();
    if (done) throw new Error('No detail frame');
    expect(value).toMatchObject({ format: 'agent-detail-v1', sessionId, ref, offset });
    expect((await reader.next()).done).toBe(true);
    return value.detail;
  }
  return {
    observe,
    detail,
    events,
    post,
    rewindTargets: async () => json(await request('session_rewind_targets', 'rewind-targets')),
    release,
    facts,
    effects,
    submit: () => post('message_submit', 'messages', { text: prompt, clientRequestId: 'request-one' }),
  };
}

async function* frames<T>(response: http.IncomingMessage): AsyncGenerator<T, void> {
  response.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of response) {
    buffer += chunk;
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop()!;
    for (const block of blocks) {
      if (block.startsWith(':')) continue;
      if (response.headers['x-term2-replay'] === 'unavailable') expect(block).not.toMatch(/^id:/m);
      const data = block.split('\n').find((line) => line.startsWith('data:'));
      if (!data) throw new Error('Missing event data');
      yield JSON.parse(data.slice(5));
    }
  }
}

it('continues without a viewer, restores the outstanding approval and pages local output only by explicit request', async () => {
  const api = await gateway('approval');
  const first = await api.observe();
  expect(first.snapshot.decision).toBeNull();
  expect(await api.submit()).toMatchObject({ accepted: true, replayed: false });
  const started = await first.until((frame) => Boolean(frame.state?.activeTurnId));
  const turnId = started.state!.activeTurnId!;
  expect(started.state?.admissions).toContainEqual(expect.objectContaining({ clientRequestId: 'request-one', turnId }));
  await first.close();
  api.release();
  await expect.poll(() => api.facts().some((fact) => fact.type === 'interaction_opened')).toBe(true);

  const second = await api.observe();
  const { decision, activity } = second.snapshot;
  expect(activity).toMatchObject({ turnId, completed: 1, pending: 1 });
  expect(decision).toMatchObject({
    state: 'pending',
    turnId,
    interaction: {
      kind: 'tool_approval',
      revision: 1,
      descriptor: { toolName: 'publish', argumentsText: JSON.stringify(operation) },
      choices: expect.arrayContaining([
        expect.objectContaining({ id: 'approve' }),
        expect.objectContaining({ id: 'reject' }),
      ]),
    },
  });
  if (decision?.state !== 'pending') throw new Error('Missing approval');
  const { interactionId, revision } = decision.interaction;
  const approve = (rev: number, status: number) =>
    api.post('interaction_resolve', `interactions/${interactionId}`, { revision: rev, answer: 'approve' }, status);
  expect(await api.submit()).toMatchObject({ replayed: true, turnId });
  expect(await approve(revision + 1, 409)).toMatchObject({ error: { code: 'stale_interaction' } });
  expect(api.effects).toEqual([]);
  expect(await approve(revision, 202)).toMatchObject({ accepted: true, interactionId, turnId });
  await second.until((frame) => frame.state?.terminal?.outcome === 'completed');
  expect(second.received.some((frame) => frame.decision === null)).toBe(true);
  expect(second.received.flatMap((frame) => frame.conversation?.changed ?? [])).toMatchObject([
    { role: 'user', text: prompt, turnId },
    { role: 'assistant', text: answer, turnId },
  ]);
  const encoded = JSON.stringify(second.received);
  for (const unique of [prompt, answer, operation.target]) expect(encoded.split(unique)).toHaveLength(2);
  expect(await approve(revision, 409)).toMatchObject({ error: { code: 'stale_interaction' } });
  await second.close();

  const third = await api.observe();
  expect(third.snapshot).toMatchObject({
    decision: null,
    activity: { completed: 2, pending: 0, turnId },
    state: { activeTurnId: null, terminal: { turnId, outcome: 'completed' } },
    conversation: { changed: [{ text: prompt }, { text: answer }] },
  });
  expect(api.effects).toEqual([operation]);
  expect(api.facts().filter((fact) => fact.type === 'interaction_closed')).toMatchObject([
    { resolutionSource: 'user' },
  ]);
  const traffic = JSON.stringify([first.received, second.received, third.received]);
  // Even three fresh attachments plus live changes must cost less than half the single local tool result.
  expect(Buffer.byteLength(traffic)).toBeLessThan(Buffer.byteLength(output) / 2);
  await third.close();

  const local = await api.events('direct-wire-v2');
  expect(local.headers['x-term2-event-format']).toBe('direct-wire-v2');
  const localSnapshot = JSON.stringify((await frames<unknown>(local).next()).value);
  local.destroy();
  for (const canary of [argument, output, reasoning]) expect(localSnapshot).toContain(canary);

  const steps = await api.detail(third.snapshot.activity!.steps!);
  if (steps?.kind !== 'steps') throw new Error('Missing tool list');
  expect(steps.steps).toMatchObject([
    { name: 'read_report', status: 'completed' },
    { name: 'publish', status: 'completed' },
  ]);
  expect(JSON.stringify(steps)).not.toContain('PRIVATE_');
  const ref = steps.steps[0]!.ref;
  let offset: number | undefined = 0;
  let assembled = '';
  while (offset !== undefined) {
    const page = await api.detail(ref, offset);
    if (page?.kind !== 'text') throw new Error('Missing tool page');
    expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(8192);
    assembled += page.text;
    if (page.next !== undefined) expect(page.next).toBeGreaterThan(offset);
    offset = page.next;
  }
  expect(assembled).toContain(argument);
  expect(assembled).toContain(output);
  expect(assembled).not.toContain('PRIVATE_EFFECT_CANARY');
  expect(await api.detail(ref, assembled.length + 1)).toBeNull();
  const denied = await api.events(`agent-detail-v1&ref=${ref}&offset=0`, {}, 'other');
  expect(denied.statusCode).toBe(403);
  expect(await json(denied)).toMatchObject({ error: { code: 'workspace_forbidden' } });
});

it('keeps a live tool result local and honors a denial without executing the gated action', async () => {
  const api = await gateway('approval');
  const viewer = await api.observe();
  api.release();
  await api.submit();
  const { decision } = await viewer.until((frame) => frame.decision?.state === 'pending');
  if (decision?.state !== 'pending') throw new Error('Missing approval');
  const { interactionId, revision } = decision.interaction;
  await api.post('interaction_resolve', `interactions/${interactionId}`, { revision, answer: 'reject' });
  await viewer.until((frame) => Boolean(frame.state?.terminal));
  expect(api.effects).toEqual([]);
  expect(api.facts().filter((fact) => fact.type === 'interaction_closed')).toMatchObject([
    { requestId: interactionId, resolutionSource: 'user', resolution: { kind: 'deny' } },
  ]);
  await viewer.close();
});

it('keeps the question identity, offered options and current revision through a reconnect', async () => {
  const api = await gateway('question');
  const first = await api.observe();
  await api.submit();
  const { decision } = await first.until((frame) => frame.decision?.state === 'pending');
  if (decision?.state !== 'pending') throw new Error('Missing question');
  const { interactionId, revision } = decision.interaction;
  expect(decision.interaction).toMatchObject({
    kind: 'ask_user',
    askUser: { currentQuestionIndex: 0 },
    choices: expect.arrayContaining([expect.objectContaining({ id: 'option:0', label: 'December' })]),
  });
  const path = `interactions/${interactionId}`;
  expect(await api.post('interaction_resolve', path, { revision, answer: 'option:0' }, 200)).toMatchObject({
    accepted: false,
    interaction: { interactionId, revision: revision + 1 },
  });
  await first.close();
  const second = await api.observe();
  expect(second.snapshot.decision).toMatchObject({
    state: 'pending',
    interaction: {
      interactionId,
      revision: revision + 1,
      askUser: { currentQuestionIndex: 1, answers: ['December'] },
    },
  });
  expect(api.effects).toEqual([]);
  await api.post('interaction_resolve', path, { revision: revision + 1, answer: 'custom', approvalAnswer: 'Summary' });
  await second.until((frame) => frame.state?.terminal?.outcome === 'completed');
  expect(api.effects).toEqual([JSON.stringify(['December', 'Summary'])]);
  await second.close();
});

it.each(['oversized', 'redacted'] as const)(
  'withholds %s decisions and stops only the explicitly selected turn',
  async (mode) => {
    const api = await gateway(mode);
    const viewer = await api.observe();
    await api.submit();
    const pending = await viewer.until((frame) => Boolean(frame.decision));
    expect(pending.decision).toMatchObject({ state: 'unavailable' });
    expect(pending.decision).not.toHaveProperty('interaction');
    const turnId = pending.decision!.turnId;
    expect(turnId).toBeTruthy();
    await api.post('abort', 'abort', { turnId: 'another-turn', discardQueue: false }, 409);
    await api.post('abort', 'abort', { turnId, discardQueue: false });
    await viewer.until((frame) => frame.state?.terminal?.outcome === 'cancelled');
    expect(api.effects).toEqual([]);
    await viewer.close();
  },
);

it('removes a rewound answer from attached and returning browsers, including its detail reference', async () => {
  const api = await gateway('rewind');
  const viewer = await api.observe();
  await api.submit();
  const finished = await viewer.until((frame) => frame.state?.terminal?.outcome === 'completed');
  const row = finished.conversation?.changed.find((message) => message.role === 'assistant');
  expect(row?.text).toMatch(/^The report is ready\./);
  expect(row?.text).not.toContain('�');
  expect(Buffer.byteLength(row!.text)).toBeLessThanOrEqual(65_536);
  expect(row?.more).toBeTruthy();
  expect((await api.detail(row!.more!))?.kind).toBe('text');
  const { targets } = (await api.rewindTargets()) as { targets: { id: string }[] };
  expect(targets).toHaveLength(1);
  await api.post('session_rewind', 'rewind', { targetId: targets[0]!.id, clientRequestId: 'rewind-one' }, 200);
  await viewer.until((frame) => !!frame.conversation && !frame.conversation.order.includes(row!.id));
  await viewer.close();
  const fresh = await api.observe();
  expect(JSON.stringify(fresh.snapshot)).not.toContain(answer);
  expect(await api.detail(row!.more!)).toBeNull();
  await fresh.close();
});

it('reports failure without sending provider error details or inventing a final answer', async () => {
  const api = await gateway('failure');
  const viewer = await api.observe();
  await api.submit();
  const initial = await viewer.until((frame) => frame.state?.terminal?.outcome === 'failed');
  const original = initial.state!.terminal!.turnId;
  // A local retry has no new prompt or answer when the provider fails immediately.
  await api.post('command_invoke', 'commands', { commandId: 'retry-turn', clientRequestId: 'retry-failed' }, 200);
  const retry = await viewer.until(
    (frame) => frame.state?.terminal?.outcome === 'failed' && frame.state.terminal.turnId !== original,
  );
  expect(retry.state?.turnResults).toMatchObject([
    { turnId: original, retried: true },
    { outcome: 'failed', turnId: retry.state!.terminal!.turnId },
  ]);
  expect(JSON.stringify(viewer.received)).not.toContain('PRIVATE_PROVIDER_CANARY');
  expect(viewer.received.flatMap((frame) => frame.conversation?.changed ?? []).map((row) => row.role)).toEqual([
    'user',
  ]);
  await viewer.close();
});

it('rejects cursor and direct-wire options, invalid detail selectors and untrusted requests', async () => {
  const api = await gateway('question');
  const ref = '0'.repeat(32);
  const detail = `agent-detail-v1&ref=${ref}&offset=0`;
  for (const query of [
    'agent-view-v1&after=1',
    'agent-view-v1&history=deferred',
    'agent-view-v1&taskText=delta',
    'agent-view-v1&images=ref',
    'agent-detail-v1&ref=not-a-reference&offset=0',
    `agent-detail-v1&ref=${ref}&offset=-1`,
    detail + '&after=1',
  ]) {
    const response = await api.events(query);
    expect(response.statusCode, query).toBe(400);
    expect(response.headers['content-type']).toContain('application/json');
    response.resume();
  }
  for (const query of ['agent-view-v1', detail]) {
    for (const [header, value, status] of [
      ['last-event-id', '1', 400],
      ['x-term2-event-format', 'direct-wire-v2', 400],
      ['x-term2-assertion', 'invalid', 401],
    ] as const) {
      const response = await api.events(query, { [header]: value });
      expect(response.statusCode).toBe(status);
      response.resume();
    }
  }
  expect(await api.detail(ref)).toBeNull();
});
