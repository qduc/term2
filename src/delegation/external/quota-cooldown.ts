/**
 * Quota-aware routing for external agents (docs/plans/subagents/acp-external-agents.md §4.8): a run that ends with
 * the agent's quota message makes model pools skip that agent until the reset time the agent reported, so pool draws
 * fall back to native models. An explicit `executor` request is never held back: it launches the agent and fails with
 * the agent's own message.
 *
 * Guard (guard-design): the cool-down blocks only the automatic routing of pool draws, never a run. Its value is the
 * agent's own reset time; without one it is 30 minutes (design §4.8), and a parsed time is capped at 8 days, longer
 * than agy's weekly limit, so a misread number cannot shut the agent out of the pool for good. A false positive sends
 * pool draws to native models until it ends, or until this process exits.
 *
 * Process state, not persisted (decided for Phase 4): every Term2 session in this process shares it, and a restart
 * forgets it. Forgetting costs at most one pool-drawn run that ends at once with the quota reply and sets the
 * cool-down again with the agent's current reset time. Persisting would add a cross-process state file whose content
 * any local process could forge to steer routing, and whose reset times would go stale across plan changes, for that
 * one saved run.
 */
const DEFAULT_COOLDOWN_MS = 30 * 60_000;
const MAX_COOLDOWN_MS = 8 * 86_400_000;

const cooldowns = new Map<string, { readonly until: number; readonly message?: string }>();

/** Record a quota reply from `agentId`; a later reply replaces an earlier one, so the newest reset time wins. */
export function noteQuotaExhausted(
  agentId: string,
  stop: { readonly resetsInMs?: number; readonly message?: string },
  now: number = Date.now(),
): void {
  const wait = Math.min(Math.max(stop.resetsInMs ?? DEFAULT_COOLDOWN_MS, 0), MAX_COOLDOWN_MS);
  cooldowns.set(agentId, { until: now + wait, ...(stop.message ? { message: stop.message } : {}) });
}

/** The live cool-down of `agentId`, if any; an expired one is forgotten. */
export function quotaCooldown(
  agentId: string,
  now: number = Date.now(),
): { readonly until: number; readonly message?: string } | undefined {
  const cooldown = cooldowns.get(agentId);
  if (cooldown && cooldown.until > now) return cooldown;
  cooldowns.delete(agentId);
  return undefined;
}
