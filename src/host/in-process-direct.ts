/** Direct host: one Session/store owner, protocol translation once, ordered multi-client fanout.
 * No adopted runtime and no fallback. Reconnect cursors require a real Session replay seam.
 */
import type { DirectSession } from '../session/facade-types.js';
import type { WireCommand } from '../protocol/wire.js';
import { applyDirectCommand } from '../protocol/commands.js';
import { DirectProtocolError } from '../protocol/errors.js';
import { directReplayView } from './in-process-direct-replay.js';
import type { DirectEventQueue } from './in-process-direct-queue.js';
import { DirectAttachment } from './in-process-direct-attachment.js';
import { deriveSnapshotSummary } from './server-projection.js';
import type {
  DirectConnection,
  DirectReplayConnection,
  DirectHost,
  DirectHostDeps,
  Principal,
  WorkspaceGrant,
} from './in-process-direct-types.js';

export type {
  DirectConnection,
  DirectReplayConnection,
  DirectHost,
  DirectHostDeps,
  Principal,
  WorkspaceGrant,
} from './in-process-direct-types.js';

/**
 * A session the principal may not read is left out of a list, not a failure of the
 * list. Grant failures come from the app's authority (DirectHostConfigError, surface
 * `authority`), matched by shape: the host does not import app code. A removed and
 * re-added root keeps its old sessions in the store's list under the new grant.
 */
/** The person's latest message time as a lifecycle-event field, absent when they never spoke. */
function humanTime(session: DirectSession): { readonly lastUserMessageAt?: string } {
  const at = session.lastHumanMessageAt();
  return at ? { lastUserMessageAt: at } : {};
}

function deniedByAuthority(error: unknown): boolean {
  if (error instanceof DirectProtocolError) return error.code === 'forbidden';
  return (
    error instanceof Error &&
    error.name === 'DirectHostConfigError' &&
    (error as { surface?: unknown }).surface === 'authority'
  );
}

function sessionWorkspace(session: DirectSession) {
  const capture = session.capture(() => undefined);
  try {
    return capture.state.workspace;
  } finally {
    capture.unsubscribe();
  }
}

function workspaceRoot(session: DirectSession): string {
  return sessionWorkspace(session).root;
}

