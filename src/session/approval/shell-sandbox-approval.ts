import { getActiveWorkspaceRoot } from '../../tools/workspace/active-workspace-root.js';
import type { SessionAccessState } from '../session/session-access-state.js';
import type { NestedToolCompatibilityState } from '../session/nested-tool-compatibility-state.js';

/**
 * Whether this approval is the Docker host-control capability prompt.
 *
 * Single source of truth: the descriptor the UI renders from and the gate that
 * decides which answer may resume the tool call must agree, or the request
 * stalls on approval forever.
 */
export function isDockerHostControlShellApproval(
  toolName: string | undefined,
  args: unknown,
  sessionId: string | undefined,
  sessionAccess?: SessionAccessState,
  nestedCompatibility?: NestedToolCompatibilityState,
): boolean {
  if (toolName !== 'shell') return false;
  const command = args && typeof args === 'object' ? (args as Record<string, unknown>).command : undefined;
  return (
    typeof command === 'string' &&
    (sessionAccess?.requiresDockerApproval(command) ??
      nestedCompatibility?.docker.requiresApproval(sessionId, command) ??
      false)
  );
}

/**
 * Where a call stands on Docker host control: `none` when it needs none, `granted` when a grant the session or
 * project already holds covers it (the whole directory, or remembered docker subcommands), `ask` otherwise. The
 * call's own one-time grant is consumed at execution and never covers a later call.
 */
export function dockerHostControlState(
  toolName: string | undefined,
  args: unknown,
  sessionId: string | undefined,
  sessionAccess?: SessionAccessState,
  sandboxEnabled = true,
): 'none' | 'granted' | 'ask' {
  if (!isDockerHostControlShellApproval(toolName, args, sessionId, sessionAccess)) return 'none';
  // Execution gates Docker only for a writable session inside the sandbox, so a grant cannot stand in for the
  // call's other approval checks anywhere else.
  if (!sessionAccess || !sandboxEnabled || sessionAccess.isReadOnly) return 'ask';
  const fields = args as { command: string; cwd?: unknown };
  const cwd = typeof fields.cwd === 'string' ? fields.cwd : getActiveWorkspaceRoot();
  return sessionAccess.hasDockerProject(cwd) ||
    sessionAccess.hasDockerSessionGrant(cwd) ||
    sessionAccess.hasDockerRules(fields.command, cwd)
    ? 'granted'
    : 'ask';
}
