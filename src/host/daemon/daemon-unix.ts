/**
 * Local-owner Unix Domain Socket NDJSON Server (`transport-unix.md` v1.0).
 *
 * Security & guard contracts:
 * - Binds with process `umask(0o077)` + `chmod(socketPath, 0o600)`.
 * - Incremental 4 MiB inbound line cap BEFORE `\n` (via `unix-framing.ts`).
 * - 5_000 ms pre-handshake timeout; only `protocol.hello` and idle `daemon.shutdown` allowed before welcome.
 * - Per-connection caps: 64 in-flight requests, 32 active subscriptions, 8 MiB outbound buffer, 10s drain timeout.
 * - Per-stream queue cap: 256 events (sheds transient `session.live` before emitting terminal `resync_required`).
 * - Monotonic non-reused `streamId`, FIFO silence after detach/terminal, EOF auto-detach without cancelling sessions.
 */
import fs from 'node:fs';
import net from 'node:net';
import {
  CLIENT_API_SCHEMAS,
  type ClientApiError,
  type DaemonDrainingEvent,
  type LaunchEnvironmentProof,
  type UnixEventFrame,
  type UnixResponseFrame,
} from '../../protocol/client-api/client-api-schema.js';
import {
  CLIENT_API_MIN_SUPPORTED_VERSION,
  CLIENT_API_VERSION,
  isClientApiVersionAtLeast,
  minimumClientApiVersion,
  negotiateCapabilities,
  negotiateProtocolVersion,
  requiredClientApiCapability,
} from '../../protocol/client-api/version-negotiation.js';
import type { Principal } from '../in-process-direct-types.js';
import { ClientApiRpcError, toClientApiError } from './daemon-errors.js';
import type { DaemonRpc } from './daemon-rpc.js';
import {
  createDaemonConnectionContext,
  enqueueStreamFrame,
  STREAM_CLOSE_OPEN_MAP,
  STREAM_OPEN_METHODS,
  type StreamEventFrame,
} from './daemon-streams.js';
import {
  attachIncrementalLineReader,
  UNIX_DRAIN_TIMEOUT_MS,
  UNIX_MAX_INBOUND_LINE_BYTES,
  UNIX_MAX_OUTBOUND_BUFFER_BYTES,
  UNIX_MAX_OUTBOUND_FRAME_BYTES,
} from './unix-framing.js';
import { createFrameJitter, type FrameJitter } from './unix-jitter.js';

const PRE_HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_IN_FLIGHT_REQUESTS = 64;
const MAX_SUBSCRIPTIONS = 32;
const MAX_STREAM_QUEUE = 256;

type ActiveStream = {
  readonly streamId: string;
  readonly method: string;
  readonly slowConsumer?: () => StreamEventFrame;
  readonly queue: StreamEventFrame[];
  closed: boolean;
  unsubscribe: () => void;
};

type ClientConnection = {
  readonly connectionId: string;
  readonly socket: net.Socket;
  negotiation?: { readonly version: string; readonly capabilities: ReadonlySet<string> };
  closed: boolean;
  inFlight: number;
  pendingStreams: number;
  nextStreamSeq: number;
  readonly streams: Map<string, ActiveStream>;
  readonly disconnectCleanups: Set<() => void | Promise<void>>;
  stopReader: () => void;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  drainTimer: ReturnType<typeof setTimeout> | null;
  backpressured: boolean;
  /** The largest frame written since the socket's buffer was last empty. */
  largestUnsentBytes: number;
  /** Test-only outbound delay (`unix-jitter.ts`); null in production. */
  readonly jitter: FrameJitter | null;
};

/** `limit` and `measured` are bytes, except for `drain_timeout`, whose `limit` is milliseconds. */
export type DaemonClientDrop = {
  readonly reason: 'inbound_frame_too_large' | 'outbound_frame_too_large' | 'outbound_backlog' | 'drain_timeout';
  readonly connectionId: string;
  readonly limit: number;
  readonly measured?: number;
};

