import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ItemId, Model, ToolCallId } from '../../../src/model/index.js';
import type { Tool } from '../../../src/tools/index.js';
import { createDirectSessionStore } from '../../../src/session/store.js';
import { readFacts } from '../../../src/session/log.js';
import { createDirectInProcessHost } from '../../../src/host/in-process-direct.js';
import { createDirectServerHost, createServerAuthentication } from '../../../src/host/server.js';
import { createGatewayAssertion } from '../../../src/host/server-assertion.js';
import { MemoryReplayLedger } from '../../../src/host/server-replay-ledger.js';
import type { AssertionPurpose } from '../../../src/host/server-contracts.js';
import type { WireGrant } from '../../../src/protocol/wire.js';

// Cross-surface approval grant parity over real authenticated HTTP on a Unix socket against
// the live DirectHost and persisted Session. Both the web card endpoint and the typed direct
// endpoint must agree on which grants are offered, produce the same typed decision for the
// same grant, reject unsupported grants and invalid Docker "Remember" selections before
// execution, and preserve each path's response and error contract.

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function startFixture(offeredGrants: readonly WireGrant[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'approval-grant-parity-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const conversationsDir = path.join(directory, 'conversations');
  await mkdir(conversationsDir);
  const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
  const executions: string[] = [];
  const tool: Tool = {
    spec: {
      name: 'gated_action',
      description: 'Fixture tool requiring an approval grant',
      inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
    },
    parse: (input) => input,
    approval: () => ({
      kind: 'ask',
      summary: 'Run gated action',
      grants: [...offeredGrants],
    }),
    async execute(input) {
      const tag =
        input && typeof input === 'object' && 'tag' in input && typeof input.tag === 'string' ? input.tag : 'run';
      executions.push(tag);
      return { output: `executed:${tag}`, isError: false };
    },
  };

  let callSeq = 0;
  const model: Model = {
    ref: { provider: 'fixture', model: 'grant-parity' },
    contextWindow: 100_000,
    async *stream(request) {
      const last = request.input.at(-1);
      if (last?.type === 'user_message') {
        const tag =
          last.content[0]?.type === 'text' && last.content[0].text.trim() ? last.content[0].text.trim() : 'run';
        const id = ++callSeq;
        yield {
          type: 'item',
          item: {
            type: 'tool_call',
            id: `call-item-${id}` as ItemId,
            callId: `call-${id}` as ToolCallId,
            toolName: tool.spec.name,
            input: { tag },
          },
        };
      } else {
        yield {
          type: 'item',
          item: {
            type: 'assistant_message',
            id: `asst-${++callSeq}` as ItemId,
            content: [{ type: 'text', text: 'Done' }],
          },
        };
      }
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };

  const store = createDirectSessionStore({
    directory: conversationsDir,
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile: { id: 'fixture', version: '1', digest: 'fixture' },
      request: { instructions: 'Fixture', tools: [tool.spec] },
      deps: {
        models: { resolve: () => model, list: () => [model.ref] },
        tools: { get: (name) => (name === tool.spec.name ? tool : undefined), available: () => [tool] },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
      },
    }),
  });
  const host = createDirectInProcessHost({
    sessions: store,
    defaultModel: model.ref,
    authorize: () => {},
    resolveWorkspace: () => workspace,
  });
  const socketPath = path.join(directory, 'gateway.sock');
  const ledger = new MemoryReplayLedger();
  const transport = createDirectServerHost(
    {
      host,
      localOwnerUserId: 'owner',
    },
    {
      transport: { socketPath },
      authentication: createServerAuthentication({
        issuer: 'test-bff',
        audience: 'test-gateway',
        publicKeys: { test: keys.publicKey },
        replayLedger: ledger,
      }),
    },
  );
  await transport.start();
  cleanup.push(async () => {
    await transport.stop();
    await host.dispose();
    ledger.close();
  });

  const rpc = (
    purpose: AssertionPurpose,
    method: string,
    suffix: string,
    body?: unknown,
    ids: { sessionId?: string } = {},
  ) => {
    const assertion = createGatewayAssertion({
      privateKey: keys.privateKey,
      kid: 'test',
      issuer: 'test-bff',
      audience: 'test-gateway',
      subject: 'owner',
      purpose,
      ...ids,
    });
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const request = http.request(
        {
          socketPath,
          method,
          path: `/private/agent/v1${suffix}`,
          headers: {
            'x-term2-assertion': assertion,
            accept: 'application/json',
            ...(encoded === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) }),
          },
        },
        (response) => {
          let raw = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => (raw += chunk));
          response.on('end', () => resolve({ status: response.statusCode!, body: raw ? JSON.parse(raw) : {} }));
        },
      );
      request.on('error', reject);
      request.end(encoded);
    });
  };

  const session = await store.create(workspace, model.ref, { client: 'owner', id: 'ws-1' });
  const sessionId = session.id;
  const logPath = path.join(conversationsDir, `${sessionId}.jsonl`);
  const connection = await host.connect({ userId: 'owner', via: 'assertion' }, sessionId);
  cleanup.push(async () => {
    connection.close();
  });

  const submitAndAwaitApproval = async (tag: string) => {
    const submitted = await rpc(
      'message_submit',
      'POST',
      `/sessions/${sessionId}/messages`,
      { text: tag, clientRequestId: `req-${tag}` },
      { sessionId },
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    let pending: { requestId: string; turnId: string } | undefined;
    await expect
      .poll(() => {
        const current = connection.snapshot.pendingInteractions[0];
        pending = current ? { requestId: current.requestId, turnId: current.turnId } : undefined;
        return pending?.requestId;
      })
      .toBeTruthy();
    return pending!;
  };

  const waitForIdle = async () => {
    await expect.poll(() => connection.snapshot.activeTurnId).toBeNull();
  };

  const resolveCard = (interactionId: string, body: Record<string, unknown>) =>
    rpc('interaction_resolve', 'POST', `/sessions/${sessionId}/interactions/${interactionId}`, body, { sessionId });

  const resolveDirect = (interactionId: string, body: Record<string, unknown>) =>
    rpc('interaction_resolve', 'POST', `/sessions/${sessionId}/interactions/${interactionId}?format=direct`, body, {
      sessionId,
    });

  const resolvedDecisions = () =>
    readFacts(logPath)
      .filter((fact) => fact.type === 'interaction_closed')
      .map((fact) => fact.resolution);

  return {
    sessionId,
    executions,
    submitAndAwaitApproval,
    waitForIdle,
    resolveCard,
    resolveDirect,
    resolvedDecisions,
  };
}

