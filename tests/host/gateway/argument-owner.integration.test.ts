import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseAgentEventEnvelopeV2, type AgentEventEnvelopeV2 } from '@qduc/agent-wire';
import { expect, it } from 'vitest';
import type { ItemId, Model, ToolCallId } from '../../../src/model/index.js';
import type { Tool } from '../../../src/tools/index.js';
import { createDirectSessionStore } from '../../../src/session/store.js';
import { DirectAttachment } from '../../../src/host/in-process-direct-attachment.js';
import type { DirectConnection } from '../../../src/host/in-process-direct-types.js';
import type { GatewayAssertionClaims } from '../../../src/host/server-contracts.js';
import { ServerInteractions } from '../../../src/host/server-interactions.js';
import { agentWireV2EventStream } from '../../../src/host/server-sse.js';
import { DirectServerTransport } from '../../../src/host/server-transport.js';
import { encodeAgentWireV2 } from '../../../src/host/server-wire-v2.js';

it('streams root and nested argument progress with the accepted producer identity over agent-wire v2', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'argument-owner-'));
  const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
  const childModel = { provider: 'fixture', model: 'child' };
  const inspect: Tool = {
    spec: { name: 'inspect', description: 'Fixture child tool', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute() {
      return { output: 'inspected', isError: false };
    },
  };
  const launch: Tool = {
    spec: { name: 'launch', description: 'Fixture nested turn', inputSchema: { type: 'object' } },
    parse: (input) => input,
    approval: () => ({ kind: 'none' }),
    async execute(_input, context) {
      const result = await context.runNested({
        mode: 'foreground',
        role: 'fixture',
        instructions: 'Child',
        items: [{ type: 'user_message', id: 'child-input' as ItemId, content: [{ type: 'text', text: 'Inspect' }] }],
        toolNames: ['inspect'],
        model: childModel,
        budget: { maxModelCalls: 5, maxToolCalls: 5 },
      });
      return { output: result.outcome.kind, isError: false };
    },
  };
  let rootCalls = 0;
  let childCalls = 0;
  const model: Model = {
    ref: { provider: 'fixture', model: 'root' },
    contextWindow: 100_000,
    async *stream(request) {
      const child = request.model.model === childModel.model;
      const first = child ? ++childCalls === 1 : ++rootCalls === 1;
      if (first) {
        const name = child ? 'inspect' : 'launch';
        const callId = `${name}-call` as ToolCallId;
        yield {
          type: 'tool_call_streaming_delta',
          toolName: name,
          callId,
          itemId: `${name}-provider-item`,
          callIndex: child ? 2 : 1,
          argumentCharCount: child ? 17 : 9,
        };
        yield {
          type: 'item',
          item: { type: 'tool_call', id: `${name}-item` as ItemId, callId, toolName: name, input: {} },
        };
      } else {
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: `${child ? 'child' : 'root'}-answer` as ItemId,
            content: [{ type: 'text', text: 'Done' }],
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
      request: { instructions: 'Root', tools: [launch.spec] },
      deps: {
        models: { resolve: () => model, list: () => [model.ref, childModel] },
        tools: { get: (name) => (name === 'launch' ? launch : undefined), available: () => [launch] },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
        authorizeNested: (request) => ({
          request,
          workspace,
          tools: { get: (name) => (name === 'inspect' ? inspect : undefined), available: () => [inspect] },
          role: 'fixture',
          label: 'Child',
        }),
      },
    }),
  });
  const session = await store.create(workspace, model.ref);
  const attachment = new DirectAttachment(session);
  const view = attachment.connect();
  const connection: DirectConnection = {
    sessionId: session.id,
    get snapshot() {
      return view.snapshot;
    },
    events: view.events,
    send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
    close: () => view.events.close(),
  };
  const interactions = new ServerInteractions();
  const transport = new DirectServerTransport({
    socketPath: path.join(directory, 'gateway.sock'),
    authentication: { verify: () => ({ sub: 'owner', purpose: 'events_connect' } as GatewayAssertionClaims) },
    handler: async () => agentWireV2EventStream(connection, (event) => encodeAgentWireV2(event, interactions)),
  });
  let request: http.ClientRequest | undefined;
  try {
    await transport.start();
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request = http.get(
        { socketPath: path.join(directory, 'gateway.sock'), path: '/', headers: { 'x-term2-assertion': 'fixture' } },
        resolve,
      );
      request.on('error', reject);
    });
    expect(response.headers['x-term2-event-format']).toBe('agent-wire-v2');
    const frames: { event: string | undefined; id: string | undefined; data: AgentEventEnvelopeV2 }[] = [];
    let buffer = '';
    let finish!: () => void;
    let failed!: (error: unknown) => void;
    const completed = new Promise<void>((resolve, reject) => {
      finish = resolve;
      failed = reject;
    });
    response.setEncoding('utf8');
    response.once('error', failed);
    response.once('end', () => failed(new Error('SSE ended before the root completed')));
    response.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const field = (name: string) =>
          block
            .split('\n')
            .find((line) => line.startsWith(`${name}: `))
            ?.slice(name.length + 2);
        const data = field('data');
        if (!data) continue;
        let envelope: AgentEventEnvelopeV2;
        try {
          envelope = parseAgentEventEnvelopeV2(JSON.parse(data), session.id);
        } catch (error) {
          failed(error);
          return;
        }
        const frame = { event: field('event'), id: field('id'), data: envelope };
        frames.push(frame);
        if (frame.data.changes.some((change) => change.type === 'turn_completed' && !change.branch)) finish();
      }
    });
    const deadline = setTimeout(() => failed(new Error('root completion not received')), 3_000);
    const [admitted] = await Promise.all([
      session.submit({
        clientRequestId: 'argument-owner',
        content: [{ type: 'text', text: 'Run child' }],
      }),
      completed,
    ]).finally(() => clearTimeout(deadline));
    if (admitted.kind !== 'started') throw new Error('Turn not started');
    const changes = frames.flatMap((frame, index) => frame.data.changes.map((change) => ({ frame, index, change })));
    const progress = changes.filter(({ change }) => change.type === 'tool_call_streaming_delta');
    expect(progress).toHaveLength(2);
    const [root, child] = progress;
    expect(root!.frame).toMatchObject({ event: 'live', id: undefined, data: { kind: 'live' } });
    expect(root!.change).toEqual({
      type: 'tool_call_streaming_delta',
      payload: {
        modelStep: 1,
        argumentCharCount: 9,
        toolName: 'launch',
        callId: 'launch-call',
        itemId: 'launch-provider-item',
        callIndex: 1,
      },
    });
    expect(child!.frame).toMatchObject({ event: 'live', id: undefined, data: { kind: 'live' } });
    expect(child!.change.payload).toEqual({
      modelStep: 1,
      argumentCharCount: 17,
      toolName: 'inspect',
      callId: 'inspect-call',
      itemId: 'inspect-provider-item',
      callIndex: 2,
    });
    const matchesCall = (tool: unknown, callId: string) =>
      !!tool && typeof tool === 'object' && 'callId' in tool && tool.callId === callId;
    const acceptedChild = changes.find(
      ({ frame, change }) =>
        frame.data.kind === 'accepted' &&
        change.branch &&
        change.type === 'tool_called' &&
        matchesCall(change.payload.tool, 'inspect-call'),
    );
    if (!acceptedChild || acceptedChild.frame.data.kind !== 'accepted' || !child!.change.branch) {
      throw new Error('Expected child progress and accepted call in a named branch');
    }
    expect(child!.change.branch).toEqual(acceptedChild.change.branch);
    expect(child!.change.branch).toMatchObject({ parentTurnId: admitted.turnId, rootTurnId: admitted.turnId });
    expect(child!.change.branch.turnId).not.toBe(admitted.turnId);
    expect(child!.change.branch.branchId).toBeTruthy();
    expect(child!.change.branch.taskId).toBeTruthy();
    expect(acceptedChild.index).toBeGreaterThan(child!.index);
    expect(acceptedChild.frame.id).toBe(String(acceptedChild.frame.data.seq));
    const acceptedRoot = changes.find(
      ({ frame, change }) =>
        frame.data.kind === 'accepted' &&
        change.type === 'tool_called' &&
        matchesCall(change.payload.tool, 'launch-call'),
    );
    if (!acceptedRoot || acceptedRoot.frame.data.kind !== 'accepted')
      throw new Error('Expected accepted root tool call');
    expect(acceptedRoot.change.branch).toBeUndefined();
    expect(acceptedRoot.index).toBeGreaterThan(root!.index);
    expect(acceptedRoot.frame.id).toBe(String(acceptedRoot.frame.data.seq));
  } finally {
    request?.destroy();
    await transport.stop();
    attachment.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