/** Host owns the supplied store until dispose; each connection owns only its subscription. */
export function createDirectInProcessHost(deps: DirectHostDeps): DirectHost {
  const attachments = new Map<string, Promise<DirectAttachment>>();
  /** Every subscriber queue and its session, replay views included: they do not belong to an attachment. */
  const connections = new Map<DirectEventQueue, { sessionId: string; local: boolean }>();
  const creates = new Set<Promise<DirectSession>>();
  const closingSessions = new Map<string, { readonly done: Promise<void>; readonly policy: { revoke: boolean } }>();
  let disposed = false;
  let disposal: Promise<void> | null = null;
  const open = (): void => {
    if (disposed) throw new DirectProtocolError('closed', 'Host is closed.');
  };

  /** Attachments whose open has finished, so a grant change can close them without waiting. */
  const settled = new WeakMap<Promise<DirectAttachment>, DirectAttachment>();
  /** Connects and commands on a session that have started and not finished: an unattached close waits for them. */
  const inUse = new Map<string, number>();
  const attachSession = (session: DirectSession, knownWorkspace?: ReturnType<typeof sessionWorkspace>) => {
    const workspace = knownWorkspace ?? sessionWorkspace(session);
    const attachment = new DirectAttachment(session, {
      ...(deps.onSessionLifecycle || deps.closeUnattached
        ? {
            onProjectionUpdate: (snapshot, batch) => {
              // A turn, interaction or background task finishing with no client attached closes the session.
              closeWhenUnattached(session.id);
              deps.onSessionLifecycle?.({
                kind: 'snapshot',
                sessionId: session.id,
                workspace,
                snapshot,
                batch,
                ...humanTime(session),
              });
            },
          }
        : {}),
    });
    const autoDrain = deps.autoDrainBackgroundNotifications;
    if (typeof autoDrain === 'function' ? autoDrain(session.id) : autoDrain)
      session.enableBackgroundNotificationDelivery();
    return attachment;
  };

  /**
   * With `deps.closeUnattached` (the daemon), a live session closes once nothing uses it: no connection, no
   * connect or command in flight, and no running turn, open interaction or active background task, unless the
   * predicate vetoes it (a launch reservation still to attach, an ACP holder). The check runs on the next turn of
   * the event loop, so a client that reconnects at once, or a close and a turn's end landing together, are seen
   * as they settle; and it starts the close without yielding after deciding. The next open reads the log from disk.
   */
  const unattachedChecks = new Set<string>();
  function closeWhenUnattached(sessionId: string): void {
    if (!deps.closeUnattached || disposed || unattachedChecks.has(sessionId)) return;
    for (const connection of connections.values()) if (connection.sessionId === sessionId) return;
    unattachedChecks.add(sessionId);
    setImmediate(() => {
      unattachedChecks.delete(sessionId);
      if (disposed || (inUse.get(sessionId) ?? 0) > 0 || !idleAttachment(sessionId)) return;
      if (!deps.closeUnattached!(sessionId)) return;
      void release(sessionId).catch(() => undefined);
    });
  }
  async function using<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    inUse.set(sessionId, (inUse.get(sessionId) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const left = (inUse.get(sessionId) ?? 1) - 1;
      if (left > 0) inUse.set(sessionId, left);
      else inUse.delete(sessionId);
      closeWhenUnattached(sessionId);
    }
  }

  /**
   * The live attachment of `sessionId` when nothing uses it: no connection (live or replay) is open on it, it is
   * not closing, and it has no running turn, open interaction or active background task. Synchronous, so a
   * caller can start a close before anything else attaches.
   */
  function idleAttachment(sessionId: string): DirectAttachment | undefined {
    const pending = attachments.get(sessionId);
    const attached = pending ? settled.get(pending) : undefined;
    if (!attached || closingSessions.has(sessionId)) return undefined;
    for (const connection of connections.values()) if (connection.sessionId === sessionId) return undefined;
    const summary = deriveSnapshotSummary(attached.snapshot);
    if (summary.status === 'running' || summary.status === 'awaiting_interaction') return undefined;
    if (summary.activeBackgroundTaskCount > 0) return undefined;
    return attached;
  }

  async function attachment(id: string): Promise<DirectAttachment> {
    // A failed close still drops its attachment (release), so this open starts from disk either way.
    await closingSessions.get(id)?.done.catch(() => undefined);
    open();
    // A live session whose log can no longer be written as it knows it (another program changed the file, or
    // an append failed) is opened again from disk once nothing uses it, instead of handing out the stale one.
    if (idleAttachment(id) && deps.sessions.unwritable?.(id)) {
      // release() drops the attachment even when the session's own shutdown reports a failure, which a
      // session whose writer failed may well do; the fresh open below is what this caller needs.
      await release(id).catch(() => undefined);
      open();
    } else if (closingSessions.has(id)) {
      // Another caller started that close after this one's first wait: do not hand out the closing session.
      await closingSessions.get(id)!.done.catch(() => undefined);
      open();
    }
    let pending = attachments.get(id);
    if (!pending) {
      pending = deps.sessions.open(id).then((session) => {
        open();
        return attachSession(session);
      });
      attachments.set(id, pending);
      const original = pending;
      void pending.then(
        (attached) => settled.set(original, attached),
        () => {
          if (attachments.get(id) === original) attachments.delete(id);
        },
      );
    }
    return pending;
  }
  function connection(principal: Principal, attached: DirectAttachment): DirectConnection;
  function connection(principal: Principal, attached: DirectAttachment, fromSeq: number): DirectReplayConnection;
  function connection(
    principal: Principal,
    attached: DirectAttachment,
    fromSeq?: number,
  ): DirectConnection | DirectReplayConnection {
    open();
    const view = fromSeq === undefined ? attached.connect() : directReplayView(attached.session, fromSeq, attached);
    if (view.events.closed) throw new DirectProtocolError('internal_error', 'Session attachment failed.');
    connections.set(view.events, { sessionId: attached.session.id, local: principal.via === 'local' });
    view.events.onClose = () => {
      connections.delete(view.events);
      closeWhenUnattached(attached.session.id);
    };
    let closed = false;
    view.events.acks.seed(view.snapshot, fromSeq);
    const result = {
      sessionId: attached.session.id,
      get snapshot() {
        return view.snapshot;
      },
      ...('replay' in view ? { replay: view.replay } : {}),
      ...('cut' in view ? { cut: view.cut } : {}),
      // Native logs are not truncated. Read the head from the session, not the potentially failed projection.
      replayBounds: () => ({ earliestReplayableSequence: 1, latestSequence: attached.session.acceptedSequence() }),
      events: view.events,
      batches: () => view.events.batches(),
      acks: view.events.acks,
      async send(command: WireCommand): Promise<import('../protocol/wire.js').WireCommandResult> {
        if (closed || disposed || view.events.closed)
          return { ok: false, code: 'closed', message: 'Connection is closed.' };
        try {
          const readOnly =
            command.type === 'list_rewind_targets' ||
            command.type === 'preview' ||
            command.type === 'command_status' ||
            command.type === 'command_revision';
          await deps.authorize(principal, { kind: readOnly ? 'read' : 'write', sessionId: attached.session.id });
          if (closed || disposed || view.events.closed)
            return { ok: false, code: 'closed', message: 'Connection is closed.' };
          const outcome = await applyDirectCommand(attached.session, command, deps.capabilities?.(attached.session));
          view.events.acks.noteResult(command, outcome);
          return outcome;
        } catch (error) {
          if (error instanceof DirectProtocolError) return { ok: false, code: error.code, message: error.message };
          return { ok: false, code: 'internal_error', message: 'Host command failed.' };
        }
      },
      close() {
        if (!closed) {
          closed = true;
          view.events.close();
        }
      },
    };
    return result as DirectConnection | DirectReplayConnection;
  }
  async function release(sessionId: string, reason: 'closed' | 'workspace_revoked' = 'closed'): Promise<void> {
    const existing = closingSessions.get(sessionId);
    if (existing) {
      if (reason === 'workspace_revoked') existing.policy.revoke = true;
      return await existing.done;
    }
    const pending = attachments.get(sessionId);
    if (!pending) return;
    const policy = { revoke: reason === 'workspace_revoked' };
    const done = (async () => {
      const attached = await pending;
      const workspace = sessionWorkspace(attached.session);
      const lastSnapshot = attached.snapshot;
      let drained = false;
      try {
        await attached.session.close();
        drained = true;
      } finally {
        // Finish trusted streams (including replay) before detaching presentation.
        // Gateway readers retain discard semantics: a later grant change must not
        // expose a backlog from an already released attachment.
        for (const [events, connection] of [...connections]) {
          if (connection.sessionId !== sessionId) continue;
          if (drained && !policy.revoke && connection.local) events.finish();
          else events.close();
        }
        attached.close();
        if (attachments.get(sessionId) === pending) attachments.delete(sessionId);
        try {
          deps.onSessionLifecycle?.({
            kind: 'closed',
            sessionId,
            workspace,
            lastSnapshot,
            ...humanTime(attached.session),
          });
        } catch {
          // Index notification must never disrupt session cleanup.
        }
      }
    })();
    const closing = { policy, done };
    closingSessions.set(sessionId, closing);
    try {
      await done;
    } finally {
      if (closingSessions.get(sessionId) === closing) closingSessions.delete(sessionId);
    }
  }
  return {
    async closeSession(principal, sessionId) {
      open();
      await deps.authorize(principal, { kind: 'write', sessionId });
      await release(sessionId);
    },
    closeIfUnattached(sessionId) {
      closeWhenUnattached(sessionId);
    },
    connectionCount(sessionId) {
      let count = 0;
      for (const connection of connections.values()) if (connection.sessionId === sessionId) count += 1;
      return count;
    },
    async closeSessionIfUnused(principal, sessionId, unused) {
      open();
      await deps.authorize(principal, { kind: 'write', sessionId });
      open();
      // From here to release() starting the close, nothing yields.
      if (!idleAttachment(sessionId) || !unused()) return false;
      await release(sessionId);
      return true;
    },
    async closeWorkspaceSessions(root) {
      open();
      // Sessions already open start closing now, so none admits a turn under the old
      // grant while the in-flight work below is awaited.
      const early = [...attachments.entries()]
        .filter(([, pending]) => {
          const attached = settled.get(pending);
          return attached !== undefined && workspaceRoot(attached.session) === root;
        })
        .map(([sessionId]) => sessionId);
      const releases = early.map((sessionId) => release(sessionId, 'workspace_revoked'));
      // A create or open that began under the old grant settles into `attachments`; wait for it.
      await Promise.allSettled([...creates]);
      const pending = [...attachments.entries()].filter(([sessionId]) => !early.includes(sessionId));
      const opened = await Promise.allSettled(pending.map(([, attached]) => attached));
      const matching = pending.filter(([, attached], index) => {
        const result = opened[index]!;
        return result.status === 'fulfilled' && attachments.get(pending[index]![0]) === attached
          ? workspaceRoot(result.value.session) === root
          : false;
      });
      // One failed cleanup must not keep the others open; release() drops the attachment either way.
      releases.push(...matching.map(([sessionId]) => release(sessionId, 'workspace_revoked')));
      const closed = await Promise.allSettled(releases);
      return closed.length;
    },
    async listSessions(principal, cursor) {
      open();
      await deps.authorize(principal, { kind: 'list' });
      open();
      const page = await deps.sessions.list(cursor);
      const sessions: (typeof page.sessions)[number][] = [];
      for (const summary of page.sessions) {
        try {
          await deps.authorize(principal, { kind: 'read', sessionId: summary.id });
          sessions.push(summary);
        } catch (error) {
          if (!deniedByAuthority(error)) throw error;
        }
      }
      return { sessions, ...(page.cursor !== undefined ? { cursor: page.cursor } : {}) };
    },
    async previewAssistantInstructions(principal, grant, request) {
      open();
      if (!deps.previewAssistantInstructions)
        throw new DirectProtocolError('unavailable', 'Assistant-instruction preview is unavailable.');
      await deps.authorize(principal, { kind: 'create', grant });
      open();
      const workspace = await deps.resolveWorkspace(principal, grant);
      open();
      return deps.previewAssistantInstructions(workspace, request);
    },
    async createSession(principal, grant: WorkspaceGrant, options) {
      open();
      await deps.authorize(principal, { kind: 'create', grant });
      open();
      const workspace = await deps.resolveWorkspace(principal, grant);
      open();
      const model = deps.resolveDefaultModel ? await deps.resolveDefaultModel() : deps.defaultModel;
      open();
      const pending = deps.sessions.create(workspace, model, undefined, options);
      creates.add(pending);
      try {
        const created = await pending;
        open();
        if (attachments.has(created.id)) throw new Error('Store returned an existing session identity');
        const attached = attachSession(created, workspace);
        const ready = Promise.resolve(attached);
        settled.set(ready, attached);
        attachments.set(created.id, ready);
        return connection({ ...principal }, attached);
      } finally {
        creates.delete(pending);
      }
    },
    connect: (async (principal: Principal, sessionId: string, fromSeq?: number) => {
      open();
      return await using(sessionId, async () => {
        await deps.authorize(principal, { kind: 'read', sessionId });
        open();
        if (fromSeq !== undefined && (!Number.isSafeInteger(fromSeq) || fromSeq < 0)) {
          throw new DirectProtocolError('invalid_command', 'Invalid durable replay cursor.');
        }
        const attached = await attachment(sessionId);
        return fromSeq === undefined
          ? connection({ ...principal }, attached)
          : connection({ ...principal }, attached, fromSeq);
      });
    }) as DirectHost['connect'],
    async sendCommand(principal, sessionId, command) {
      open();
      try {
        const readOnly =
          command.type === 'list_rewind_targets' ||
          command.type === 'preview' ||
          command.type === 'command_status' ||
          command.type === 'command_revision';
        return await using(sessionId, async () => {
          await deps.authorize(principal, { kind: readOnly ? 'read' : 'write', sessionId });
          open();
          const attached = await attachment(sessionId);
          open();
          return await applyDirectCommand(attached.session, command, deps.capabilities?.(attached.session));
        });
      } catch (error) {
        if (error instanceof DirectProtocolError) return { ok: false, code: error.code, message: error.message };
        return { ok: false, code: 'internal_error', message: 'Host command failed.' };
      }
    },
    dispose() {
      if (!disposal) {
        disposed = true;
        disposal = (async () => {
          await Promise.allSettled([...creates]);
          const results = await Promise.allSettled([...attachments.values()]);
          for (const result of results) if (result.status === 'fulfilled') result.value.close();
          attachments.clear();
          for (const events of [...connections.keys()]) events.close();
          await deps.sessions.close();
        })();
      }
      return disposal;
    },
  };
}
