/**
 * Network grants for a contained external agent run (docs/plans/subagents/acp-external-agents.md §4.3 "Network
 * grants", §6 Phase 4). A destination the run's proxy refused is decided exactly as a native sandboxed command's
 * blocked connection is: the same `sandbox_network_access` interaction (`askSandboxNetworkAccess`), routed by the
 * current approval mode, and the same per-command scope (`createSandboxNetworkApprovalScope`), which answers at once
 * for a destination the project already allows and records an "allow for this project" answer where the native shell
 * reads it. The run is the scope's one command: an "allow once" holds for the rest of the run.
 *
 * What differs from the native shell: its proxy holds the connection while it asks; `srt` as a separate process has
 * refused it already, so a grant is written to the run's control channel and the agent is told to retry (the driver,
 * session/external/external-branch.ts). A destination refused once is not asked again in the same run, since the
 * agent may retry it many times (npm does).
 *
 * Guard (guard-design): at most MAX_ASKED destinations are put to the approval route per run. A refused connection
 * is a line on srt's stderr, which the agent's own stderr shares, so a hostile agent could print fake ones: each is
 * no more than a real connection attempt would raise, and the cap bounds how many prompts it can cause. Real runs
 * reach a handful of hosts (npm: one registry). Past the cap a refused destination is reported, not asked; the
 * agent's command fails as it would without a grant.
 */
import type { ExternalApprovalContext, ExternalNetworkGrants } from '../../session/external/external-agent-port.js';
import {
  askSandboxNetworkAccess,
  createSandboxNetworkApprovalScope,
} from '../../tools/shell/sandbox/sandbox-network-approval.js';

const MAX_ASKED = 16;

export function createNetworkGrants(options: {
  /** Where "allow for this project" answers are kept and read: the run's workspace, as a native command's cwd. */
  readonly workspaceRoot: string;
  readonly presentation: { readonly origin: string; readonly agentName: string };
}): ExternalNetworkGrants {
  const scope = createSandboxNetworkApprovalScope();
  let context: ExternalApprovalContext | undefined;
  scope.registerHandler((request) => {
    if (!context) return Promise.resolve('deny');
    return askSandboxNetworkAccess((interaction) => context!.interact(interaction), request, options.presentation);
  });
  const asked = new Set<string>();
  const refused = new Set<string>();
  return async (destination, approvalContext) => {
    context = approvalContext;
    const key = JSON.stringify([destination.host.toLowerCase(), destination.port]);
    if (refused.has(key) || (!asked.has(key) && asked.size >= MAX_ASKED)) return false;
    asked.add(key);
    const granted = await scope.requestApproval(destination, options.workspaceRoot);
    if (!granted) refused.add(key);
    return granted;
  };
}
