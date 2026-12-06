import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { Principal, WorkspaceGrant } from '../../host/index.js';
import { DirectProtocolError } from '../../protocol/errors.js';
import type { Workspace } from '../../tools/index.js';
import type { AssistantInstructionsCreateOptions } from '../../shared/contracts/assistant-instructions.js';
import { DirectHostConfigError } from './host-config-error.js';
import type { DirectWorkspaceAuthority } from './workspace-authority.js';

const DIRECT_ID = /^conv_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Binding = { readonly client: string; readonly id: string };
type ModelRef = { readonly provider: string; readonly model: string };
/**
 * The direct store's create/open/list/close surface. Result types stay the
 * caller's: `DirectLocalStore.create` returns `Promise<DirectLiveSession>`,
 * not `unknown`. This wrapper does not import the session module.
 */
export type DirectBoundSessionStore<TCreated, TOpened> = {
  create(
    workspace: Workspace,
    model: ModelRef,
    binding?: Binding,
    options?: AssistantInstructionsCreateOptions,
  ): Promise<TCreated>;
  open(id: string, binding?: Binding): Promise<TOpened>;
  list(
    cursor?: string,
  ): Promise<{ sessions: readonly { id: string; workspace: Workspace; model: ModelRef }[]; cursor?: string }>;
  close(): Promise<void>;
};
type StartFact = {
  readonly type?: string;
  readonly workspace?: string;
  readonly model?: { readonly provider?: string; readonly model?: string };
  readonly binding?: { readonly client?: string; readonly id?: string };
  readonly reasoning?: string;
  readonly profile?: { readonly id?: string };
};
type FactLine = { readonly v?: number; readonly seq?: number; readonly at?: string; readonly fact?: StartFact };
type Frame = { readonly userId: string; readonly workspaceId: string; readonly workspace: Workspace };
const creation = new AsyncLocalStorage<Frame>();

/**
 * The direct log stores `{ client: ownerUserId, id: workspaceId }` and a path.
 * Host.create does not take a binding, so create() copies it from the authority
 * check on the same call. Open refuses a missing or different owner. A path match
 * alone is not authorization, and access is never widened.
 *
 * Wrap the one store the app host already uses. This does not construct a host
 * or a second store. `resolveWorkspace` stays synchronous and records the owner
 * for `sessions.create` on that call; a create outside that check fails closed.
 * Create and open keep the store's own result types.
 */
export type LiveSessionPosture = {
  readonly workspaceAccess: 'read' | 'read_write';
  readonly allowUnsandboxed: boolean;
};

/**
 * Match an unbound local session's canonical root against the principal's active
 * local grants, preferring explicit directory grants over the static `host` grant
 * (matching `DirectWorkspaceAuthority.resolveStoredRoot`).
 */
export function findMatchingLocalGrant(
  authority: DirectWorkspaceAuthority,
  principal: Principal,
  root: string,
): { readonly grant: WorkspaceGrant; readonly workspace: Workspace } | null {
  const canonicalRoot = path.resolve(root);
  const aliases = authority.list(principal);
  const ordered = [...aliases].sort((a, b) => (a.kind === 'host' ? 1 : 0) - (b.kind === 'host' ? 1 : 0));
  for (const alias of ordered) {
    try {
      const grant = authority.resolveGrant(principal, alias.workspaceId);
      const { workspace } = authority.resolveWorkspace(principal, grant);
      if (workspace.target === 'local' && path.resolve(workspace.root) === canonicalRoot) {
        return { grant, workspace };
      }
    } catch {
      // Skip invalid or inaccessible grants.
    }
  }
  return null;
}

