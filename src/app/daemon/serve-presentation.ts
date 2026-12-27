/**
 * Per-session HTTP server presentation port shared by `term2 serve` and the daemon HTTP binding.
 */
import { getProfileLabel } from '../../config/profiles/labels.js';
import { injectSkillIntoTurn } from '../../shared/types/user-turn.js';
import type { Principal } from '../../host/in-process-direct-types.js';
import type { ServerSessionPresentation } from '../../host/server-contracts.js';
import type { WireSnapshot } from '../../protocol/wire.js';
import { DirectProtocolError } from '../../protocol/errors.js';
import { createDurableGoal } from '../../session/goals/goal.js';
import type { DirectApplication } from '../application.js';
import { prepareDirectSessionConfigurationCommand } from '../config-settings.js';
import { readWorkspaceFile, scanDirectoryEntries } from '../file-service.js';
import {
  directServeToolPosture,
  type DirectGlobalConfiguration,
  type DirectWorkspaceAuthority,
} from '../host-config/host-config.js';
import { findMatchingLocalGrant } from '../host-config/session-access.js';

export type ServePresentationOptions = {
  readonly app: DirectApplication;
  readonly grants: DirectWorkspaceAuthority;
  readonly configuration: DirectGlobalConfiguration;
  readonly allowWrite: boolean;
  readonly allowUnboundLocal?: boolean;
  readonly ownerUserId?: string;
  readonly resolveSessionRoot?: (sessionId: string) => string | undefined;
};

export type DirectServeSessionPresentation = ServerSessionPresentation & {
  prepareConfiguration(
    principal: Principal,
    snapshot: WireSnapshot,
    body: unknown,
  ): ReturnType<typeof prepareDirectSessionConfigurationCommand>;
};

