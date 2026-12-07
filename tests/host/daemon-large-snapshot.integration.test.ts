/**
 * A long conversation's snapshot is one large daemon frame. The daemon used to take it for a stalled
 * reader and close the socket, which ended the TUI's connection at the end of a turn and refused every
 * later attach.
 *
 * Crosses real boundaries: Unix domain socket, persisted session and a loopback mock provider.
 */
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LOCAL_PRINCIPAL, localGrant } from '../../src/app/application-workspaces.js';
import { connectRemoteDirectHost } from '../../src/app/daemon/connect-daemon-host.js';
import { startTerm2Daemon } from '../../src/app/daemon/daemon.js';
import type { DaemonRpc } from '../../src/host/daemon/daemon-rpc.js';
import { DaemonUnixServer, type DaemonClientDrop } from '../../src/host/daemon/daemon-unix.js';

// The snapshot holds a message several times over (message, turn result, submission record), so two
// large pastes put it past both limits that used to apply: the 8 MiB send buffer and the 16 MiB frame.
const PASTE = 'x'.repeat(1.8 * 1024 * 1024);

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()!()).catch(() => undefined);
});

it('keeps an attached client and admits a new one when the session snapshot is larger than the send buffer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2-large-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const [stateDir, runtimeDir, workspace, settingsDir] = ['state', 'run', 'ws', 'settings'].map((name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return directory;
  }) as [string, string, string, string];
  // The daemon runs in this process and logs under the process's own XDG state directory.
  vi.stubEnv('XDG_STATE_HOME', path.join(root, 'xdg-state'));
  cleanups.push(() => void vi.unstubAllEnvs());
  const socketPath = path.join(runtimeDir, 'daemon.sock');
  const conversationsDir = path.join(stateDir, 'conversations');

  const provider = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ id: 'big', choices: [{ delta: { role: 'assistant', content: 'ok' } }] })}\n\n` +
          'data: {"id":"big","choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => provider.close(resolve)));
  const { port } = provider.address() as { port: number };
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { modelSelection: { provider: 'mock-big', model: 'big-model' } },
      providers: [
        { name: 'mock-big', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key' },
      ],
      sandbox: { enabled: false },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM2_DAEMON_DIR: runtimeDir,
    TERM2_DAEMON_SOCKET: socketPath,
    TERM2_CONVERSATIONS_DIR: conversationsDir,
    TERM2_SETTINGS_DIR: settingsDir,
  };
  const daemon = await startTerm2Daemon({ stateDir, conversationsDir, socketPath, env });
  if (daemon.kind !== 'started') throw new Error('daemon did not start');
  cleanups.push(() => daemon.shutdown({ mode: 'immediate' }));
  const connect = async () => {
    const client = await connectRemoteDirectHost({
      clientKind: 'test-large-snapshot',
      socketPath,
      stateDir,
      conversationsDir,
      allowAutoStart: false,
      env,
    });
    cleanups.push(() => client.host.dispose());
    return client.host;
  };

  const first = await connect();
  const live = await first.createSession(LOCAL_PRINCIPAL, localGrant(workspace));
  // Each turn's end publishes the whole snapshot to the attached client.
  for (const requestId of ['big-1', 'big-2']) {
    const sent = await live.send({ type: 'submit', requestId, text: PASTE, origin: { kind: 'cli' } });
    expect(sent.ok).toBe(true);
    await live.acks!.awaitAccepted(requestId, { timeoutMs: 20_000 });
    await live.acks!.awaitSettled({ timeoutMs: 20_000 });
  }

  const second = await connect();
  // Small responses keep arriving behind the large frame while it drains; they are not a backlog either.
  let attached = false;
  const pings = (async () => {
    while (!attached) await second.status();
  })();
  const late = await second.connect(LOCAL_PRINCIPAL, live.sessionId).finally(() => (attached = true));
  await pings;
  const bytes = Buffer.byteLength(JSON.stringify(late.snapshot));
  expect(bytes).toBeGreaterThan(16 * 1024 * 1024);
  expect(late.snapshot.lastError).toBeNull();
  expect(late.snapshot.messages.filter((message) => message.role === 'user')).toHaveLength(2);
  // The first client's connection survived those publications and still answers on the same socket.
  expect((await first.status()).attachedClientCount).toBe(2);
}, 30_000);

it('still drops, and reports, a client that lets responses pile up unread', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2-stall-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 's');
  const drops: DaemonClientDrop[] = [];
  const server = new DaemonUnixServer({
    // Every line below is refused by the transport itself, so no request reaches a router.
    rpc: {} as DaemonRpc,
    localOwnerPrincipal: LOCAL_PRINCIPAL,
    daemonId: 'dmn_stall',
    daemonVersion: '0.0.0',
    pid: process.pid,
    capabilities: [],
    activeTurnCount: () => 0,
    maxOutboundBufferBytes: 64 * 1024,
    onClientDropped: (drop) => drops.push(drop),
  });
  await server.listen(socketPath);
  cleanups.push(() => server.close());
  const client = net.connect(socketPath);
  client.on('error', () => undefined);
  cleanups.push(() => void client.destroy());
  await once(client, 'connect');
  client.pause();
  client.write('not json\n'.repeat(20_000));
  await expect.poll(() => drops.map((drop) => drop.reason)).toEqual(['outbound_backlog']);
});
