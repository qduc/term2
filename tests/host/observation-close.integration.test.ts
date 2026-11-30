import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { reattachDaemonTuiSession } from '../../src/app/daemon/launches/tui-launch-params.js';
import { useClient } from '../../src/clients/tui/use-client.js';
import { DaemonRpc } from '../../src/host/daemon/daemon-rpc.js';
import { DaemonUnixServer } from '../../src/host/daemon/daemon-unix.js';
import { GlobalMutationCoordinator } from '../../src/host/daemon/global-mutations.js';
import { createRemoteDirectHost } from '../../src/host/daemon/remote-direct-host.js';
import { createSessionIndex } from '../../src/host/daemon/session-index.js';
import { UnixRpcClient } from '../../src/host/daemon/unix-rpc-client.js';
import { createDirectInProcessHost } from '../../src/host/in-process-direct.js';
import type {
  DirectConnection,
  DirectHost,
  DirectReplayConnection,
  Principal,
} from '../../src/host/in-process-direct-types.js';
import type { WireEventBatch } from '../../src/host/in-process-direct-queue.js';
import { createDirectServerHost } from '../../src/host/server.js';
import type { GatewayAssertionClaims } from '../../src/host/server-contracts.js';
import type { ItemId, Model } from '../../src/model/index.js';
import { CLIENT_API_SCHEMAS, type UnixEventFrame } from '../../src/protocol/client-api/client-api-schema.js';
import type { WireSnapshot } from '../../src/protocol/wire.js';
import { createDirectSessionStore } from '../../src/session/store.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const answer = 'Keep this accepted answer';
const principal = { userId: 'fixture', via: 'local' as const };

