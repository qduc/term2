import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import { createGatewayAssertion } from '../../src/host/server-assertion.js';
import type { AssertionPurpose } from '../../src/host/server-contracts.js';
import { MemoryReplayLedger } from '../../src/host/server-replay-ledger.js';
import { createDirectServerHost, createServerAuthentication } from '../../src/host/server.js';
import type { Model, ModelRequest } from '../../src/model/index.js';
import { reduceWireEvent } from '../../src/protocol/reducer.js';
import { createDirectSessionStore } from '../../src/session/store.js';

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'term2-host-edit-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, target: 'local' as const, access: 'read_write' as const };
  const requests: ModelRequest[] = [];
  const model: Model = {
    ref: { provider: 'fixture', model: 'edit' },
    contextWindow: 100_000,
    async *stream(request) {
      requests.push(structuredClone(request));
      yield { type: 'text_delta', delta: 'answer' };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const sessions = createDirectSessionStore({
    directory: path.join(root, 'sessions'),
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile: { id: 'fixture', version: '1', digest: 'fixture' },
      request: { instructions: 'Fixture', tools: [] },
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
  cleanup.push(() => host.dispose());
  const live = await host.createSession(
    { userId: 'owner', via: 'local' },
    { workspaceId: 'fixture', access: 'read_write' },
  );
  const id = live.sessionId;
  const ledger = new MemoryReplayLedger();
  const socketPath = path.join(root, 'host.sock');
  const server = createDirectServerHost(
    { host },
    {
      transport: { socketPath },
      authentication: createServerAuthentication({
        issuer: 'test-bff',
        audience: 'test-host',
        publicKeys: { test: keys.publicKey },
        replayLedger: ledger,
      }),
    },
  );
  await server.start();
  cleanup.push(async () => {
    await server.stop();
    ledger.close();
  });
  const rpc = (purpose: AssertionPurpose, method: string, suffix: string, body?: unknown) => {
    const assertion = createGatewayAssertion({
      privateKey: keys.privateKey,
      kid: 'test',
      issuer: 'test-bff',
      audience: 'test-host',
      subject: 'owner',
      purpose,
      sessionId: id,
    });
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const request = http.request(
        {
          socketPath,
          method,
          path: `/private/agent/v1/sessions/${id}${suffix}`,
          headers: {
            'x-term2-assertion': assertion,
            ...(encoded === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) }),
          },
        },
        (response) => {
          let raw = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => (raw += chunk));
          response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(raw) }));
        },
      );
      request.on('error', reject);
      request.end(encoded);
    });
  };
  const batches = live.batches!()[Symbol.asyncIterator]();
  let snapshot = live.snapshot;
  const settled = async (turnId: string) => {
    for (;;) {
      const { done, value } = await batches.next();
      if (done) throw new Error('Session closed before settling');
      for (const event of value.events) snapshot = reduceWireEvent(snapshot, event);
      if (value.seq !== null) snapshot = { ...snapshot, seq: value.seq };
      if (value.kind === 'snapshot' && snapshot.terminal?.turnId === turnId) return snapshot;
    }
  };
  const submit = async (text: string) => {
    const result = await rpc('message_submit', 'POST', '/messages', { clientRequestId: text, text });
    expect(result.status).toBe(202);
    await settled(result.body.turnId);
  };
  const targets = async () => {
    const result = await rpc('session_rewind_targets', 'GET', '/rewind-targets');
    expect(result.status).toBe(200);
    return result.body.targets as { id: string }[];
  };
  return { rpc, requests, settled, submit, targets };
}

it('edits a retained message over authenticated HTTP, preserving image content and keyed receipts', async () => {
  const f = await fixture();
  await f.submit('first');
  const stale = (await f.targets())[0]!.id;
  await f.submit('second');
  const image = { type: 'image', mediaType: 'image/png', data: 'YWJj' };
  const edit = {
    clientRequestId: 'edit-key',
    targetId: (await f.targets())[0]!.id,
    text: 'edited',
    attachments: [image],
  };
  for (const invalid of [
    { ...edit, text: ' ', attachments: undefined },
    { ...edit, attachments: [] },
    { ...edit, attachments: [{ ...image, data: 'abc' }] },
    { ...edit, attachments: [{ ...image, mediaType: 'text/plain' }] },
    { ...edit, attachments: Array.from({ length: 5 }, () => image) },
  ]) {
    expect((await f.rpc('session_edit_retry', 'POST', '/edit-retry', invalid)).status).toBe(400);
  }
  expect(f.requests).toHaveLength(2);
  const staleResult = await f.rpc('session_edit_retry', 'POST', '/edit-retry', {
    ...edit,
    clientRequestId: 'stale',
    targetId: stale,
  });
  expect(staleResult).toMatchObject({
    status: 409,
    body: { receipt: { outcome: { kind: 'rejected', code: 'stale' } } },
  });
  const result = await f.rpc('session_edit_retry', 'POST', '/edit-retry', edit);
  expect(result).toMatchObject({
    status: 200,
    body: { ok: true, replayed: false, receipt: { outcome: { kind: 'retried' } } },
  });
  const snapshot = await f.settled(result.body.receipt.outcome.turnId);
  const content = [{ type: 'text', text: 'edited' }, image];
  expect(f.requests.at(-1)!.input).toEqual([expect.objectContaining({ type: 'user_message', content })]);
  expect(snapshot.messages.filter((message) => message.role === 'user')).toEqual([
    expect.objectContaining({ content, turnId: result.body.receipt.outcome.turnId }),
  ]);
  const duplicate = await f.rpc('session_edit_retry', 'POST', '/edit-retry', edit);
  expect(duplicate).toMatchObject({ status: 200, body: { ok: true, replayed: true, receipt: result.body.receipt } });
  const mismatch = await f.rpc('session_edit_retry', 'POST', '/edit-retry', { ...edit, text: 'different' });
  expect(mismatch).toMatchObject({ status: 409, body: { error: { code: 'idempotency_conflict' } } });
  expect(f.requests).toHaveLength(3);
  const imageOnly = await f.rpc('session_edit_retry', 'POST', '/edit-retry', {
    ...edit,
    clientRequestId: 'image-only',
    targetId: (await f.targets())[0]!.id,
    text: '',
  });
  expect(imageOnly.status).toBe(200);
  const reedited = await f.settled(imageOnly.body.receipt.outcome.turnId);
  expect(f.requests.at(-1)!.input).toEqual([
    expect.objectContaining({ type: 'user_message', content: [{ type: 'text', text: '' }, image] }),
  ]);
  expect(reedited.messages.filter((message) => message.role === 'user')).toEqual([
    expect.objectContaining({ content: [{ type: 'text', text: '' }, image] }),
  ]);
});
