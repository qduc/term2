import net from 'node:net';
import { expect } from '@playwright/test';
import { openDraftChat, send, test } from './flow-helpers.js';

/**
 * A phone that changes networks or sleeps leaves its open event stream dead without a FIN or RST:
 * the browser's read never settles, so the page keeps showing a "live" session that receives nothing.
 * This flow puts a TCP relay between Chromium and the web server, silently stops relaying the
 * session event streams mid-chat (the sockets stay open, nothing more is delivered either way), and
 * requires the next reply to appear anyway: the client must notice the missing server heartbeats and
 * reconnect from its cursor. Before the client watchdog, the second reply never arrived.
 */

type Relay = {
  readonly origin: string;
  freezeEventStreams(): number;
  /** While on, a new event-stream request is swallowed: nothing reaches the server, nothing comes back. */
  blackholeNewEventStreams(on: boolean): void;
  /** Request lines swallowed so far. */
  readonly blackholed: () => string[];
  close(): Promise<void>;
};

const EVENT_STREAM = /^GET \/api\/agent\/sessions\/\S*events/;

async function startRelay(target: string): Promise<Relay> {
  const upstream = new URL(target);
  let blackhole = false;
  const blackholed: string[] = [];
  const connections = new Set<{ client: net.Socket; server: net.Socket; request: string; frozen: boolean }>();
  const server = net.createServer((client) => {
    const remote = net.connect(Number(upstream.port), upstream.hostname);
    const connection = { client, server: remote, request: '', frozen: false };
    connections.add(connection);
    client.on('data', (chunk) => {
      // A keep-alive socket carries several requests; the one it serves now is the last request line.
      const requestLine = /^(?:GET|POST|PUT|PATCH|DELETE) [^\r\n]*/gm;
      for (const match of chunk.toString('latin1').match(requestLine) ?? []) connection.request = match;
      if (blackhole && !connection.frozen && EVENT_STREAM.test(connection.request)) {
        connection.frozen = true;
        blackholed.push(connection.request);
      }
      if (!connection.frozen) remote.write(chunk);
    });
    remote.on('data', (chunk) => {
      if (!connection.frozen) client.write(chunk);
    });
    const end = () => {
      connections.delete(connection);
      client.destroy();
      remote.destroy();
    };
    client.on('close', end);
    client.on('error', end);
    // A dead network delivers no FIN either: the server closing a frozen socket (its keep-alive timeout,
    // say) must not reach the browser, which would then retry and hide the hang under test.
    const serverGone = () => {
      if (connection.frozen) remote.destroy();
      else end();
    };
    remote.on('close', serverGone);
    remote.on('error', serverGone);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    freezeEventStreams() {
      let frozen = 0;
      for (const connection of connections) {
        if (EVENT_STREAM.test(connection.request)) {
          connection.frozen = true;
          frozen++;
        }
      }
      return frozen;
    },
    blackholeNewEventStreams(on) {
      blackhole = on;
    },
    blackholed: () => [...blackholed],
    close: () =>
      new Promise<void>((resolve) => {
        for (const connection of connections) {
          connection.client.destroy();
          connection.server.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

test('a silently dead event stream reconnects and delivers the next reply', async ({ page, launch }) => {
  const app = await launch({
    scripts: {
      'first message': [{ text: 'first reply from the model' }],
      'second message': [{ text: 'second reply after the dead stream' }],
    },
  });
  const relay = await startRelay(app.origin);
  try {
    // Page timers run in real time until the flow skips ahead past the watchdog's silence limit.
    await page.clock.install();
    await openDraftChat(page, { ...app, origin: relay.origin });
    await send(page, 'first message');
    await expect(page.getByText('first reply from the model', { exact: true })).toBeVisible();

    expect(relay.freezeEventStreams()).toBeGreaterThan(0);
    await send(page, 'second message');
    // The model has answered, but the frozen stream delivers nothing, heartbeats included: before the
    // 45 s limit the reply cannot show. After it, the client reconnects from its cursor and catches up.
    await expect.poll(() => app.model.turn('second message').length).toBe(1);
    await expect(page.getByText('second reply after the dead stream', { exact: true })).toHaveCount(0);
    await page.clock.fastForward('00:46');
    await expect(page.getByText('second reply after the dead stream', { exact: true })).toBeVisible();
  } finally {
    await relay.close();
  }
});

test('a reconnect that hangs before the response is abandoned and tried again', async ({ page, launch }) => {
  const app = await launch({
    scripts: {
      'first message': [{ text: 'first reply from the model' }],
      'second message': [{ text: 'second reply after a hung reconnect' }],
    },
  });
  const relay = await startRelay(app.origin);
  try {
    await page.clock.install();
    await openDraftChat(page, { ...app, origin: relay.origin });
    await send(page, 'first message');
    await expect(page.getByText('first reply from the model', { exact: true })).toBeVisible();

    // The network is gone: the open stream goes silent and every new stream request disappears.
    relay.blackholeNewEventStreams(true);
    expect(relay.freezeEventStreams()).toBeGreaterThan(0);
    await send(page, 'second message');
    await expect.poll(() => app.model.turn('second message').length).toBe(1);
    await page.clock.fastForward('00:46');
    // Both streams reconnect; wait for the session's own request to be the one swallowed.
    await expect
      .poll(() => relay.blackholed().filter((line) => line.includes('format=direct-wire-v2')).length)
      .toBeGreaterThan(0);

    // The network is back, but the reconnect already sent is still waiting for headers that never come.
    // Only the connect deadline frees it; the next attempt then gets through.
    relay.blackholeNewEventStreams(false);
    await expect(page.getByText('second reply after a hung reconnect', { exact: true })).toHaveCount(0);
    await page.clock.fastForward('00:46');
    await expect(page.getByText('second reply after a hung reconnect', { exact: true })).toBeVisible();
  } finally {
    await relay.close();
  }
});