export type DaemonUnixServerOptions = {
  readonly rpc: DaemonRpc;
  readonly localOwnerPrincipal: Principal;
  readonly daemonId: string;
  readonly daemonVersion: string;
  readonly daemonBuildId?: string;
  readonly pid: number;
  readonly capabilities: readonly string[];
  readonly activeTurnCount: () => number;
  readonly checkLaunchEnvironment?: (proof: LaunchEnvironmentProof) => ClientApiError | undefined;
  readonly preHandshakeTimeoutMs?: number;
  readonly maxInboundLineBytes?: number;
  readonly maxOutboundBufferBytes?: number;
  readonly drainTimeoutMs?: number;
  readonly onClientDropped?: (drop: DaemonClientDrop) => void;
  readonly maxStreamQueue?: number;
};

export class DaemonUnixServer {
  readonly #server: net.Server;
  readonly #clients = new Set<ClientConnection>();
  readonly #preHandshakeTimeoutMs: number;
  readonly #maxInboundLineBytes: number;
  readonly #maxOutboundBufferBytes: number;
  readonly #drainTimeoutMs: number;
  readonly #maxStreamQueue: number;
  #nextConnectionSeq = 0;
  #listening = false;

  constructor(private readonly options: DaemonUnixServerOptions) {
    this.#preHandshakeTimeoutMs = options.preHandshakeTimeoutMs ?? PRE_HANDSHAKE_TIMEOUT_MS;
    this.#maxInboundLineBytes = options.maxInboundLineBytes ?? UNIX_MAX_INBOUND_LINE_BYTES;
    this.#maxOutboundBufferBytes = options.maxOutboundBufferBytes ?? UNIX_MAX_OUTBOUND_BUFFER_BYTES;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? UNIX_DRAIN_TIMEOUT_MS;
    this.#maxStreamQueue = options.maxStreamQueue ?? MAX_STREAM_QUEUE;
    this.#server = net.createServer((socket) => this.#onConnection(socket));
  }

