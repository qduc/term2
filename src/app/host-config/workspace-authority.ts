import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import type { Principal, WorkspaceGrant } from '../../host/index.js';
import type { ServerWorkspaces } from '../../host/server-contracts.js';
import type { Workspace } from '../../tools/index.js';
import { DirectCandidateRegistry } from './workspace-candidates.js';
import type { CandidateBrowse, CandidateValidation } from './workspace-candidates.js';
import { DirectHostConfigError, requirePrincipal } from './host-config-error.js';
import {
  canonicalizeUse,
  grantFromInput,
  inspectRestoredRoot,
  loadDynamicGrants,
  requireCanonicalDirectory,
  requireStateDirectory,
  saveDynamicGrants,
} from './workspace-grants.js';
import type { GrantRecord, SshGrantTarget, WorkspaceAccess, WorkspaceKind } from './workspace-grants.js';
import { scanDirectoryEntries } from '../file-service.js';
import { addServeSshWorkspace } from '../remote/remote-context.js';
import { listConfiguredSSHHosts } from '../remote/remote-config.js';

export type { WorkspaceAccess, WorkspaceKind, SshGrantTarget, GrantRecord } from './workspace-grants.js';
export type { CandidateBrowse, CandidateValidation } from './workspace-candidates.js';

export type WorkspaceAlias = { workspaceId: string; label: string; access: WorkspaceAccess; kind?: WorkspaceKind };
export type CandidateSelection = {
  workspaceId: string;
  displayName: string;
  binding: {
    /** Wire-only id. Not a Session and not stored. */
    sessionId: string;
    ownerUserId: string;
    workspaceId: string;
    grantVersion: number;
    canonicalRoot: string;
    access: WorkspaceAccess;
  };
};
/** What a grant change leaves behind. `root` is for closing live sessions in-process; it never goes on the wire. */
export type WorkspaceGrantChange = {
  readonly workspace: WorkspaceAlias;
  readonly root: string;
  readonly grantVersion: number;
};
export type WorkspaceAuthorityResult = {
  readonly workspace: Workspace;
  readonly workspaceId: string;
  readonly grantVersion: number;
};
export type DirectWorkspaceGrantInput = {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly label: string;
  readonly root: string;
  readonly access: WorkspaceAccess;
  readonly kind?: WorkspaceKind;
};

/**
 * Persisted workspace grants for one direct process.
 * One canonical root has one grant. Selection never changes an existing grant's access;
 * only `changeGrantAccess` does, and widening there needs the same write permission as a
 * read & write selection. `removeGrant` and `changeGrantAccess` edit dynamic grants only.
 * Neither closes live sessions: the caller must release sessions under the returned
 * root so they reopen through `resolveStoredRoot` with the new authority.
 * Dynamic grants go only to `stateDirectory/direct-workspace-grants.json`.
 * Session ownership is `{ client: ownerUserId, id: workspaceId }` on the direct log, not this file.
 */
export class DirectWorkspaceAuthority {
  readonly #allowWrite: boolean;
  readonly #stateDirectory?: string;
  readonly #grants = new Map<string, GrantRecord>();
  readonly #candidates: DirectCandidateRegistry;
  #issuedVersion = 1;