it('resolves offered and unsupported approval grants with parity across card and direct HTTP paths', async () => {
  const fixture = await startFixture(['allow-project']);

  // Turn 1: unsupported grant rejected on both paths; stale revision rejected on card; offered grant succeeds on card.
  const first = await fixture.submitAndAwaitApproval('card-turn');

  const directUnsupported = await fixture.resolveDirect(first.requestId, {
    decision: { kind: 'grant', grant: 'allow-remember' },
  });
  expect(directUnsupported.status).toBe(400);
  expect(directUnsupported.body.error).toEqual({
    code: 'validation_error',
    message: 'interaction grant is not supported',
  });

  const cardUnsupported = await fixture.resolveCard(first.requestId, {
    revision: 1,
    answer: 'allow-remember',
  });
  expect(cardUnsupported.status).toBe(400);
  expect(cardUnsupported.body.error).toEqual({
    code: 'validation_error',
    message: 'interaction decision is invalid',
  });

  const cardStaleRevision = await fixture.resolveCard(first.requestId, {
    revision: 2,
    answer: 'allow-project',
  });
  expect(cardStaleRevision.status).toBe(409);
  expect(cardStaleRevision.body.error).toEqual({
    code: 'stale_interaction',
    message: 'interaction revision is stale',
  });

  expect(fixture.executions).toEqual([]);

  const cardAccepted = await fixture.resolveCard(first.requestId, {
    revision: 1,
    answer: 'allow-project',
  });
  expect(cardAccepted.status).toBe(202);
  expect(cardAccepted.body).toEqual({
    sessionId: fixture.sessionId,
    turnId: first.turnId,
    interactionId: first.requestId,
    accepted: true,
  });
  await fixture.waitForIdle();
  expect(fixture.executions).toEqual(['card-turn']);

  // Turn 2: same offered grant succeeds on the typed direct path and records the identical typed decision.
  const second = await fixture.submitAndAwaitApproval('direct-turn');
  const directAccepted = await fixture.resolveDirect(second.requestId, {
    decision: { kind: 'grant', grant: 'allow-project' },
  });
  expect(directAccepted.status).toBe(202);
  expect(directAccepted.body).toEqual({
    sessionId: fixture.sessionId,
    turnId: second.turnId,
    interactionId: second.requestId,
    accepted: true,
  });
  await fixture.waitForIdle();
  expect(fixture.executions).toEqual(['card-turn', 'direct-turn']);
  expect(fixture.resolvedDecisions()).toEqual([
    { kind: 'allow', grant: 'allow-project' },
    { kind: 'allow', grant: 'allow-project' },
  ]);

  // Session remains the authority on whether a resolved interaction can still be answered.
  const staleAfterResolveCard = await fixture.resolveCard(second.requestId, {
    revision: 1,
    answer: 'allow-project',
  });
  expect(staleAfterResolveCard.status).toBe(409);
  expect(staleAfterResolveCard.body.error.code).toBe('stale_interaction');

  const staleAfterResolveDirect = await fixture.resolveDirect(second.requestId, {
    decision: { kind: 'grant', grant: 'allow-project' },
  });
  expect(staleAfterResolveDirect.status).toBe(409);
  expect(staleAfterResolveDirect.body.error.code).toBe('stale_interaction');
});