export function bindDirectSessionAccess<TCreated, TOpened>(options: {
  readonly authority: DirectWorkspaceAuthority;
  readonly sessions: DirectBoundSessionStore<TCreated, TOpened>;
  readonly directory: string;
  readonly allowUnboundLocal?: boolean;
  readonly ownerUserId?: string;
  readonly allowWrite?: boolean;
  readonly liveSessionPosture?: (sessionId: string) => LiveSessionPosture | undefined;
}): {
  readonly sessions: DirectBoundSessionStore<TCreated, TOpened>;
  authorize(
    principal: Principal,
    access:
      | { kind: 'list' }
      | { kind: 'create'; grant: WorkspaceGrant }
      | { kind: 'read' | 'write'; sessionId: string },
  ): Promise<void>;
  resolveWorkspace(principal: Principal, grant: WorkspaceGrant): Workspace;
  resolveStoredRoot(root: string, identity?: Workspace): Workspace;
} {
  const directory = path.resolve(options.directory);
  const sessions: DirectBoundSessionStore<TCreated, TOpened> = {
    create(workspace, model, binding, createOptions) {
      const frame = creation.getStore();
      if (!frame) throw new DirectHostConfigError('workspace_authority_revoked', 'authority');
      if (
        frame.workspace.root !== workspace.root ||
        frame.workspace.access !== workspace.access ||
        frame.workspace.target !== workspace.target
      ) {
        throw new DirectHostConfigError('workspace_grant_mismatch', 'authority');
      }
      const required = { client: frame.userId, id: frame.workspaceId };
      if (binding && (binding.client !== required.client || binding.id !== required.id)) {
        throw new DirectHostConfigError('workspace_owner_mismatch', 'authority');
      }
      // The grant can be removed or changed between the create's check and here. Check it
      // again in the same tick the store starts, so the host sees this create in flight
      // when it closes the workspace's sessions.
      options.authority.resolveWorkspace(
        { userId: frame.userId, via: 'assertion' },
        { workspaceId: frame.workspaceId, access: frame.workspace.access },
      );
      return options.sessions.create(frame.workspace, model, required, createOptions);
    },
    open: (id, binding) => options.sessions.open(id, binding),
    list: (cursor) => options.sessions.list(cursor),
    close: () => options.sessions.close(),
  };
  const starts = new Map<string, ReturnType<typeof sessionStart>>();
  return {
    sessions,
    async authorize(principal, access) {
      if (!principal?.userId) throw forbidden();
      if (access.kind === 'list') return;
      if (access.kind === 'create') {
        options.authority.resolveWorkspace(principal, access.grant);
        return;
      }
      // The start fact never changes, so it is read once per session, not once per send.
      let started = starts.get(access.sessionId);
      if (!started) starts.set(access.sessionId, (started = sessionStart(directory, access.sessionId)));
      const enforceLivePosture = (workspaceId: string, workspaceAccess: 'read' | 'read_write') => {
        if (access.kind !== 'write') return;
        const live = options.liveSessionPosture?.(access.sessionId);
        if (!live) return;
        const grantAllowsWrite = workspaceAccess === 'read_write' && options.allowWrite !== false;
        const kind = options.authority.kindOf(workspaceId);
        const grantAllowsUnsandboxed = kind === 'host' || (kind === 'ssh' && grantAllowsWrite);
        if (
          (live.workspaceAccess === 'read_write' && !grantAllowsWrite) ||
          (live.allowUnsandboxed && !grantAllowsUnsandboxed)
        ) {
          throw forbidden();
        }
      };
      if (!started.binding) {
        if (!options.allowUnboundLocal || !options.ownerUserId || principal.userId !== options.ownerUserId) {
          throw forbidden();
        }
        const matched = findMatchingLocalGrant(options.authority, principal, started.root);
        if (!matched) throw forbidden();
        enforceLivePosture(matched.grant.workspaceId, matched.workspace.access);
        return;
      }
      if (started.binding.client !== principal.userId) throw forbidden();
      const grant = options.authority.resolveGrant(principal, started.binding.id);
      const resolved = options.authority.resolveWorkspace(principal, grant);
      const sameRoot =
        resolved.workspace.target === 'local'
          ? path.resolve(resolved.workspace.root) === path.resolve(started.root)
          : path.posix.normalize(resolved.workspace.root) === path.posix.normalize(started.root);
      if (!sameRoot) throw forbidden();
      enforceLivePosture(grant.workspaceId, resolved.workspace.access);
      // A read grant still chats, as in the legacy gateway: its tools, not its commands, are read-only.
    },
    resolveWorkspace(principal, grant) {
      const resolved = options.authority.resolveWorkspace(principal, grant);
      creation.enterWith({
        userId: principal.userId,
        workspaceId: resolved.workspaceId,
        workspace: resolved.workspace,
      });
      return resolved.workspace;
    },
    /**
     * A stored session runs with the narrower of the access it started with
     * (`identity`) and the current grant: a narrowed grant narrows it, a widened
     * grant does not widen it. Without an identity (older logs) the grant applies.
     */
    resolveStoredRoot(root, identity) {
      const frame = creation.getStore();
      const sameFrameRoot =
        frame &&
        (frame.workspace.target === 'local'
          ? path.resolve(frame.workspace.root) === path.resolve(root)
          : path.posix.normalize(frame.workspace.root) === path.posix.normalize(root) &&
            frame.workspace.target === identity?.target);
      const current = sameFrameRoot ? frame.workspace : options.authority.resolveStoredRoot(root, identity);
      return identity?.access === 'read' ? { ...current, access: 'read' } : current;
    },
  };
}

/**
 * The `session_started` fact only: owner binding, root, model, profile and the
 * first accepted timestamp. A snapshot cut is not this helper. Presentation
 * timestamps come from the app's `sessionDetails(sessionId, snapshot.seq)`.
 */
function sessionStart(
  directory: string,
  sessionId: string,
): {
  binding?: Binding;
  root: string;
  at: string;
  seq: number;
  reasoning?: string;
  profileId?: string;
  provider?: string;
  model?: string;
} {
  if (!DIRECT_ID.test(sessionId)) throw forbidden();
  const line = readFirstFact(path.join(directory, `${sessionId}.jsonl`));
  const fact = line?.fact;
  if (
    !line ||
    fact?.type !== 'session_started' ||
    typeof fact.workspace !== 'string' ||
    typeof line.at !== 'string' ||
    !Number.isSafeInteger(line.seq)
  ) {
    throw forbidden();
  }
  const binding =
    fact.binding?.client && fact.binding.id ? { client: fact.binding.client, id: fact.binding.id } : undefined;
  return {
    ...(binding ? { binding } : {}),
    root: fact.workspace,
    at: line.at,
    seq: line.seq as number,
    ...(typeof fact.reasoning === 'string' ? { reasoning: fact.reasoning } : {}),
    ...(fact.profile?.id ? { profileId: fact.profile.id } : {}),
    ...(typeof fact.model?.provider === 'string' && typeof fact.model.model === 'string'
      ? { provider: fact.model.provider, model: fact.model.model }
      : {}),
  };
}

export const directServeToolPosture = (
  allowWrite: boolean,
  autoApprove = false,
  options: { readonly allowUnsandboxed?: boolean; readonly sshEnabled?: boolean } = {},
) => ({
  allowWrite,
  autoApprove,
  allowUnsandboxed: options.allowUnsandboxed ?? false,
  sshEnabled: options.sshEnabled ?? false,
});

function forbidden(): DirectProtocolError {
  return new DirectProtocolError('forbidden', 'Workspace grant does not authorize this principal.');
}

function readFirstFact(file: string): FactLine | undefined {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, 0);
    return parseLine(buffer.toString('utf8').split('\n')[0] ?? '');
  } finally {
    closeSync(fd);
  }
}

function parseLine(line: string): FactLine | undefined {
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line) as FactLine;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}