export function createServePresentation(options: ServePresentationOptions): DirectServeSessionPresentation {
  const { app, grants, configuration, allowWrite } = options;
  const owned = (principal: Principal, sessionId: string, seq: number | null) => {
    const binding = app.sessionDetails(sessionId, seq).binding;
    if (binding) {
      if (binding.client !== principal.userId) {
        throw new DirectProtocolError('forbidden', 'Workspace grant does not authorize this principal.');
      }
      return { grant: grants.resolveGrant(principal, binding.id) };
    }
    if (options.allowUnboundLocal && options.ownerUserId === principal.userId) {
      const root = options.resolveSessionRoot?.(sessionId);
      const matched = root ? findMatchingLocalGrant(grants, principal, root) : null;
      if (matched) return { grant: matched.grant };
    }
    throw new DirectProtocolError('forbidden', 'Workspace grant does not authorize this principal.');
  };
  return {
    async conversationEditor(principal, snapshot, workspaceId, request) {
      const { sessionId } = snapshot;
      const authorize = () => {
        const { grant } = owned(principal, sessionId, null);
        if (grant.workspaceId !== workspaceId) {
          throw new DirectProtocolError('forbidden', 'Workspace does not match the session.');
        }
        grants.resolveWorkspace(principal, grant);
      };
      if (request.kind === 'commit') await app.authorizeSession(principal, sessionId, 'write');
      authorize();
      const result = await app.conversationEditor(sessionId, request, authorize);
      if (result.kind === 'committed') await app.authorizeSession(principal, result.sessionId, 'read');
      return result;
    },
    metadata(principal, snapshot) {
      const { createdAt, updatedAt, earliestSeq } = app.sessionDetails(snapshot.sessionId, snapshot.seq);
      return {
        workspaceId: owned(principal, snapshot.sessionId, snapshot.seq).grant.workspaceId,
        createdAt,
        updatedAt,
        earliestReplayableSequence: earliestSeq,
      };
    },
    async configuration(principal, snapshot) {
      const { grant } = owned(principal, snapshot.sessionId, snapshot.seq);
      const { workspace } = grants.resolveWorkspace(principal, grant);
      const kind = grants.kindOf(grant.workspaceId);
      const current = await app.sessionConfiguration(snapshot.sessionId);
      const { defaultsRevision } = await configuration.read();
      const parent = app.sessionDetails(snapshot.sessionId, snapshot.seq).editedFrom;
      // A parent may have become inaccessible. Check it without reviving it.
      const editedFrom = parent
        ? await app.authorizeSession(principal, parent, 'read').then(
            () => parent,
            () => undefined,
          )
        : undefined;
      return {
        sessionId: current.sessionId,
        ...(editedFrom ? { editedFrom } : {}),
        providerId: current.model.provider,
        modelId: current.model.model,
        reasoningEffort: current.reasoningEffort,
        mode: getProfileLabel(current.profileId),
        approvalMode: current.approvalMode,
        toolToggles: current.toolToggles,
        assistantInstructions: current.assistantInstructions,
        defaultInstructionText: current.defaultInstructionText,
        systemPrompt: current.systemPrompt,
        toolPolicy: {
          ...directServeToolPosture(
            workspace.access === 'read_write' && current.workspaceAccess === 'read_write' && allowWrite,
            current.approvalMode !== 'off',
            { allowUnsandboxed: kind !== 'directory', sshEnabled: kind === 'ssh' },
          ),
          readOnlyShellUnavailable: current.readOnlyShellUnavailable,
          unavailableProfileTools: current.unavailableProfileTools,
        },
        configRevision: current.commandRevision,
        defaultsRevision,
      };
    },
    async listFiles(principal, snapshot) {
      const { grant } = owned(principal, snapshot.sessionId, snapshot.seq);
      const { workspace } = grants.resolveWorkspace(principal, grant);
      if (grants.kindOf(grant.workspaceId) !== 'directory') return { entries: [], truncated: true };
      const scanned = await scanDirectoryEntries(workspace.root, { maxDepth: 12, maxTotalEntries: 2_000 });
      return { entries: scanned.entries, truncated: scanned.truncated };
    },
    async readFile(principal, snapshot, filePath) {
      const { grant } = owned(principal, snapshot.sessionId, snapshot.seq);
      const kind = grants.kindOf(grant.workspaceId);
      if (kind === 'ssh') {
        throw new DirectProtocolError('unavailable', 'File preview is not available for SSH workspaces.');
      }
      const { workspace } = grants.resolveWorkspace(principal, grant);
      return readWorkspaceFile(workspace.root, filePath, { confineToRoot: kind === 'directory' });
    },
    prepareSkillText(principal, snapshot, skillName, text) {
      const { grant } = owned(principal, snapshot.sessionId, snapshot.seq);
      if (grants.kindOf(grant.workspaceId) === 'ssh') return null;
      const { workspace } = grants.resolveWorkspace(principal, grant);
      const available = app.skills(workspace.root);
      const skill = available.find((candidate) => candidate.name.toLowerCase() === skillName.toLowerCase());
      if (!skill) return null;
      return injectSkillIntoTurn({
        text,
        skill: { name: skill.name, description: skill.description, body: skill.body },
      }).text;
    },
    withApprovalMode(principal, snapshot, approvalMode, operation) {
      owned(principal, snapshot.sessionId, snapshot.seq);
      return app.withApprovalMode(snapshot.sessionId, approvalMode, operation);
    },
    withSessionOverrides(principal, snapshot, overrides, operation) {
      owned(principal, snapshot.sessionId, snapshot.seq);
      return app.withSessionOverrides(snapshot.sessionId, overrides, operation);
    },
    prepareConfiguration(principal, snapshot, body) {
      owned(principal, snapshot.sessionId, snapshot.seq);
      return prepareDirectSessionConfigurationCommand(body, snapshot.model);
    },
    async setGoal(principal, snapshot, action) {
      owned(principal, snapshot.sessionId, snapshot.seq);
      if (action.action === 'clear') {
        await app.setGoal(snapshot.sessionId, undefined, 'user');
        return;
      }
      if (action.action === 'set') {
        await app.setGoal(snapshot.sessionId, createDurableGoal(action.text, action.successCriteria), 'user');
        return;
      }
      if (action.action === 'accept_proposal') {
        const proposal = snapshot.goalProposal;
        if (!proposal) throw new DirectProtocolError('rejected', 'No proposed goal to accept.');
        await app.setGoal(snapshot.sessionId, createDurableGoal(proposal.text, proposal.successCriteria), 'user');
        return;
      }
      const current = await app.goal(snapshot.sessionId);
      if (!current) throw new DirectProtocolError('rejected', 'No durable goal is set.');
      await app.setGoal(
        snapshot.sessionId,
        { ...current, status: action.action === 'achieved' ? 'achieved' : 'abandoned' },
        'user',
      );
    },
  };
}
