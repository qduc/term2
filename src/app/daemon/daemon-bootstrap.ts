/**
 * Local client bootstrap & race-safe daemon auto-start (`transport-unix.md` §4.3).
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import {
  CLIENT_API_CAPABILITIES,
  CLIENT_API_SCHEMAS,
  type ClientApiError,
  type ProtocolWelcomeResult,
  type UnixResponseFrame,
} from '../../protocol/client-api/client-api-schema.js';
import { CLIENT_API_MIN_SUPPORTED_VERSION, CLIENT_API_VERSION } from '../../protocol/client-api/version-negotiation.js';
import { installationVersion } from '../../model/providers/fetch/logging-middleware.js';
import { probeSocketConnectable, resolveDaemonPaths, verifySocketOwnership } from './daemon-paths.js';
import { buildDaemonEnv, createLaunchEnvironmentProof } from './launches/launch-environment.js';

const AUTO_START_DEADLINE_MS = 10_000;
const LAUNCH_ENVIRONMENT_UNVERIFIED =
  'the running term2 daemon cannot verify this launch environment; stop it with `term2 daemon stop` and retry';
/** How long an auto-started daemon stays up with no client, session, turn or background task. */
const AUTO_START_IDLE_EXIT_MS = 600_000;
/**
 * Pause between connect attempts while a spawned daemon starts. A cold start takes 0.5-0.7 s, and a
 * failed connect to a missing socket is one cheap syscall, so a fixed short poll finds the socket
 * within ~20 ms of the bind. The earlier 25/50/100/200 ms backoff reached 575 ms and then 775 ms, so a
 * daemon that bound at 590 ms was found at 775 ms: ~100 ms lost per cold start on average, per launch.
 */
const AUTO_START_POLL_MS = 20;

export type DaemonBootstrapOptions = {
  readonly clientKind: string;
  readonly clientVersion?: string;
  readonly protocolVersion?: string;
  readonly minSupportedVersion?: string;
  readonly capabilities?: readonly string[];
  readonly socketPath?: string;
  readonly conversationsDir?: string;
  readonly stateDir?: string;
  readonly cliEntrypoint?: string;
  readonly allowAutoStart?: boolean;
  readonly allowIdleUpgrade?: boolean;
  readonly deadlineMs?: number;
  readonly checkLaunchEnvironment?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Told when a daemon of another term2 version stays in use because it is busy. */
  readonly onNotice?: (message: string) => void;
};

export type ConnectedDaemonSocket = {
  readonly socket: net.Socket;
  readonly socketPath: string;
  readonly welcome: ProtocolWelcomeResult;
};

/** A spawned daemon candidate. `exited()` turns true once it has exited, or failed to start. */
type DaemonCandidate = { exited(): boolean };

function spawnDetachedDaemon(
  socketPath: string,
  options: { cliEntrypoint?: string; conversationsDir?: string; stateDir?: string; env: NodeJS.ProcessEnv },
): DaemonCandidate {
  const entry = options.cliEntrypoint ?? process.argv[1];
  if (!entry) throw new Error('Cannot determine term2 CLI entrypoint for daemon auto-start.');
  // An auto-started daemon exits after ten idle minutes (D017); `term2 daemon` run by hand does not.
  const args = [entry, 'daemon', '--socket', socketPath, '--idle-exit-ms', String(AUTO_START_IDLE_EXIT_MS)];
  if (options.stateDir) args.push('--state-dir', options.stateDir);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: buildDaemonEnv(options.env, { conversationsDir: options.conversationsDir, socketPath }),
  });
  let exited = false;
  // An unref'd child's listeners keep nothing alive. 'error' (it could not be spawned) also stops an
  // unhandled-error crash of this client.
  child.once('exit', () => {
    exited = true;
  });
  child.once('error', () => {
    exited = true;
  });
  child.unref();
  return { exited: () => exited };
}

function connectRawSocket(socketPath: string): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const onError = (error: Error) => {
      socket.off('connect', onConnect);
      reject(error);
    };
    const onConnect = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