  attachedClientCount(): number {
    let count = 0;
    for (const client of this.#clients) if (!client.closed && client.negotiation) count += 1;
    return count;
  }

  async listen(socketPath: string): Promise<void> {
    if (this.#listening) return;
    const previousUmask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.#server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          this.#server.off('error', onError);
          resolve();
        };
        this.#server.once('error', onError);
        this.#server.once('listening', onListening);
        this.#server.listen(socketPath);
      });
      fs.chmodSync(socketPath, 0o600);
      this.#listening = true;
    } finally {
      process.umask(previousUmask);
    }
  }

  broadcastDraining(payload: DaemonDrainingEvent): void {
    const frame: UnixEventFrame = { kind: 'event', event: 'daemon.draining', payload };
    for (const client of [...this.#clients]) if (!client.closed && client.negotiation) this.#writeFrame(client, frame);
  }

  async close(): Promise<void> {
    for (const client of [...this.#clients]) {
      this.#cleanupClient(client);
      // A graceful close delivers frames already written (e.g. the `daemon.shutdown` response).
      client.jitter?.flush();
      client.socket.destroy();
    }
    if (!this.#listening) return;
    this.#listening = false;
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #onConnection(socket: net.Socket): void {
    const client: ClientConnection = {
      connectionId: `conn-${++this.#nextConnectionSeq}`,
      socket,
      closed: false,
      inFlight: 0,
      pendingStreams: 0,
      nextStreamSeq: 0,
      streams: new Map(),
      disconnectCleanups: new Set(),
      stopReader: () => undefined,
      handshakeTimer: null,
      drainTimer: null,
      backpressured: false,
      largestUnsentBytes: 0,
      jitter: createFrameJitter(this.#nextConnectionSeq),
    };
    this.#clients.add(client);
    client.handshakeTimer = setTimeout(() => {
      if (!client.negotiation && !client.closed) {
        this.#cleanupClient(client);
        socket.destroy();
      }
    }, this.#preHandshakeTimeoutMs);
    client.handshakeTimer.unref?.();
    client.stopReader = attachIncrementalLineReader(socket, {
      maxLineBytes: this.#maxInboundLineBytes,
      onLine: (line) => void this.#handleLine(client, line),
      onOverflow: () => this.#dropClient(client, 'inbound_frame_too_large', { limit: this.#maxInboundLineBytes }),
    });
    socket.on('drain', () => {
      if (client.closed) return;
      client.backpressured = false;
      if (client.drainTimer) clearTimeout(client.drainTimer);
      client.drainTimer = null;
      this.#flushStreams(client);
    });
    const onEnd = () => this.#cleanupClient(client);
    socket.once('close', onEnd);
    socket.once('error', onEnd);
  }

  #cleanupClient(client: ClientConnection): void {
    if (client.closed) return;
    client.closed = true;
    this.#clients.delete(client);
    client.stopReader();
    if (client.handshakeTimer) clearTimeout(client.handshakeTimer);
    if (client.drainTimer) clearTimeout(client.drainTimer);
    client.handshakeTimer = null;
    client.drainTimer = null;
    for (const stream of [...client.streams.values()]) this.#retireStream(client, stream);
    client.streams.clear();
    for (const cleanup of [...client.disconnectCleanups]) void Promise.resolve(cleanup()).catch(() => undefined);
    client.disconnectCleanups.clear();
  }

  #retireStream(client: ClientConnection, stream: ActiveStream): void {
    if (stream.closed) return;
    stream.closed = true;
    stream.queue.length = 0;
    client.streams.delete(stream.streamId);
    try {
      stream.unsubscribe();
    } catch {
      // Unsubscribe cleanup must never crash the server.
    }
  }

  async #handleLine(client: ClientConnection, line: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.#sendError(client, 'invalid', { code: 'invalid_request', message: 'Malformed JSON frame.' });
      return;
    }
    const parsed = CLIENT_API_SCHEMAS.unixRequestFrame.safeParse(raw);
    if (!parsed.success) {
      const id =
        raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string'
          ? (raw as { id: string }).id
          : 'invalid';
      this.#sendError(client, id, {
        code: 'invalid_request',
        message: `Invalid request envelope: ${parsed.error.message}`,
      });
      return;
    }
    const { id, method, params } = parsed.data;
    if (client.inFlight >= MAX_IN_FLIGHT_REQUESTS) {
      this.#sendError(client, id, {
        code: 'busy',
        message: 'Too many concurrent in-flight requests on this connection.',
        retryable: true,
      });
      return;
    }
    client.inFlight += 1;
    try {
      if (!client.negotiation) {
        await this.#handlePreHandshake(client, id, method, params);
        return;
      }
      if (method === 'protocol.hello') {
        this.#sendError(client, id, {
          code: 'invalid_request',
          message: 'protocol.hello already completed on this connection.',
        });
        return;
      }
      const minVersion = minimumClientApiVersion(method);
      if (!isClientApiVersionAtLeast(client.negotiation.version, minVersion)) {
        throw new ClientApiRpcError(
          'invalid_request',
          `Method "${method}" requires Client API ${minVersion} (negotiated ${client.negotiation.version}).`,
        );
      }
      const requiredCap = requiredClientApiCapability(method);
      if (requiredCap && !client.negotiation.capabilities.has(requiredCap)) {
        throw new ClientApiRpcError('unavailable', `Capability "${requiredCap}" was not negotiated.`);
      }
      if (STREAM_OPEN_METHODS.has(method)) {
        await this.#handleStreamOpen(client, id, method, params);
        return;
      }
      const expectedOpen = STREAM_CLOSE_OPEN_MAP.get(method);
      if (expectedOpen) {
        this.#handleStreamClose(client, id, expectedOpen, params);
        return;
      }
      const connection = createDaemonConnectionContext(
        client.connectionId,
        client.disconnectCleanups,
        (event, payload) => this.#writeFrame(client, { kind: 'event', event, payload }),
        () => client.closed,
      );
      const result = await this.options.rpc.invoke(this.options.localOwnerPrincipal, method, params, {
        protocolVersion: client.negotiation.version,
        connection,
      });
      if (!client.closed) this.#sendOk(client, id, result);
    } catch (error) {
      if (!client.closed) this.#sendError(client, id, toClientApiError(error));
    } finally {
      client.inFlight -= 1;
    }
  }

  async #handlePreHandshake(
    client: ClientConnection,
    id: string,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (method === 'daemon.shutdown') {
      const parsed = CLIENT_API_SCHEMAS.daemonShutdownParams.safeParse(params ?? {});
      if (parsed.success && parsed.data.mode === 'graceful' && parsed.data.whenIdle === true) {
        const result = await this.options.rpc.invoke(this.options.localOwnerPrincipal, method, parsed.data);
        if (!client.closed) this.#sendOk(client, id, result);
        return;
      }
      this.#sendError(client, id, {
        code: 'invalid_request',
        message: 'Before protocol.hello, only daemon.shutdown({ mode: "graceful", whenIdle: true }) is allowed.',
      });
      return;
    }
    if (method !== 'protocol.hello') {
      this.#sendError(client, id, {
        code: 'invalid_request',
        message: 'protocol.hello is required before other methods.',
      });
      return;
    }

    const hello = CLIENT_API_SCHEMAS.protocolHelloParams.safeParse(params ?? {});
    if (!hello.success) {
      this.#sendError(client, id, {
        code: 'invalid_request',
        message: `Invalid protocol.hello: ${hello.error.message}`,
      });
      return;
    }

    const proof = hello.data.launchEnvironmentProof;
    const mismatch = proof === undefined ? undefined : this.options.checkLaunchEnvironment?.(proof);
    if (mismatch) {
      this.#sendError(client, id, mismatch);
      return;
    }

    const negotiated = negotiateProtocolVersion(hello.data.minSupportedVersion, hello.data.protocolVersion);
    if (!negotiated.ok) {
      this.#sendError(client, id, {
        code: 'protocol_incompatible',
        message: negotiated.reason,
        retryable: false,
        details: {
          daemonProtocolVersion: CLIENT_API_VERSION,
          daemonMinSupportedVersion: CLIENT_API_MIN_SUPPORTED_VERSION,
          daemonVersion: this.options.daemonVersion,
          activeTurnCount: this.options.activeTurnCount(),
        },
      });
      this.#cleanupClient(client);
      // `end()` must follow the error frame, which jitter may still be holding back.
      if (client.jitter) client.jitter.enqueue(() => client.socket.end());
      else client.socket.end();
      return;
    }

    const eligibleCapabilities = isClientApiVersionAtLeast(negotiated.version, '1.1')
      ? this.options.capabilities
      : this.options.capabilities.filter((cap) => cap !== 'local_leases');
    const capabilities = negotiateCapabilities(eligibleCapabilities, hello.data.capabilities);
    client.negotiation = { version: negotiated.version, capabilities: new Set(capabilities) };
    if (client.handshakeTimer) clearTimeout(client.handshakeTimer);
    client.handshakeTimer = null;
    this.#sendOk(client, id, {
      protocolVersion: negotiated.version,
      daemonId: this.options.daemonId,
      daemonVersion: this.options.daemonVersion,
      daemonBuildId: this.options.daemonBuildId,
      pid: this.options.pid,
      capabilities,
      launchEnvironmentVerified: proof !== undefined && this.options.checkLaunchEnvironment ? true : undefined,
    });
  }

  async #handleStreamOpen(
    client: ClientConnection,
    id: string,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (client.streams.size + client.pendingStreams >= MAX_SUBSCRIPTIONS) {
      throw new ClientApiRpcError('busy', 'Maximum concurrent subscriptions reached on this connection.', {
        retryable: true,
      });
    }
    client.pendingStreams += 1;
    let registration: Awaited<ReturnType<DaemonRpc['openStream']>>;
    try {
      registration = await this.options.rpc.openStream(this.options.localOwnerPrincipal, method, params, {
        protocolVersion: client.negotiation?.version,
        connectionId: client.connectionId,
      });
    } finally {
      client.pendingStreams -= 1;
    }
    if (client.closed) {
      registration.start(() => undefined)();
      return;
    }
    const streamId = `sub-${++client.nextStreamSeq}`;
    const stream: ActiveStream = {
      streamId,
      method,
      slowConsumer: registration.slowConsumer,
      queue: [],
      closed: false,
      unsubscribe: () => undefined,
    };
    client.streams.set(streamId, stream);
    this.#sendOk(client, id, { ...registration.result, streamId });
    if (registration.initialEvent) {
      this.#enqueueStreamEvent(client, stream, registration.initialEvent);
    }
    stream.unsubscribe = registration.start((frame) => {
      this.#enqueueStreamEvent(client, stream, frame);
    });
    if (stream.closed || client.closed) stream.unsubscribe();
  }

  #handleStreamClose(
    client: ClientConnection,
    id: string,
    expectedOpen: string,
    params: Record<string, unknown> | undefined,
  ): void {
    const parsed = CLIENT_API_SCHEMAS.unixStreamUnsubscribeParams.safeParse(params ?? {});
    if (!parsed.success) {
      throw new ClientApiRpcError('invalid_request', `Invalid unsubscribe params: ${parsed.error.message}`);
    }
    const stream = client.streams.get(parsed.data.streamId);
    if (stream && stream.method === expectedOpen) this.#retireStream(client, stream);
    this.#sendOk(client, id, {});
  }

  #enqueueStreamEvent(client: ClientConnection, stream: ActiveStream, frame: StreamEventFrame): void {
    if (client.closed || stream.closed) return;
    if (!client.backpressured && stream.queue.length === 0) {
      this.#sendEvent(client, stream, frame);
      return;
    }
    const slow = enqueueStreamFrame(stream.queue, this.#maxStreamQueue, frame, stream.slowConsumer);
    if (slow) this.#sendEvent(client, stream, slow);
  }

  #flushStreams(client: ClientConnection): void {
    if (client.closed || client.backpressured) return;
    let progress = true;
    while (progress && !client.closed && !client.backpressured) {
      progress = false;
      for (const stream of [...client.streams.values()]) {
        if (stream.closed || stream.queue.length === 0) continue;
        progress = true;
        this.#sendEvent(client, stream, stream.queue.shift()!);
        if (client.closed || client.backpressured) break;
      }
    }
  }

  #sendEvent(client: ClientConnection, stream: ActiveStream, frame: StreamEventFrame): void {
    this.#writeFrame(client, { kind: 'event', streamId: stream.streamId, event: frame.event, payload: frame.payload });
    if (frame.terminal) this.#retireStream(client, stream);
  }

  #sendOk(client: ClientConnection, id: string, result: Record<string, unknown>): void {
    this.#writeFrame(client, { kind: 'response', id, ok: true, result });
  }

  #sendError(client: ClientConnection, id: string, error: ClientApiError): void {
    this.#writeFrame(client, { kind: 'response', id, ok: false, error });
  }

  #writeFrame(client: ClientConnection, frame: UnixResponseFrame | UnixEventFrame): void {
    if (client.closed || client.socket.destroyed) return;
    const encoded = `${JSON.stringify(frame)}\n`;
    const byteLen = Buffer.byteLength(encoded, 'utf8');
    // Skipping the frame instead would leave the client waiting for it, or reading a stream with a hole.
    if (byteLen > UNIX_MAX_OUTBOUND_FRAME_BYTES) {
      this.#dropClient(client, 'outbound_frame_too_large', {
        limit: UNIX_MAX_OUTBOUND_FRAME_BYTES,
        measured: byteLen,
      });
      return;
    }
    if (client.jitter) {
      client.jitter.enqueue(() => {
        if (!client.socket.destroyed) this.#flushFrame(client, encoded, byteLen);
      });
      return;
    }
    this.#flushFrame(client, encoded, byteLen);
  }

  #flushFrame(client: ClientConnection, encoded: string, byteLen: number): void {
    // The cap is evidence of a reader that stopped, so it counts what piles up, not the size of one message:
    // a snapshot larger than the cap must reach a client that is reading, with whatever is sent behind it.
    const unsent = client.socket.writableLength;
    if (unsent === 0) client.largestUnsentBytes = 0;
    const limit = this.#maxOutboundBufferBytes + client.largestUnsentBytes;
    if (unsent > limit) {
      this.#dropClient(client, 'outbound_backlog', { limit, measured: unsent });
      return;
    }
    client.largestUnsentBytes = Math.max(client.largestUnsentBytes, byteLen);
    const ok = client.socket.write(encoded, 'utf8');
    if (!ok && !client.backpressured) {
      client.backpressured = true;
      client.drainTimer = setTimeout(() => {
        if (!client.closed && client.backpressured) {
          this.#dropClient(client, 'drain_timeout', {
            limit: this.#drainTimeoutMs,
            measured: client.socket.writableLength,
          });
        }
      }, this.#drainTimeoutMs);
      client.drainTimer.unref?.();
    }
  }

  /** A guard closed this connection. The client only sees its socket close, so the reason is reported here. */
  #dropClient(
    client: ClientConnection,
    reason: DaemonClientDrop['reason'],
    sizes: Omit<DaemonClientDrop, 'reason' | 'connectionId'>,
  ): void {
    if (client.closed) return;
    this.#cleanupClient(client);
    client.socket.destroy();
    this.options.onClientDropped?.({ reason, connectionId: client.connectionId, ...sizes });
  }
}
