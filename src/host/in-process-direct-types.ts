/** Direct in-process host boundary. `Principal` and `WorkspaceGrant` live in index.ts. */
import type {
  DirectSession,
  DirectSessionCreateOptions,
  DirectSessionState,
  DirectSessionStore,
} from '../session/facade-types.js';
import type { Principal, WorkspaceGrant } from './index.js';
import type { WireCommand, WireCommandResult, WireEvent, WireSnapshot } from '../protocol/wire.js';
import type { DirectCommandCapabilities } from '../protocol/capabilities.js';
import type { WireEventBatch } from './in-process-direct-queue.js';
import type { SessionAcks } from './session-acks.js';
import type {
  AssistantInstructionsPreviewRequest,
  AssistantInstructionsPreviewResult,
} from '../shared/contracts/assistant-instructions.js';

export type { Principal, WorkspaceGrant } from './index.js';
export interface DirectConnection {
  readonly sessionId: string;
  readonly snapshot: WireSnapshot;
  readonly events: AsyncIterable<WireEvent>;
  /**
   * The same stream as `events`, one batch per Session publication, for the direct-wire-v2 format. A connection
   * has one consumer: `events` or this. Hosts that cannot report publication boundaries omit it.
   */
  readonly batches?: () => AsyncIterable<WireEventBatch>;
  /** The current snapshot and the last publication it contains, read together. Omitted where `batches` is. */
  readonly cut?: () => { readonly snapshot: WireSnapshot; readonly ordinal: number };
  /** Durable replay bounds, independent of this connection's observation progress. */
  readonly replayBounds?: () => { readonly earliestReplayableSequence: number; readonly latestSequence: number };
  /**
   * Accepted/settled primitives over this connection's applied state (`awaitAccepted`, `awaitSeq`,
   * `awaitSettled`; D018). Present on every host connection; optional for test doubles.
   */
  readonly acks?: SessionAcks;
  /** Optional remote-host close reason so clients distinguish terminal close/revocation from retryable drops. */
  readonly closeReason?: () => 'closed' | 'daemon_shutdown' | 'workspace_revoked' | 'transport_lost' | null;
  send(command: WireCommand): Promise<WireCommandResult>;
  /** Unsubscribe only; closing a connection never cancels or closes the Session. */
  close(): void;
}
/** Reconnect retains client state at replay.fromSeq. Consume the accepted tail before live events.
 * A host may send a cut-state sync after the tail. The connection has no initial snapshot. */
export type DirectReplayConnection = Omit<DirectConnection, 'snapshot' | 'cut'> & {
  readonly snapshot: null;
  /** toSeq is null when the transport does not report where replay ends and live streaming begins. */
  readonly replay: { readonly fromSeq: number; readonly toSeq: number | null };
};
export interface DirectHost {
  listSessions(principal: Principal, cursor?: string): ReturnType<DirectSessionStore['list']>;
  /** Read-only prompt composition for a currently authorized workspace; creates no Session. */
  previewAssistantInstructions?(
    principal: Principal,
    grant: WorkspaceGrant,
    request: AssistantInstructionsPreviewRequest,
  ): Promise<AssistantInstructionsPreviewResult>;
  createSession(
    principal: Principal,
    grant: WorkspaceGrant,
    options?: DirectSessionCreateOptions & { readonly freshDesk?: true },
  ): Promise<DirectConnection>;
  connect(principal: Principal, sessionId: string): Promise<DirectConnection>;
  connect(principal: Principal, sessionId: string, fromSeq: number): Promise<DirectReplayConnection>;
  /** Dispatch a command directly against a session without allocating an event subscriber queue. */
  sendCommand?(principal: Principal, sessionId: string, command: WireCommand): Promise<WireCommandResult>;
  /** Releases a live Session; trusted local streams receive their accepted backlog before EOF. Retained logs remain reopenable. */
  closeSession?(principal: Principal, sessionId: string): Promise<void>;
  /**
   * Closes a live Session only when nothing uses it: no connection (live or replay) is open on it,
   * it has no running turn, open interaction or active background task, and `unused()` holds.
   * The check and the start of the close happen without yielding, so no attach or open lands
   * between them. Resolves whether it closed.
   */
  closeSessionIfUnused?(principal: Principal, sessionId: string, unused: () => boolean): Promise<boolean>;
  /** Closes `sessionId` soon if `closeUnattached` is set and nothing uses it (see `DirectHostDeps.closeUnattached`). */
  closeIfUnattached?(sessionId: string): void;
  /** How many connections (live and replay subscribers) are open on a session now. */
  connectionCount?(sessionId: string): number;
  /**
   * Close every live Session whose workspace root is `root`, including ones still
   * opening or being created, and cancel their running work. Used after the root's
   * grant changes, so a reopen re-derives authority from the grant. No principal:
   * the caller has already authorized the grant change. Returns how many closed.
   */
  closeWorkspaceSessions?(root: string): Promise<number>;
  /** Host shutdown owns runtime/store disposal; no persisted domain-close is implied. */
  dispose(): Promise<void>;
}
export type DirectAccess =
  | { readonly kind: 'list' }
  | { readonly kind: 'create'; readonly grant: WorkspaceGrant }
  | { readonly kind: 'read' | 'write'; readonly sessionId: string };
