/**
 * App-layer composition helper wiring a host `SessionIndex` and workspace grant notifications
 * for `term2 serve` (and the singleton daemon HTTP binding).
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { DirectHostLifecycleEvent, Principal } from '../../host/in-process-direct-types.js';
import type { ServerWorkspaces } from '../../host/server-contracts.js';
import { createSessionIndex, type SessionIndex, type SessionIndexRecord } from '../../host/daemon/session-index.js';
import type { DirectApplication } from '../application.js';
import { serverWorkspaceAdministration, type DirectWorkspaceAuthority } from '../host-config/workspace-authority.js';

export type ServeSessionIndexBundle = {
  readonly index: SessionIndex;
  readonly workspaces: Required<ServerWorkspaces>;
  readonly observeLifecycle: (event: DirectHostLifecycleEvent) => void;
};

/**
 * Resolve HTTP/web visibility for a session index record.
 * Never exposes `workspaceRoot` over HTTP (transport-http-sse.md §1).
 * For unbound local sessions (`binding === undefined`), allows the local owner iff an active
 * grant covers `record.workspaceRoot` (Decision D007).
 */
function resolveServeVisibility(
  grants: DirectWorkspaceAuthority,
  ownerUserId: string,
  principal: Principal,
  record: SessionIndexRecord,
) {
  if (principal.userId !== ownerUserId) return { visible: false as const };
  if (record.binding) {
    if (record.binding.client !== principal.userId) return { visible: false as const };
    try {
      const grant = grants.resolveGrant(principal, record.binding.id);
      return { visible: true as const, workspaceId: grant.workspaceId };
    } catch {
      return { visible: false as const };
    }
  }
  for (const alias of grants.list(principal)) {
    try {
      const grant = grants.resolveGrant(principal, alias.workspaceId);
      const { workspace } = grants.resolveWorkspace(principal, grant);
      if (workspace.root === record.workspaceRoot) {
        return { visible: true as const, workspaceId: alias.workspaceId };
      }
    } catch {
      // Skip invalid/inaccessible grants.
    }
  }
  return { visible: false as const };
}

export function createServeSessionIndex(options: {
  readonly app: DirectApplication;
  readonly grants: DirectWorkspaceAuthority;
  readonly ownerUserId: string;
  readonly closeWorkspaceSessions: (root: string) => Promise<number>;
}): ServeSessionIndexBundle {
  const { app, grants, ownerUserId, closeWorkspaceSessions } = options;
  const index = createSessionIndex({
    listStored: () => app.listStoredSessions(),
    resolveBinding(sessionId) {
      try {
        const details = app.sessionDetails(sessionId);
        return { binding: details.binding, createdAt: details.createdAt, updatedAt: details.updatedAt };
      } catch {
        return null;
      }
    },
    resolveVisibility: (principal, record) => resolveServeVisibility(grants, ownerUserId, principal, record),
  });
  const workspaces = serverWorkspaceAdministration(grants, closeWorkspaceSessions, {
    onRevoked: (root) => index.notifyWorkspaceRevoked(root),
    onGranted: (principal, root) => index.notifyWorkspaceGranted(principal, root),
  });
  return {
    index,
    workspaces,
    observeLifecycle: (event) => index.observeLifecycle(event),
  };
}

const LOGICAL_ID = /^conv_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A separate marker per logical ID avoids lost updates from concurrent deletions. */
export function createWebHistoryTombstones(directory: string) {
  const root = path.resolve(directory);
  // serve holds an exclusive state-directory lock for the lifetime of this store.
  // Load once so pagination and live updates never stat every conversation.
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const deleted = new Set(readdirSync(root).filter((id) => LOGICAL_ID.test(id)));
  const listeners = new Set<(id: string) => void>();
  function marker(id: string): string {
    if (!LOGICAL_ID.test(id)) throw new Error('invalid logical conversation ID');
    return path.join(root, id);
  }
  return {
    has(id: string): boolean {
      return deleted.has(id);
    },
    subscribe(listener: (id: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add(id: string): void {
      const file = marker(id);
      if (deleted.has(id)) return;
      let fd: number;
      try {
        fd = openSync(file, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        fd = openSync(file, 'r');
      }
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const dir = openSync(root, 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
      deleted.add(id);
      for (const listener of listeners) listener(id);
    },
  };
}