export function sendSingleRpc(
  socket: net.Socket,
  id: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<UnixResponseFrame> {
  return new Promise<UnixResponseFrame>((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Timed out waiting for daemon response to ${method}.`)));
    }, timeoutMs);
    timer.unref?.();

    const onError = (error: Error) => finish(() => reject(error));
    const onClose = () => finish(() => reject(new Error(`Daemon closed socket during ${method}.`)));
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const frame = CLIENT_API_SCHEMAS.unixFrame.parse(JSON.parse(line));
          if (frame.kind === 'event') continue;
          if (frame.kind !== 'response' || frame.id !== id) {
            finish(() => reject(new Error(`Unexpected frame for ${method}.`)));
            return;
          }
          const remainder = buffer;
          buffer = '';
          finish(() => {
            if (remainder.length > 0) {
              socket.pause();
              socket.unshift(Buffer.from(remainder, 'utf8'));
            }
            resolve(frame);
          });
          return;
        } catch (error) {
          finish(() => reject(error));
          return;
        }
      }
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    // A previous call may have paused the socket to hand unread frames on; this call reads them.
    socket.resume();
    socket.write(`${JSON.stringify({ kind: 'request', id, method, params })}\n`, 'utf8');
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForSocketExit(socketPath: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeSocketConnectable(socketPath, 150))) return;
    await sleep(50);
  }
}

type DialedSocket = Pick<ConnectedDaemonSocket, 'socket' | 'socketPath'>;

async function dialWithAutoStart(
  resolveSocketPath: () => string,
  options: {
    readonly allowAutoStart: boolean;
    readonly deadlineMs: number;
    readonly cliEntrypoint?: string;
    readonly conversationsDir?: string;
    readonly stateDir?: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<DialedSocket> {
  const connect = async (socketPath: string): Promise<DialedSocket> => {
    verifySocketOwnership(socketPath);
    return { socket: await connectRawSocket(socketPath), socketPath };
  };
  const socketPath = resolveSocketPath();
  try {
    return await connect(socketPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!options.allowAutoStart || (code !== 'ENOENT' && code !== 'ECONNREFUSED')) {
      throw error;
    }
  }

  const deadline = Date.now() + options.deadlineMs;
  const spawnOptions = {
    cliEntrypoint: options.cliEntrypoint,
    conversationsDir: options.conversationsDir,
    stateDir: options.stateDir,
    env: options.env,
  };
  const candidate = spawnDetachedDaemon(socketPath, spawnOptions);

  let respawned = false;
  while (Date.now() < deadline) {
    await sleep(AUTO_START_POLL_MS);
    // The lock winner may have published a socket in another XDG runtime directory since we started.
    const currentPath = resolveSocketPath();
    try {
      return await connect(currentPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
      // Peer draining race recovery (`transport-unix.md` §4.3): our candidate exited, typically because
      // a draining daemon still held the lock, and nothing listens. Spawn one more. While it is alive it
      // is still starting (400–700 ms), and a second one would only lose the lock to it.
      if (!respawned && candidate.exited() && Date.now() + 500 < deadline) {
        respawned = true;
        spawnDetachedDaemon(socketPath, spawnOptions);
      }
    }
  }
  throw new Error(`Timed out waiting ${options.deadlineMs}ms for term2 daemon socket at ${socketPath}`);
}

type HandshakeAttempt = (
  replacementSocketPath?: string,
  upgradeProbe?: boolean,
) => Promise<
  | { readonly ok: true; readonly connected: ConnectedDaemonSocket }
  | { readonly ok: false; readonly error: ClientApiError; readonly socketPath: string }
>;

/**
 * A daemon started by another term2 installation (an upgrade or downgrade) speaks a compatible
 * protocol but runs that installation's code. Before the flip an upgrade took effect at the
 * next launch; to keep that, an idle daemon is shut down and this client's own is started.
 * Status screens for turns, background tasks and other clients. Legacy whenIdle rechecks
 * work but not attachments, so a client that attaches after the status check can disconnect.
 */
async function replaceIdleDaemonOfOtherVersion(
  connected: ConnectedDaemonSocket,
  attemptHandshake: HandshakeAttempt,
): Promise<ConnectedDaemonSocket | undefined> {
  try {
    const status = await sendSingleRpc(connected.socket, 'version-status-1', 'daemon.status', {});
    const counts = status.ok ? (status.result as Record<string, unknown>) : {};
    const idle =
      status.ok &&
      counts['activeTurnCount'] === 0 &&
      counts['activeBackgroundTaskCount'] === 0 &&
      typeof counts['attachedClientCount'] === 'number' &&
      counts['attachedClientCount'] <= 1;
    if (idle) {
      const shutdown = await sendSingleRpc(connected.socket, 'version-shutdown-1', 'daemon.shutdown', {
        mode: 'graceful',
        whenIdle: true,
      });
      if (shutdown.ok) {
        connected.socket.destroy();
        await waitForSocketExit(connected.socketPath, 3_000);
        const next = await attemptHandshake(connected.socketPath);
        if (next.ok) return next.connected;
        throw new Error(`Term2 daemon handshake failed (${next.error.code}): ${next.error.message}`);
      }
    }
  } catch (error) {
    if (connected.socket.destroyed) throw error;
    // The old daemon could not be asked.
  }
  return undefined;
}

export async function connectOrStartDaemon(options: DaemonBootstrapOptions): Promise<ConnectedDaemonSocket> {
  const env = options.env ?? process.env;
  const pathOptions = {
    ...(options.socketPath ? { socketPath: options.socketPath } : {}),
    ...(options.conversationsDir ? { conversationsDir: options.conversationsDir } : {}),
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    env,
  };
  const { conversationsDir, stateDir } = resolveDaemonPaths(pathOptions);
  const resolveSocketPath = () => resolveDaemonPaths(pathOptions).socketPath;
  const allowAutoStart = options.allowAutoStart !== false;
  const allowIdleUpgrade = options.allowIdleUpgrade !== false;
  const deadlineMs = options.deadlineMs ?? AUTO_START_DEADLINE_MS;
  const clientVersion = options.clientVersion ?? installationVersion;
  const capabilities = options.capabilities ?? [...CLIENT_API_CAPABILITIES];

  const attemptHandshake: HandshakeAttempt = async (replacementSocketPath, upgradeProbe = false) => {
    // Deliberate replacement preserves the old endpoint even after shutdown removes its pointer.
    const resolveEndpoint = replacementSocketPath ? () => replacementSocketPath : resolveSocketPath;
    const { socket, socketPath } = await dialWithAutoStart(resolveEndpoint, {
      allowAutoStart: allowAutoStart && !upgradeProbe,
      deadlineMs,
      cliEntrypoint: options.cliEntrypoint,
      conversationsDir,
      stateDir,
      env,
    });
    const requireProof = options.checkLaunchEnvironment && !upgradeProbe;
    try {
      const response = await sendSingleRpc(socket, 'hello-1', 'protocol.hello', {
        protocolVersion: options.protocolVersion ?? CLIENT_API_VERSION,
        minSupportedVersion: options.minSupportedVersion ?? CLIENT_API_MIN_SUPPORTED_VERSION,
        clientKind: options.clientKind,
        clientVersion,
        capabilities: [...capabilities],
        launchEnvironmentProof: requireProof ? createLaunchEnvironmentProof(env, conversationsDir) : undefined,
      });
      if (!response.ok) {
        socket.destroy();
        return { ok: false, error: response.error, socketPath };
      }
      const welcome = CLIENT_API_SCHEMAS.protocolWelcomeResult.parse(response.result);
      if (requireProof && !welcome.launchEnvironmentVerified) {
        socket.destroy();
        return { ok: false, error: { code: 'invalid_request', message: LAUNCH_ENVIRONMENT_UNVERIFIED }, socketPath };
      }
      return { ok: true, connected: { socket, socketPath, welcome } };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  };

  const first = await attemptHandshake();
  if (first.ok) {
    if (first.connected.welcome.daemonVersion === clientVersion || !allowIdleUpgrade || !allowAutoStart) {
      return first.connected;
    }
    const next = await replaceIdleDaemonOfOtherVersion(first.connected, attemptHandshake);
    if (next) return next;
    options.onNotice?.(
      `the running term2 daemon is version ${first.connected.welcome.daemonVersion} and this term2 is ${clientVersion}; ` +
        'it is in use (an active turn or another attached client), so it keeps serving until you run term2 daemon stop',
    );
    return first.connected;
  }

  if (options.checkLaunchEnvironment && first.error.code === 'invalid_request') {
    // Legacy daemons can reject the proof format or omit verification in their welcome. A
    // proofless hello may identify one for idle replacement, but must never back a launch.
    if (allowIdleUpgrade && allowAutoStart) {
      const probe = await attemptHandshake(first.socketPath, true).catch(() => undefined);
      if (probe?.ok) {
        const candidate = probe.connected;
        try {
          if (candidate.welcome.daemonVersion !== clientVersion) {
            const next = await replaceIdleDaemonOfOtherVersion(candidate, attemptHandshake);
            if (next) return next;
            throw new Error(
              `the running term2 daemon (${candidate.welcome.daemonVersion}) cannot verify this launch environment ` +
                'and could not be replaced while idle; retry when it is idle, or stop it with `term2 daemon stop`',
            );
          }
        } finally {
          candidate.socket.destroy();
        }
      }
    }
    throw new Error(LAUNCH_ENVIRONMENT_UNVERIFIED);
  }

  if (
    first.error.code === 'protocol_incompatible' &&
    allowIdleUpgrade &&
    allowAutoStart &&
    first.error.details?.['activeTurnCount'] === 0
  ) {
    // Transport spec §4.3: attempt one idle graceful shutdown recovery + respawn.
    try {
      verifySocketOwnership(first.socketPath);
      const recoverySocket = await connectRawSocket(first.socketPath);
      try {
        const shutdownRes = await sendSingleRpc(recoverySocket, 'upgrade-shutdown-1', 'daemon.shutdown', {
          mode: 'graceful',
          whenIdle: true,
        });
        if (shutdownRes.ok) {
          recoverySocket.destroy();
          await waitForSocketExit(first.socketPath, 3_000);
          const second = await attemptHandshake(first.socketPath);
          if (second.ok) return second.connected;
          throw new Error(`Term2 daemon protocol mismatch (${second.error.code}): ${second.error.message}`);
        }
      } finally {
        recoverySocket.destroy();
      }
    } catch {
      // Fall through to report the original actionable mismatch error.
    }
  }

  throw new Error(`Term2 daemon handshake failed (${first.error.code}): ${first.error.message}`);
}