export type DirectHostLifecycleEvent =
  | {
      readonly kind: 'snapshot';
      readonly sessionId: string;
      readonly workspace: DirectSessionState['workspace'];
      readonly snapshot: WireSnapshot;
      readonly batch: WireEventBatch | null;
      /** Accepted time of the person's latest message; the list index orders by it, not by activity. */
      readonly lastUserMessageAt?: string;
    }
  | {
      readonly kind: 'closed';
      readonly sessionId: string;
      readonly workspace: DirectSessionState['workspace'];
      readonly lastSnapshot: WireSnapshot;
      readonly lastUserMessageAt?: string;
    };
export type DirectHostDeps = {
  readonly sessions: DirectSessionStore;
  readonly defaultModel: DirectSessionState['model'];
  /**
   * Current global default for a newly created session. Serve overrides this so a
   * model changed through the browser's settings API reaches the next new chat;
   * otherwise the launch-time `defaultModel` still applies.
   */
  readonly resolveDefaultModel?: () => DirectSessionState['model'] | Promise<DirectSessionState['model']>;
  /** Required on every operation, including command sends; no implicit local/remote allow. */
  authorize(principal: Principal, access: DirectAccess): void | Promise<void>;
  /** Validates the grant and returns a workspace; no unchecked path from a client. */
  resolveWorkspace(
    principal: Principal,
    grant: WorkspaceGrant,
  ): DirectSessionState['workspace'] | Promise<DirectSessionState['workspace']>;
  /** App-owned shared prompt composition; this callback must not create a Session or contact a model. */
  readonly previewAssistantInstructions?: (
    workspace: DirectSessionState['workspace'],
    request: AssistantInstructionsPreviewRequest,
  ) => Promise<AssistantInstructionsPreviewResult>;
  /** Actual M3/M4 operations, if installed. Missing operations fail unavailable. */
  capabilities?(session: DirectSession): DirectCommandCapabilities;
  /** Launch policy: enable Session-owned delivery for this runtime, once, after admission. */
  readonly autoDrainBackgroundNotifications?: boolean | ((sessionId: string) => boolean);
  /** Optional lifecycle observer feeding a host-owned SessionIndex without reading logs. */
  readonly onSessionLifecycle?: (event: DirectHostLifecycleEvent) => void;
  /**
   * Close a live session once nothing uses it (no connection, no connect or command in flight, no running turn,
   * open interaction or active background task), unless this returns false for it. Unset: sessions stay live
   * until closed explicitly. The daemon sets it (worth-revisiting item 12).
   */
  readonly closeUnattached?: (sessionId: string) => boolean;
};
