import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, watchFile, unwatchFile } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Registry, token as nonce, valid } from 'term2-connect/src/access.ts';
import { fields } from 'term2-connect/src/binding.js';

// Only an authenticated owner slot on the explicitly enrolled coordinator can
// request a grant. Each attachment gets its own short-lived registry; neither
// its pairing code nor its browser key can open a later attachment.
function grant({ local, scratch, name, stun, path, turn }, send, transmit, end) {
  const directory = mkdtempSync(join(scratch, 'peer-'));
  const registry = new Registry(directory);
  registry.add(name, local);
  const { code } = registry.pair(name);
  const challenge = nonce();
  let phase = 'enroll';
  let device, child;
  const timeout = setTimeout(() => end(4002), 40000);
  send({ type: 'challenge', nonce: challenge, accountCode: code, path });
  return {
    record(bytes) {
      try {
        if (
          path !== 'websocket' ||
          phase !== 'active' ||
          (bytes.length < 24 && bytes.length !== 20) ||
          bytes.length > 16412 ||
          !child.connected ||
          !child.send(bytes)
        )
          end(4002);
      } catch {
        // This child can exit between lookup and IPC without dropping other peers.
        end(4002);
      }
    },
    receive(frame) {
      if (frame.type !== phase) throw Error('Unexpected signal');
      if (phase === 'enroll') {
        device = registry.enroll(frame.code, frame.key, frame.proof);
        phase = 'join';
        send({ type: 'enrolled', ...device });
      } else if (phase === 'join') {
        const { id, proof, recipient } = frame;
        const join = path === 'websocket' ? [recipient] : [];
        if (
          id !== device.id ||
          frame.name !== name ||
          !valid(registry.device(name, id).key, proof, ...fields(path, 'join', name, id, challenge, ...join))
        )
          throw Error('Invalid device');
        phase = 'waiting';
        child = fork(new URL('./connect-peer.mjs', import.meta.url), [], {
          execArgv: [],
          serialization: 'advanced',
          env: { PATH: process.env.PATH, STUN_URL: stun },
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        child.on('error', () => end(4002));
        child.once('exit', () => end(4002));
        child.on('message', (message) => {
          if (Buffer.isBuffer(message) && path === 'websocket' && phase === 'active') {
            if (!transmit(message)) end(4008);
          } else if (message.type === 'offer' && phase === 'waiting') {
            phase = 'answer';
            send(message);
          } else if (message.type === 'active' && phase === 'answered') {
            phase = 'active';
            clearTimeout(timeout);
          }
        });
        child.send({ directory, name, id, nonce: challenge, proof, path, turn, recipient });
      } else if (phase === 'answer' && typeof (path === 'websocket' ? frame.enc : frame.sdp) === 'string') {
        phase = 'answered';
        child.send({ sdp: frame.sdp, proof: frame.proof, enc: frame.enc });
      } else throw Error('Unexpected signal');
    },
    close() {
      phase = 'closed';
      clearTimeout(timeout);
      child?.kill('SIGKILL');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function attach(config) {
  const { name, origin, token, file } = config;
  const fallback = process.env.TERM2_CONNECT_DIRECT_ONLY !== '1';
  if (!fallback) import.meta.resolve('@roamhq/wrtc');
  let stopped = false,
    retry,
    socket,
    delay = 250;
  function stop() {
    stopped = true;
    unwatchFile(file, stop);
    clearTimeout(retry);
    socket?.terminate();
  }
  function open() {
    const peers = new Map();
    let stun;
    const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/host', {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-term2-account-access': '1',
        'x-term2-agent-view': '1',
        ...(fallback ? { 'x-term2-fallback': '1' } : {}),
      },
      maxPayload: 98304,
      handshakeTimeout: 5000,
    });
    socket = ws;
    const deadline = setTimeout(() => ws.terminate(), 25000);
    ws.on('ping', () => deadline.refresh());
    ws.on('error', () => ws.terminate());
    ws.on('unexpected-response', (_, response) => {
      response.destroy();
      if (response.statusCode === 403) {
        console.error('Remote registration refused. Check your account or register again.');
        stop();
      }
      ws.terminate();
    });
    ws.once('close', () => {
      clearTimeout(deadline);
      for (const peer of peers.values()) peer.close();
      peers.clear();
      if (stopped) return;
      if (delay === 250) console.error('Remote disconnected. Reconnecting…');
      retry = setTimeout(open, delay);
      delay = Math.min(10000, delay * 2);
    });
    ws.on('message', (data, binary) => {
      try {
        if (binary) {
          if (!Buffer.isBuffer(data) || data.length < 36) return ws.terminate();
          const id = data.toString('utf8', 0, 36);
          peers.get(id)?.record(data.subarray(36));
          return;
        }
        const msg = JSON.parse(data.toString());
        if (msg.ready) {
          stun = process.env.STUN_URL ?? msg.stun;
          if (stun && (typeof stun !== 'string' || !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(stun))) {
            console.error('Remote unavailable: invalid STUN configuration.');
            return stop();
          }
          delay = 250;
          console.log(`Remote online: ${name} at ${origin}/account`);
          config.online();
          return;
        }
        const { id } = msg;
        if (typeof id !== 'string' || id.length !== 36) return ws.terminate();
        const send = (value) => {
          if (ws.bufferedAmount > 512 * 1024) return ws.terminate();
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, ...value }));
        };
        const end = (code) => {
          const peer = peers.get(id);
          if (!peer) return;
          peers.delete(id);
          peer.close();
          if (code) send({ closed: code });
        };
        if (msg.open) {
          if (peers.has(id) || peers.size >= 16) return ws.terminate();
          const { path = 'direct', turn } = msg;
          if (path !== 'direct' && (!fallback || !['turn', 'websocket'].includes(path))) return send({ closed: 4003 });
          const transmit = (bytes) => {
            // Keep room for signaling and peer teardown on the shared uplink.
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 192 * 1024) return false;
            ws.send(Buffer.concat([Buffer.from(id), bytes]), { binary: true });
            return true;
          };
          peers.set(
            id,
            grant({ ...config, stun, path, turn }, (frame) => send({ frame }), transmit, end),
          );
        } else if (msg.closed) end();
        else {
          try {
            peers.get(id)?.receive(msg.frame);
          } catch {
            end(4003);
          }
        }
      } catch {
        ws.terminate();
      }
    });
  }
  open();
  watchFile(file, { interval: 500 }, stop);
  return stop;
}