  constructor(options: {
    readonly allowWrite: boolean;
    readonly staticGrants?: readonly DirectWorkspaceGrantInput[];
    readonly stateDirectory?: string;
    readonly now?: () => number;
  }) {
    this.#allowWrite = options.allowWrite;
    this.#candidates = new DirectCandidateRegistry(options.now);
    for (const input of options.staticGrants ?? []) this.#addStatic(input);
    if (options.stateDirectory !== undefined) {
      this.#stateDirectory = requireStateDirectory(options.stateDirectory);
      for (const grant of loadDynamicGrants(this.#stateDirectory)) {
        if (grant.kind !== 'ssh') inspectRestoredRoot(grant.root);
        this.#insert(grant);
        this.#issuedVersion = Math.max(this.#issuedVersion, grant.grantVersion);
      }
    }
  }

  /** Full alias list. The server applies its own 1–50 limit and rejects cursors. */
  list(principal: Principal): WorkspaceAlias[] {
    const owner = requirePrincipal(principal);
    return [...this.#grants.values()]
      .filter((grant) => grant.ownerUserId === owner)
      .map(({ workspaceId, label, access, kind }) => ({ workspaceId, label, access, ...(kind ? { kind } : {}) }));
  }

  kindOf(workspaceId: string): WorkspaceKind {
    return this.#grants.get(workspaceId)?.kind ?? 'directory';
  }

  sshTargetOf(workspaceId: string): SshGrantTarget | undefined {
    const record = this.#grants.get(workspaceId);
    return record?.kind === 'ssh' ? record.ssh : undefined;
  }

  addSshGrant(
    principal: Principal,
    input: {
      readonly ssh: SshGrantTarget;
      readonly root: string;
      readonly access: WorkspaceAccess;
      readonly label: string;
    },
  ): WorkspaceAlias {
    const owner = requirePrincipal(principal);
    if (input.access !== 'read' && input.access !== 'read_write')
      throw new DirectHostConfigError('validation_error', 'authority');
    if (input.access === 'read_write' && !this.#allowWrite)
      throw new DirectHostConfigError('workspace_write_not_allowed', 'authority');
    const existing = [...this.#grants.values()].find(
      (g) => g.kind === 'ssh' && g.ssh?.target === input.ssh.target && g.root === input.root,
    );
    if (existing) {
      if (existing.ownerUserId !== owner) throw new DirectHostConfigError('workspace_owner_mismatch', 'authority');
      if (existing.access !== input.access) throw new DirectHostConfigError('workspace_grant_mismatch', 'authority');
      return { workspaceId: existing.workspaceId, label: existing.label, access: existing.access, kind: 'ssh' };
    }
    const record: GrantRecord = {
      workspaceId: `ws_${randomUUID().replaceAll('-', '')}`,
      ownerUserId: owner,
      label: input.label.slice(0, 120),
      root: input.root,
      access: input.access,
      grantVersion: this.#issuedVersion + 1,
      dynamic: true,
      kind: 'ssh',
      ssh: input.ssh,
    };
    this.#grants.set(record.workspaceId, record);
    try {
      this.#persist();
    } catch {
      this.#grants.delete(record.workspaceId);
      throw new DirectHostConfigError('workspace_grant_not_persisted', 'authority');
    }
    this.#issuedVersion = record.grantVersion;
    return { workspaceId: record.workspaceId, label: record.label, access: record.access, kind: 'ssh' };
  }

  validate(principal: Principal, absolutePath: string): CandidateValidation {
    return this.#candidates.validate(requirePrincipal(principal), absolutePath);
  }

  browse(principal: Principal, candidateId: string, child?: string): CandidateBrowse {
    return this.#candidates.browse(requirePrincipal(principal), candidateId, child);
  }

  select(principal: Principal, candidateId: string, access: WorkspaceAccess): CandidateSelection {
    const owner = requirePrincipal(principal);
    if (access !== 'read' && access !== 'read_write') throw new DirectHostConfigError('validation_error', 'candidate');
    const taken = this.#candidates.take(owner, candidateId);
    this.#assertSelectable(taken.canonicalRoot, access);
    const existing = this.#byRoot(taken.canonicalRoot);
    if (existing) {
      if (existing.ownerUserId !== owner) {
        throw new DirectHostConfigError('workspace_owner_mismatch', 'authority');
      }
      if (existing.access !== access) {
        throw new DirectHostConfigError('workspace_grant_mismatch', 'authority', {
          existingAccess: existing.access,
          grantStorage: existing.dynamic ? (this.#stateDirectory ? 'persisted' : 'memory') : 'static',
        });
      }
      this.#candidates.expire(candidateId);
      return selection(existing);
    }
    const record: GrantRecord = {
      workspaceId: `ws_${randomUUID().replaceAll('-', '')}`,
      ownerUserId: owner,
      label: taken.displayName,
      root: taken.canonicalRoot,
      access,
      grantVersion: this.#issuedVersion + 1,
      dynamic: true,
    };
    this.#grants.set(record.workspaceId, record);
    try {
      this.#persist();
    } catch {
      this.#grants.delete(record.workspaceId);
      throw new DirectHostConfigError('workspace_grant_not_persisted', 'authority');
    }
    this.#issuedVersion = record.grantVersion;
    this.#candidates.expire(candidateId);
    return selection(record);
  }

  /**
   * Deletes one dynamic grant and persists the file; on a failed write the grant
   * stays. Works on a grant whose root is gone or outside today's allowed roots,
   * so stale grants can be cleaned up. Startup-supplied grants are refused.
   */
  removeGrant(principal: Principal, workspaceId: string): WorkspaceGrantChange {
    const record = this.#editable(principal, workspaceId);
    this.#grants.delete(record.workspaceId);
    try {
      this.#persist();
    } catch {
      this.#grants.set(record.workspaceId, record);
      throw new DirectHostConfigError('workspace_grant_not_persisted', 'authority');
    }
    return change(record);
  }

  /**
   * Sets a dynamic grant's access under a new grant version. Narrowing is always
   * allowed. Widening needs a server started with write allowed, a root still
   * inside the allowed roots, at its canonical path, and writable: the checks a
   * read & write selection makes. A failed write keeps the old grant.
   */
  changeGrantAccess(principal: Principal, workspaceId: string, access: WorkspaceAccess): WorkspaceGrantChange {
    if (access !== 'read' && access !== 'read_write') throw new DirectHostConfigError('validation_error', 'authority');
    const existing = this.#editable(principal, workspaceId);
    if (existing.access === access) return change(existing);
    if (access === 'read_write') {
      if (!this.#allowWrite) throw new DirectHostConfigError('workspace_write_not_allowed', 'authority');
      if (existing.kind !== 'ssh') {
        const owned = this.#owned(principal, workspaceId);
        this.#assertBoundary(this.#exactRoot(owned), 'read_write', 'authority');
      }
    }
    const record: GrantRecord = { ...existing, access, grantVersion: this.#issuedVersion + 1 };
    this.#grants.set(record.workspaceId, record);
    try {
      this.#persist();
    } catch {
      this.#grants.set(existing.workspaceId, existing);
      throw new DirectHostConfigError('workspace_grant_not_persisted', 'authority');
    }
    this.#issuedVersion = record.grantVersion;
    return change(record);
  }

  /** HTTP create uses the stored grant's access. A client cannot choose a wider one. */
  resolveGrant(principal: Principal, workspaceId: string): WorkspaceGrant {
    const record = this.#owned(principal, workspaceId);
    if (record.kind === 'ssh') {
      if (record.access === 'read_write' && !this.#allowWrite)
        throw new DirectHostConfigError('write_not_allowed', 'authority');
      return { workspaceId: record.workspaceId, access: record.access };
    }
    this.#assertBoundary(this.#exactRoot(record), record.access, 'authority');
    return { workspaceId: record.workspaceId, access: record.access };
  }

  /** Host create. Requested access must equal the grant. */
  resolveWorkspace(principal: Principal, grant: WorkspaceGrant): WorkspaceAuthorityResult {
    const record = this.#owned(principal, grant.workspaceId);
    if (grant.access !== record.access) throw new DirectHostConfigError('workspace_grant_mismatch', 'authority');
    if (record.kind === 'ssh' && record.ssh) {
      if (record.access === 'read_write' && !this.#allowWrite)
        throw new DirectHostConfigError('write_not_allowed', 'authority');
      return {
        workspace: { root: record.root, access: record.access, target: record.ssh.target },
        workspaceId: record.workspaceId,
        grantVersion: record.grantVersion,
      };
    }
    const root = this.#exactRoot(record);
    this.#assertBoundary(root, record.access, 'authority');
    return {
      workspace: { root, access: record.access, target: 'local' },
      workspaceId: record.workspaceId,
      grantVersion: record.grantVersion,
    };
  }

  /** Store callback has only a path (and optional recorded identity). Ambiguous or missing roots fail closed. */
  resolveStoredRoot(root: string, identity?: Workspace): Workspace {
    if (identity && identity.target !== 'local') {
      const matches = [...this.#grants.values()].filter(
        (grant) => grant.kind === 'ssh' && grant.ssh?.target === identity.target && grant.root === root,
      );
      if (matches.length !== 1)
        throw new DirectHostConfigError(
          matches.length === 0 ? 'workspace_authority_revoked' : 'workspace_grant_mismatch',
          'authority',
        );
      const record = matches[0]!;
      if (record.access === 'read_write' && !this.#allowWrite)
        throw new DirectHostConfigError('write_not_allowed', 'authority');
      return { root: record.root, access: record.access, target: record.ssh!.target };
    }
    const canonical = canonicalizeUse(root);
    const all = [...this.#grants.values()].filter((grant) => grant.kind !== 'ssh' && grant.root === canonical);
    const matches = all.length > 1 ? all.filter((grant) => grant.kind !== 'host') : all;
    if (matches.length !== 1)
      throw new DirectHostConfigError(
        matches.length === 0 ? 'workspace_authority_revoked' : 'workspace_grant_mismatch',
        'authority',
      );
    const record = matches[0]!;
    this.#assertBoundary(canonical, record.access, 'authority');
    return { root: canonical, access: record.access, target: 'local' };
  }

  #owned(principal: Principal, workspaceId: string): GrantRecord {
    const owner = requirePrincipal(principal);
    const record = this.#grants.get(workspaceId);
    if (!record) throw new DirectHostConfigError('workspace_not_found', 'authority');
    if (record.ownerUserId !== owner) throw new DirectHostConfigError('workspace_owner_mismatch', 'authority');
    return record;
  }

  /** Owner check only: a missing or out-of-bounds root must not block narrowing or removal. */
  #editable(principal: Principal, workspaceId: string): GrantRecord {
    const owner = requirePrincipal(principal);
    const record = this.#grants.get(workspaceId);
    if (!record) throw new DirectHostConfigError('workspace_not_found', 'authority');
    if (record.ownerUserId !== owner) throw new DirectHostConfigError('workspace_owner_mismatch', 'authority');
    if (!record.dynamic) throw new DirectHostConfigError('workspace_grant_static', 'authority');
    return record;
  }

  #byRoot(root: string): GrantRecord | undefined {
    return [...this.#grants.values()].find(
      (grant) => grant.root === root && grant.kind !== 'host' && grant.kind !== 'ssh',
    );
  }

  #exactRoot(record: GrantRecord): string {
    const root = canonicalizeUse(record.root);
    if (root !== record.root) throw new DirectHostConfigError('workspace_root_not_canonical', 'authority');
    return root;
  }

  #addStatic(input: DirectWorkspaceGrantInput): void {
    const root = requireCanonicalDirectory(input.root);
    const record = grantFromInput({ ...input, root, grantVersion: 1, dynamic: false });
    if (record.access === 'read_write' && !this.#allowWrite)
      throw new DirectHostConfigError('configuration_invalid', 'startup');
    this.#assertBoundary(root, record.access, 'authority');
    this.#insert(record);
  }

  #insert(record: GrantRecord): void {
    if (
      this.#grants.has(record.workspaceId) ||
      (record.kind !== 'host' && record.kind !== 'ssh' && this.#byRoot(record.root))
    ) {
      throw new DirectHostConfigError('configuration_invalid', 'startup');
    }
    this.#grants.set(record.workspaceId, record);
  }

  #assertSelectable(root: string, access: WorkspaceAccess): void {
    this.#assertBoundary(root, 'read', 'candidate');
    if (access === 'read_write') this.#assertBoundary(root, access, 'authority');
  }

  #assertBoundary(root: string, access: WorkspaceAccess, surface: 'candidate' | 'authority'): void {
    try {
      accessSync(root, constants.R_OK | constants.X_OK);
    } catch {
      throw new DirectHostConfigError(
        surface === 'candidate' ? 'workspace_not_readable' : 'workspace_root_unavailable',
        surface,
      );
    }
    if (access !== 'read_write') return;
    if (!this.#allowWrite) throw new DirectHostConfigError('write_not_allowed', 'authority');
    try {
      accessSync(root, constants.W_OK);
    } catch {
      throw new DirectHostConfigError('write_not_allowed', 'authority');
    }
  }

  #persist(): void {
    if (!this.#stateDirectory) return;
    saveDynamicGrants(this.#stateDirectory, [...this.#grants.values()]);
  }
}

/**
 * The server's workspace surface: the grant authority plus its two edits. An edit
 * commits the grant first, then closes every live session in that root (cancelling
 * running turns), so the next open re-derives access through `resolveStoredRoot`:
 * a removed grant fails as revoked, a changed one opens with the new access. A
 * failed close still releases the session and the grant stays changed, so the
 * edit is reported as done.
 */
export type WorkspaceGrantHooks = {
  readonly onRevoked?: (root: string) => Promise<void> | void;
  readonly onGranted?: (principal: Principal, root: string) => Promise<void> | void;
};

export function serverWorkspaceAdministration(
  grants: DirectWorkspaceAuthority,
  closeWorkspaceSessions: (root: string) => Promise<number>,
  hooks?: WorkspaceGrantHooks,
): Required<ServerWorkspaces> {
  return {
    list: (principal) => grants.list(principal),
    async listFiles(principal, workspaceId) {
      const grant = grants.resolveGrant(principal, workspaceId);
      const { workspace } = grants.resolveWorkspace(principal, grant);
      if (grants.kindOf(workspaceId) !== 'directory') return { entries: [], truncated: true };
      const scanned = await scanDirectoryEntries(workspace.root, { maxDepth: 12, maxTotalEntries: 2_000 });
      return { entries: scanned.entries, truncated: scanned.truncated };
    },
    resolveGrant: (principal, workspaceId) => grants.resolveGrant(principal, workspaceId),
    resolveWorkspaceById: (principal, workspaceId) =>
      grants.resolveWorkspace(principal, grants.resolveGrant(principal, workspaceId)).workspace,
    validate: (principal, absolutePath) => grants.validate(principal, absolutePath),
    browse: (principal, candidateId, child) => grants.browse(principal, candidateId, child),
    async select(principal, candidateId, access) {
      const selected = grants.select(principal, candidateId, access);
      await hooks?.onGranted?.(principal, selected.binding.canonicalRoot);
      return selected;
    },
    async listSshHosts(principal) {
      requirePrincipal(principal);
      return listConfiguredSSHHosts();
    },
    async addSsh(principal, input) {
      const added = await addServeSshWorkspace(grants, principal, input);
      try {
        const grant = grants.resolveGrant(principal, added.workspaceId);
        const { workspace } = grants.resolveWorkspace(principal, grant);
        await hooks?.onGranted?.(principal, workspace.root);
      } catch {
        // Grant already persisted; notification failure must not fail addSsh.
      }
      return added;
    },
    async remove(principal, workspaceId) {
      const removed = grants.removeGrant(principal, workspaceId);
      const closedSessions = await closeWorkspaceSessions(removed.root);
      await hooks?.onRevoked?.(removed.root);
      return { workspaceId: removed.workspace.workspaceId, removed: true, closedSessions };
    },
    async changeAccess(principal, workspaceId, access) {
      const changed = grants.changeGrantAccess(principal, workspaceId, access);
      const closedSessions = await closeWorkspaceSessions(changed.root);
      await hooks?.onRevoked?.(changed.root);
      return { workspace: changed.workspace, grantVersion: changed.grantVersion, closedSessions };
    },
  };
}

function change(record: GrantRecord): WorkspaceGrantChange {
  return {
    workspace: {
      workspaceId: record.workspaceId,
      label: record.label,
      access: record.access,
      ...(record.kind ? { kind: record.kind } : {}),
    },
    root: record.root,
    grantVersion: record.grantVersion,
  };
}

function selection(record: GrantRecord): CandidateSelection {
  return {
    workspaceId: record.workspaceId,
    displayName: record.label,
    binding: {
      sessionId: randomUUID(),
      ownerUserId: record.ownerUserId,
      workspaceId: record.workspaceId,
      grantVersion: record.grantVersion,
      canonicalRoot: record.root,
      access: record.access,
    },
  };
}