it('rejects invalid Docker Remember selections before execution and resolves offered rule grants identically on both paths', async () => {
  const offeredRule: WireGrant = 'docker-rule-session:docker ps';
  const unofferedRule: WireGrant = 'docker-rule-session:docker rm';
  const fixture = await startFixture(['docker-allow-once', offeredRule, 'docker-rule-project:docker ps']);

  const first = await fixture.submitAndAwaitApproval('docker-card-turn');

  // Invalid card-side Remember selections and non-submittable rule rows must never reach execution.
  for (const invalidBody of [
    { revision: 1, answer: 'remember' },
    { revision: 1, answer: 'remember', approvalAnswer: 'docker-allow-once' },
    { revision: 1, answer: 'remember', approvalAnswer: 'not-a-grant' },
    { revision: 1, answer: 'rule:docker ps' },
    { revision: 1, answer: offeredRule },
    { revision: 1, answer: 'remember', approvalAnswer: unofferedRule },
  ]) {
    const response = await fixture.resolveCard(first.requestId, invalidBody);
    expect(response.status, JSON.stringify(invalidBody)).toBe(400);
    expect(response.body.error).toEqual({
      code: 'validation_error',
      message: 'interaction decision is invalid',
    });
  }

  // Same unoffered Docker rule grant is also rejected on the typed direct path.
  const directUnoffered = await fixture.resolveDirect(first.requestId, {
    decision: { kind: 'grant', grant: unofferedRule },
  });
  expect(directUnoffered.status).toBe(400);
  expect(directUnoffered.body.error).toEqual({
    code: 'validation_error',
    message: 'interaction grant is not supported',
  });

  expect(fixture.executions).toEqual([]);

  // Same offered Docker rule grant succeeds through the card Remember selector...
  const cardAccepted = await fixture.resolveCard(first.requestId, {
    revision: 1,
    answer: 'remember',
    approvalAnswer: offeredRule,
  });
  expect(cardAccepted.status).toBe(202);
  expect(cardAccepted.body).toEqual({
    sessionId: fixture.sessionId,
    turnId: first.turnId,
    interactionId: first.requestId,
    accepted: true,
  });
  await fixture.waitForIdle();
  expect(fixture.executions).toEqual(['docker-card-turn']);

  // ...and through the typed direct endpoint, producing the exact same persisted grant decision.
  const second = await fixture.submitAndAwaitApproval('docker-direct-turn');
  const directAccepted = await fixture.resolveDirect(second.requestId, {
    decision: { kind: 'grant', grant: offeredRule },
  });
  expect(directAccepted.status).toBe(202);
  expect(directAccepted.body).toEqual({
    sessionId: fixture.sessionId,
    turnId: second.turnId,
    interactionId: second.requestId,
    accepted: true,
  });
  await fixture.waitForIdle();
  expect(fixture.executions).toEqual(['docker-card-turn', 'docker-direct-turn']);
  expect(fixture.resolvedDecisions()).toEqual([
    { kind: 'allow', grant: offeredRule },
    { kind: 'allow', grant: offeredRule },
  ]);
});
