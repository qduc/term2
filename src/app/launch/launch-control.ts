/**
 * The control socket on an interactive session, and the two standalone control
 * clients. Discord talks only to a control socket, so it needs no host here.
 */
import { stderr, stdout } from 'node:process';
import { installationVersion } from '../../model/providers/fetch/logging-middleware.js';
import {
  createSessionDiscordSend,
  runControlCommand,
  runDiscordBridge,
  startDirectControlSocket,
  type ControlSessionMetadata,
  type DirectControlSocket,
  type DiscordSend,
} from '../../clients/control/index.js';
import type { WireSnapshot } from '../../protocol/wire.js';
import type { DirectApplication } from '../application.js';
import type { DirectControlSocketRequest } from './launch-types.js';

/** What the TUI shows and restarts with; the socket may live in this process or in the daemon. */
type ControlServer = Pick<DirectControlSocket['socket'], 'name' | 'socketPath' | 'discordInputEnabled'>;

export type DirectControlHold = { readonly drained: Promise<void>; release(): void };

/** The one socket on this process. `/bridge`, Discord send and session changes all act on it. */
export type DirectControlBridge = {
  /**
   * Discord authority for the tools of one session. It holds only while the socket
   * is bound to that session, so a session left behind by `/clear` cannot borrow
   * its successor's binding.
   */
  outbound(sessionId: string): {
    readonly discordSend: DiscordSend;
    isDiscordInputEnabled(): boolean;
  };
  readonly server: ControlServer | undefined;
  /** True when it came from the launch flag, which `/bridge disconnect` must not undo. */
  readonly isStartup: boolean;
  /** Opening a socket is optional, so failing to open one is reported, not raised. */
  attachAtStartup(sessionId: string, request: DirectControlSocketRequest): Promise<string>;
  connect(sessionId: string, name: string): Promise<ControlServer>;
  disconnect(): Promise<void>;
  /**
   * After a real session change. A socket that cannot follow closes and this
   * throws, so nothing keeps advertising the session the client just left.
   */
  rebind(sessionId: string): Promise<void>;
  /** Stops control input for a restart. The new process owns the socket name next. */
  hold(): DirectControlHold | undefined;
  /** Extra environment for the replacement process, so it can claim a socket held for it (daemon mode). */
  restartEnv?(): Readonly<Record<string, string>>;
  close(): Promise<void>;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Status metadata for a control socket; `root` is read per call because a daemon socket can follow a session elsewhere. */
export function controlMetadataFor(
  app: DirectApplication,
  root: () => string | null,
): (snapshot: WireSnapshot) => ControlSessionMetadata {
  return (snapshot) => {
    // The logical ID survives rollover; backing log and installed profile do not.
    const known = app.sessionDetails(snapshot.sessionId, snapshot.seq);
    return {
      workspaceRoot: root(),
      version: installationVersion,
      createdAt: known.createdAt,
      logPath: known.logPath,
      profileId: known.profileId,
      autoApproveMode: known.settings ? String(known.settings.get('shell.autoApproveMode')) : null,
      contextWindow: known.contextWindow(snapshot.model),
    };
  };
}

export function createDirectControlBridge(
  target: () => { readonly app: DirectApplication; readonly root: string },
): DirectControlBridge {
  let attached: DirectControlSocket | undefined;
  let boundSession: string | undefined;
  let startup = false;
  let connecting = false;

  const open = async (sessionId: string, name: string, discordInput: boolean): Promise<DirectControlSocket> => {
    const { app, root } = target();
    return startDirectControlSocket({
      host: app.host,
      principal: app.principal,
      sessionId,
      name,
      discordInput,
      metadata: controlMetadataFor(app, () => root),
    });
  };

  return {
    outbound: (sessionId) => ({
      discordSend: createSessionDiscordSend(
        () => attached?.socket ?? null,
        process.env.XDG_RUNTIME_DIR ?? '',
        sessionId,
      ),
      isDiscordInputEnabled: () => boundSession === sessionId && attached?.socket.discordSendEnabled === true,
    }),
    get server() {
      return attached?.socket;
    },
    get isStartup() {
      return startup;
    },
    async attachAtStartup(sessionId, { name, discordInput }) {
      try {
        attached = await open(sessionId, name, discordInput);
        boundSession = sessionId;
        startup = true;
        return `Control socket on: ${name} (pid ${process.pid})`;
      } catch (error) {
        return `Control socket off: ${messageOf(error)}`;
      }
    },
    async connect(sessionId, name) {
      if (attached || connecting) throw new Error('A control socket is already connected or connecting.');
      connecting = true;
      try {
        // Asking for the bridge by name is the opt-in to Discord input, as it is today.
        attached = await open(sessionId, name, true);
        boundSession = sessionId;
        return attached.socket;
      } finally {
        connecting = false;
      }
    },
    async disconnect() {
      const closing = attached;
      attached = undefined;
      boundSession = undefined;
      await closing?.close();
    },
    async rebind(sessionId) {
      const current = attached;
      if (!current) return;
      try {
        await current.rebind(sessionId);
        boundSession = sessionId;
      } catch (error) {
        attached = undefined;
        boundSession = undefined;
        startup = false;
        await current.close().catch(() => undefined);
        throw new Error(`Control socket closed: ${messageOf(error)}`);
      }
    },
    hold: () => attached?.socket.pauseMutations(),
    async close() {
      const closing = attached;
      attached = undefined;
      boundSession = undefined;
      await closing?.close();
    },
  };
}

export function launchControl(argv: readonly string[]): Promise<number> {
  return runControlCommand([...argv], stdout, stderr);
}

/** The bridge owns its signal lifecycle and reports a signal stop (130/143) through `process.exitCode`. */
export async function launchDiscord(argv: readonly string[]): Promise<number> {
  await runDiscordBridge([...argv]);
  return Number(process.exitCode ?? 0);
}