function observationHost(directory: string, dispose = async () => {}, opaque = false) {
  const workspace = { root: directory, target: 'local' as const, access: 'read_write' as const };
  const model: Model = {
    ref: { provider: 'fixture', model: 'fixture' },
    contextWindow: 100_000,
    async *stream() {
      if (opaque) {
        yield {
          type: 'item',
          item: {
            type: 'provider_opaque',
            id: 'cursor-only' as ItemId,
            provider: 'fixture',
            item: { type: 'fixture' },
          },
        };
      }
      yield {
        type: 'item',
        item: {
          type: 'assistant_message',
          id: 'accepted-close-answer' as ItemId,
          content: [{ type: 'text', text: answer }],
        },
      };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const sessions = createDirectSessionStore({
    directory: path.join(directory, 'conversations'),
    resolveWorkspace: () => workspace,
    createRuntime: () => ({
      appVersion: 'fixture',
      profile: { id: 'fixture', version: '1', digest: 'fixture' },
      request: { instructions: 'Fixture', tools: [] },
      dispose,
      deps: {
        models: { resolve: () => model, list: () => [model.ref] },
        tools: { get: () => undefined, available: () => [] },
        toolContext: { workspace, settings: { get: () => undefined, watch: () => () => {} } },
      },
    }),
  });
  return createDirectInProcessHost({
    sessions,
    defaultModel: model.ref,
    authorize: () => {},
    resolveWorkspace: () => workspace,
  });
}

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
  const principal = { userId: 'fixture', via };
  const cleaning = deferred<void>();
  const allowCleanup = deferred<void>();
  const host = observationHost(directory, async () => {
    cleaning.resolve();
    if (end === 'cleanup failure') throw new Error('Fixture runtime cleanup failed');
    if (end === 'close then revoke' || end === 'revoke then close') await allowCleanup.promise;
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
      await cleaning.promise;
      const second = end === 'close then revoke' ? revoke() : close();
      allowCleanup.resolve();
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
    allowCleanup.resolve();
    await host.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

type Attachment = DirectConnection | DirectReplayConnection;

function wrapBatches<T extends Attachment>(
  connection: T,
  wrap: (batches: AsyncIterable<WireEventBatch>) => AsyncIterable<WireEventBatch>,
): T {
  return { ...connection, batches: () => wrap(connection.batches!()) };
}

async function* endAtEmpty(batches: AsyncIterable<WireEventBatch>, when: Promise<void>, fail: boolean) {
  for await (const batch of batches) {
    yield batch;
    if (batch.kind === 'accepted' && batch.events.length === 0) {
      await when;
      if (fail) throw new Error('Injected observation failure');
      return;
    }
  }
}

async function submitFixtureTurn(connection: DirectConnection) {
  const admission = await connection.send({ type: 'submit', requestId: 'discontinuity', text: 'Run once' });
  if (!admission.ok || admission.kind !== 'admitted' || admission.admission.kind !== 'started') {
    throw new Error(`Expected admitted turn: ${JSON.stringify(admission)}`);
  }
  return connection.acks!.awaitSettled({ turnId: admission.admission.turnId, timeoutMs: 2_000 });
}

async function withUnixObservationDaemon(
  directory: string,
  host: DirectHost,
  wrap: (connection: Attachment) => Attachment,
  run: (client: UnixRpcClient, rpc: DaemonRpc) => Promise<void>,
  maxStreamQueue?: number,
) {
  const index = createSessionIndex({
    listStored: () => host.listSessions(principal),
    resolveVisibility: () => ({ visible: true, workspaceId: 'fixture' }),
  });
  const unused = (): never => {
    throw new Error('Unexpected daemon control request');
  };
  const identity = { daemonId: 'fixture', daemonVersion: '1.0.0', pid: process.pid, capabilities: [] };
  const rpc = new DaemonRpc({
    host,
    sessionIndex: index,
    mutations: new GlobalMutationCoordinator(),
    control: {
      ...identity,
      startedAt: new Date().toISOString(),
      status: unused,
      shutdown: unused,
      resolveCwdGrant: unused,
      forkSession: unused,
      handoffSession: unused,
    },
    v11: {
      // Launch policy is exercised in daemon-unix-conformance. Here only the resume-before-attach protocol matters.
      async launchSession() {
        return {};
      },
      async attachSession(owner, id, fromSeq) {
        return wrap(fromSeq === undefined ? await host.connect(owner, id) : await host.connect(owner, id, fromSeq));
      },
    },
  });
  const server = new DaemonUnixServer({
    rpc,
    localOwnerPrincipal: principal,
    activeTurnCount: () => 0,
    maxStreamQueue,
    ...identity,
  });
  const socketPath = path.join(directory, 'daemon.sock');
  let client: UnixRpcClient | undefined;
  try {
    await server.listen(socketPath);
    client = new UnixRpcClient(net.createConnection(socketPath));
    await client.request('protocol.hello', {
      protocolVersion: '1.1',
      minSupportedVersion: '1.1',
      clientKind: 'tui',
      clientVersion: '1.0.0',
    });
    await run(client, rpc);
  } finally {
    client?.close();
    await server.close();
    await index.dispose();
  }
}

async function unixAttach(client: UnixRpcClient, sessionId: string, fromSeq: number) {
  const frames: UnixEventFrame[] = [];
  await client.subscribe(
    'session.attach',
    { sessionId, fromSeq, sessionEpoch: sessionId },
    { onEvent: (frame) => frames.push(frame) },
  );
  return {
    frames,
    accepted: () =>
      frames
        .filter(({ event }) => event === 'session.accepted')
        .map(({ payload }) => CLIENT_API_SCHEMAS.sessionAcceptedEvent.parse(payload)),
    terminal: () =>
      vi.waitFor(() => {
        const last = frames.at(-1);
        if (last?.event !== 'session.closed' && last?.event !== 'session.resync_required')
          throw new Error('No terminal frame');
        return last;
      }),
  };
}

function TuiObservation({
  connection,
  retained,
  observe,
  lost,
}: {
  connection: Attachment;
  retained?: WireSnapshot;
  observe(snapshot: WireSnapshot): void;
  lost(reason: string, info?: { terminal?: boolean }): void;
}) {
  useClient(connection, retained, observe, undefined, { onConnectionLost: lost });
  return null;
}

it('distinguishes a failed observation from ordinary EOF over Unix attach', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-attach-'));
  const host = observationHost(directory, undefined, true);
  const allowFailure = deferred<void>();
  try {
    let attachments = 0;
    const resumes: number[] = [];
    await withUnixObservationDaemon(
      directory,
      host,
      (connection) => {
        if ('replay' in connection) resumes.push(connection.replay.fromSeq);
        const attachment = ++attachments;
        return attachment <= 3
          ? wrapBatches(connection, (batches) => endAtEmpty(batches, allowFailure.promise, attachment !== 2))
          : connection;
      },
      async (client) => {
        const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
        const { sessionId } = live;
        const initialSeq = live.snapshot.seq!;
        const failed = await unixAttach(client, sessionId, initialSeq);
        const eof = await unixAttach(client, sessionId, initialSeq);
        const remote = createRemoteDirectHost(client);
        const initial = await remote.connect(principal, sessionId);
        expect(initial.snapshot.seq).toBe(initialSeq);
        const head = await submitFixtureTurn(live);
        allowFailure.resolve();
        const resync = await failed.terminal();
        const closed = await eof.terminal();
        expect(eof.accepted()).toEqual(failed.accepted());
        expect(closed).toMatchObject({ event: 'session.closed', payload: { reason: 'closed' } });
        expect(resync.event, `iterator failure and EOF both sent ${closed.event}`).not.toBe(closed.event);
        expect(resync).toMatchObject({ event: 'session.resync_required' });
        expect(CLIENT_API_SCHEMAS.sessionResyncRequiredEvent.parse(resync.payload)).toMatchObject({
          cause: 'observation_failed',
          earliestReplayableSequence: 1,
          latestSequence: head,
        });
        const prefix = failed.accepted();
        const lastAccepted = prefix.at(-1)!;
        expect(lastAccepted.events).toEqual([]);
        expect(lastAccepted.seq).toBeLessThan(head);
        expect(prefix.map(({ seq }) => seq)).toEqual(
          Array.from({ length: lastAccepted.seq - initialSeq }, (_, i) => initialSeq + i + 1),
        );

        // Exercise the real remote queue and TUI fold after all pre-failure frames are unread in the queue.
        await vi.waitFor(() => expect(initial.closeReason?.()).toBe('transport_lost'));
        let loss: { retained: WireSnapshot; terminal?: boolean } | undefined;
        const observed: WireSnapshot[] = [];
        const observe = (snapshot: WireSnapshot) => observed.push(snapshot);
        const lost = (_: string, info?: { terminal?: boolean }) => {
          loss = { retained: observed.at(-1)!, ...info };
        };
        const tui = render(createElement(TuiObservation, { connection: initial, observe, lost }));
        try {
          const { retained, terminal } = await vi.waitFor(() => {
            if (!loss) throw new Error('TUI did not observe the attachment failure');
            return loss;
          });
          expect(terminal).toBe(false);
          expect(retained.seq).toBe(lastAccepted.seq);
          const replay = await reattachDaemonTuiSession(remote, directory, sessionId, null, retained.seq);
          if (!replay || replay.snapshot !== null)
            throw new Error('TUI recovered via snapshot instead of accepted replay');
          expect(resumes).toEqual([initialSeq, initialSeq, lastAccepted.seq]);
          observed.length = 0;
          tui.rerender(createElement(TuiObservation, { connection: replay, retained, observe, lost }));
          await vi.waitFor(() => expect(observed.at(-1)?.seq).toBe(head));
          expect(observed.find(({ seq }) => seq === head)?.turnResults?.at(-1)?.finalText).toBe(answer);
          expect(
            observed
              .filter(({ seq }) => seq! > lastAccepted.seq)
              .map(({ seq }) => seq)
              .filter((seq, i, all) => all.indexOf(seq) === i),
          ).toEqual(Array.from({ length: head - lastAccepted.seq }, (_, i) => lastAccepted.seq + i + 1));
        } finally {
          tui.unmount();
        }

        const normal = await unixAttach(client, sessionId, initialSeq);
        await host.closeSession!(principal, sessionId);
        expect(await normal.terminal()).toMatchObject({ event: 'session.closed', payload: { reason: 'closed' } });
        expect(normal.accepted().slice(0, prefix.length)).toEqual(prefix);
        expect(normal.accepted().at(-1)?.seq).toBe(head);
      },
    );
  } finally {
    allowFailure.resolve();
    await host.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['observation_failed', 'slow_consumer'] as const)(
  'recovers from %s on a backpressured Unix socket',
  async (cause) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-slow-'));
    const host = observationHost(directory);
    try {
      const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
      const start = live.snapshot.seq!;
      const head = await submitFixtureTurn(live);
      let attachCount = 0;
      await withUnixObservationDaemon(
        directory,
        host,
        (connection) =>
          ++attachCount !== 1
            ? connection
            : wrapBatches(connection, async function* (batches) {
                let accepted = 0;
                for await (const batch of batches) {
                  if (batch.kind !== 'accepted') {
                    yield batch;
                    continue;
                  }
                  if (++accepted === 1) {
                    // An ordinary Node socket write above its high water mark backpressures the transport. The
                    // padding doesn't change the accepted log; only the first attachment carries it.
                    yield {
                      ...batch,
                      events: batch.events.map((event) => ({ ...event, fixturePadding: 'x'.repeat(256 * 1024) })),
                    };
                  } else {
                    yield batch;
                    if (cause === 'observation_failed' && accepted === 2)
                      throw new Error('Injected failure with a full outbound queue');
                  }
                }
              }),
        async (client, rpc) => {
          const dropped = await unixAttach(client, live.sessionId, start);
          const terminal = await dropped.terminal();
          expect(terminal.event).toBe('session.resync_required');
          expect(CLIENT_API_SCHEMAS.sessionResyncRequiredEvent.parse(terminal.payload)).toMatchObject({
            ...(cause === 'observation_failed' ? { cause } : { reason: cause }),
            earliestReplayableSequence: 1,
            latestSequence: head,
          });
          const prefix = dropped.accepted().map(({ seq }) => seq);
          expect(prefix).toEqual(cause === 'observation_failed' ? [start + 1, start + 2] : [start + 1]);
          const resumed = await unixAttach(client, live.sessionId, prefix.at(-1)!);
          rpc.markShuttingDown();
          await host.closeSession!(principal, live.sessionId);
          expect(await resumed.terminal()).toMatchObject({
            event: 'session.closed',
            payload: { reason: 'daemon_shutdown' },
          });
          expect([...prefix, ...resumed.accepted().map(({ seq }) => seq)]).toEqual(
            Array.from({ length: head - start }, (_, i) => start + i + 1),
          );
        },
        1,
      );
    } finally {
      await host.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it('the browser resumes the HTTP SSE observation after the last applied batch, including a cursor-only batch', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'term2-observe-sse-'));
  const host = observationHost(directory, undefined, true);
  const allowFailure = deferred<void>();
  const previousBase = process.env.NEXT_PUBLIC_API_BASE;
  try {
    const live = await host.createSession(principal, { workspaceId: 'fixture', access: 'read_write' });
    const { sessionId } = live;
    const start = live.snapshot.seq!;
    const socketPath = path.join(directory, 'gateway.sock');
    const attachments: (number | undefined)[] = [];
    function connect(owner: Principal, id: string): Promise<DirectConnection>;
    function connect(owner: Principal, id: string, fromSeq: number): Promise<DirectReplayConnection>;
    async function connect(owner: Principal, id: string, fromSeq?: number): Promise<Attachment> {
      attachments.push(fromSeq);
      if (fromSeq !== undefined) return host.connect(owner, id, fromSeq);
      return wrapBatches(await host.connect(owner, id), (batches) => endAtEmpty(batches, allowFailure.promise, true));
    }
    const transport = createDirectServerHost(
      { host: { ...host, connect } },
      {
        transport: { socketPath },
        authentication: {
          verify: () => ({ sub: principal.userId, sessionId, purpose: 'events_connect' } as GatewayAssertionClaims),
        },
      },
    );
    const bodies: string[] = [];
    // HTTP test ingress translates only the path and supplies auth. Frames come unchanged from the real gateway.
    const ingress = http.createServer((request, response) => {
      const n = bodies.push('') - 1;
      const upstream = http.request(
        {
          socketPath,
          path: request.url?.replace(/^\/agent\//u, '/private/agent/v1/'),
          headers: { ...request.headers, 'x-term2-assertion': 'fixture' },
        },
        (incoming) => {
          response.writeHead(incoming.statusCode!, incoming.headers);
          incoming.setEncoding('utf8');
          incoming.on('data', (chunk: string) => {
            bodies[n] += chunk;
          });
          incoming.pipe(response);
        },
      );
      upstream.on('error', (error) => response.destroy(error));
      response.on('close', () => upstream.destroy());
      upstream.end();
    });
    let store: { start(): void; close(): void; readonly snapshot: WireSnapshot | null } | undefined;
    try {
      await transport.start();
      await new Promise<void>((resolve) => ingress.listen(0, '127.0.0.1', resolve));
      const address = ingress.address() as net.AddressInfo;
      process.env.NEXT_PUBLIC_API_BASE = `http://127.0.0.1:${address.port}`;
      // Next bundler modules have their own typecheck (see gateway/browser-consumer integration).
      const { Term2SessionStore } = await import(
        new URL('../../web-client/lib/term2/session-store.ts', import.meta.url).href
      );
      store = new Term2SessionStore(sessionId);
      store?.start();
      await vi.waitFor(() => expect(store?.snapshot?.seq).toBe(start));
      const head = await submitFixtureTurn(live);
      allowFailure.resolve();
      await vi.waitFor(() => expect(store?.snapshot?.seq).toBe(head), { timeout: 3_000 });
      const first = bodies[0]!.split('\n\n');
      const marker = first.find((frame) => frame.startsWith('event: session.resync_required\n'))!;
      expect(marker.split('\n')).toHaveLength(2); // No SSE id: bounds must not replace the checkpoint.
      expect(
        CLIENT_API_SCHEMAS.sessionResyncRequiredEvent.parse(JSON.parse(marker.split('\ndata: ')[1]!)),
      ).toMatchObject({
        cause: 'observation_failed',
        earliestReplayableSequence: 1,
        latestSequence: head,
      });
      const accepted = (body: string) =>
        body
          .split('\n\n')
          .filter((frame) => frame.startsWith('event: accepted\n'))
          .map((frame) => JSON.parse(frame.split('\ndata: ')[1]!) as { seq: number; events: unknown[] });
      const prefix = accepted(bodies[0]!);
      const last = prefix.at(-1)!;
      expect(last.events).toEqual([]);
      expect(last.seq).toBeLessThan(head);
      expect(attachments).toEqual([undefined, last.seq]);
      const tail = accepted(bodies[1]!);
      expect([...prefix, ...tail].map(({ seq }) => seq)).toEqual(
        Array.from({ length: head - start }, (_, i) => start + i + 1),
      );
      expect(store?.snapshot?.turnResults?.at(-1)?.finalText).toBe(answer);
    } finally {
      allowFailure.resolve();
      store?.close();
      ingress.closeAllConnections();
      await new Promise<void>((resolve) => ingress.close(() => resolve()));
      await transport.stop();
    }
  } finally {
    if (previousBase === undefined) delete process.env.NEXT_PUBLIC_API_BASE;
    else process.env.NEXT_PUBLIC_API_BASE = previousBase;
    await host.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
