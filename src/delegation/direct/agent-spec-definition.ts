/**
 * The definition of an `agent_spec` child: run_subagent's own spec, validated and resolved once with no parent
 * ceiling, or the definition run_code's boundary already resolved. Either becomes a root-budgeted generic `agent`.
 */
import { adaptLegacyDefinition } from '../runtime/legacy-adapter.js';
import { resolveAgent } from '../../session/agent-runtime/agent-resolver.js';
import { agentSpecToConfig } from '../../session/agent-runtime/agent-spec.js';
import type { AgentSpec } from '../../session/agent-runtime/types.js';
import { createRootBudget } from '../../session/agent-runtime/execution-budget.js';
import type { ResolvedAgentDefinition } from '../../session/agent-runtime/resolved-agent.js';
import type { SkillsService } from '../../tools/skills/skills-service.js';
import type { ISettingsService, ILoggingService } from '../../shared/service-interfaces.js';
import type { SubagentDefinition } from '../subagents/types.js';

/** Legacy subagent-bridge toManagerDefinition: a resolved definition with its own root budget. */
function managerDefinition(value: ResolvedAgentDefinition): SubagentDefinition {
  const budget = createRootBudget({
    maxChildren: value.limits.maxChildren,
    maxDepth: value.limits.maxDepth,
    maxConcurrency: value.limits.maxConcurrency,
    maxTokens: value.limits.maxTokens,
  });
  return { ...adaptLegacyDefinition(value, budget), isRootExecution: true };
}

/** Legacy subagent-manager #resolveAgentSpec: run_subagent's own agent_spec, with no parent ceiling. */
function resolveRunSubagentSpec(
  spec: AgentSpec,
  deps: { settings: ISettingsService; logger: ILoggingService; skillsService?: SkillsService },
): ResolvedAgentDefinition {
  if (spec.budget) {
    const unsupported = Object.keys(spec.budget).filter((key) => key !== 'maxTurns' && key !== 'maxTokens');
    if (unsupported.length > 0)
      throw new Error(`Unsupported AgentSpec budget fields in delegated runs: ${unsupported.join(', ')}`);
    for (const key of ['maxTurns', 'maxTokens'] as const) {
      const value = spec.budget[key];
      if (value !== undefined && (!Number.isInteger(value) || value <= 0))
        throw new Error(`AgentSpec budget.${key} must be a positive integer.`);
    }
  }
  const definition = resolveAgent(agentSpecToConfig(spec), deps);
  if (definition.resolutionErrors.length > 0)
    throw new Error(
      `Agent specification rejected: ${definition.resolutionErrors.map((error) => error.message).join('; ')}`,
    );
  return definition;
}

/** run_code's boundary already resolved a script child; run_subagent's own spec resolves once here. */
export function agentSpecDefinition(
  spec: AgentSpec,
  resolved: ResolvedAgentDefinition | undefined,
  deps: { settings: ISettingsService; logger: ILoggingService; skillsService?: SkillsService },
): SubagentDefinition {
  return {
    ...managerDefinition(resolved ?? resolveRunSubagentSpec(spec, deps)),
    role: 'agent',
    isScriptGeneric: true,
  };
}
