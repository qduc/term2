/**
 * A contained external run's refused connections, as the branch driver (external-branch.ts) handles them
 * (docs/plans/subagents/acp-external-agents.md §4.3 "Network grants"). Each refused target is reported once per run;
 * a network one with a destination is put to the executor's grant decision, which is Term2's native sandbox network
 * approval (delegation/external/network-grants.ts). On a grant the driver writes it to the run and resumes the agent;
 * the run settles only once every open decision is in, since a grant may resume an agent that has already answered.
 */
import type { ExternalApprovalContext, ExternalNetworkGrants } from './external-agent-port.js';

export type NetworkRequests = {
  /** True the first time this run reports `target` (the caller shows it); starts the decision for a destination. */
  violation(target: string, destination?: { readonly host: string; readonly port: number }): boolean;
  /** Resolves once no decision is open, or `signal` has aborted. */
  settled(signal: AbortSignal): Promise<void>;
};

export function createNetworkRequests(options: {
  readonly grants: ExternalNetworkGrants | undefined;
  readonly context: ExternalApprovalContext;
  /** A destination was granted: the driver writes `target` to the run and, once applied, resumes the agent. */
  readonly granted: (target: string) => Promise<void>;
}): NetworkRequests {
  const reported = new Set<string>();
  const open = new Set<Promise<void>>();
  return {
    violation(target, destination) {
      if (reported.has(target)) return false;
      reported.add(target);
      if (!destination || !options.grants) return true;
      const decided = options
        .grants(destination, options.context)
        .then((granted) => (granted ? options.granted(target) : undefined))
        // A decision that fails (the run was stopped) grants nothing; the context records why the run ends.
        .catch(() => undefined)
        .finally(() => open.delete(decided)) as Promise<void>;
      open.add(decided);
      return true;
    },
    async settled(signal) {
      while (open.size && !signal.aborted) await Promise.race([Promise.allSettled([...open]), aborted(signal)]);
    },
  };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
