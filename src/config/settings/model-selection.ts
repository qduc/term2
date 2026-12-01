import { z } from 'zod';

export const ModelSelectionSchema = z.object({
  model: z.string().trim().min(1),
  provider: z.string().trim().min(1),
});
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

/**
 * Providers that name an external agent rather than a model API (docs/plans/subagents/acp-external-agents.md §4.5):
 * a tier pool entry with one routes a subagent role to that agent (D4), and every native consumer of the pool skips
 * it. Such an agent is never a raw model behind Term2's own loop.
 */
const EXTERNAL_AGENT_PROVIDERS: ReadonlySet<string> = new Set(['antigravity']);
export const isExternalAgentEntry = (entry: { readonly provider: string }): boolean =>
  EXTERNAL_AGENT_PROVIDERS.has(entry.provider);
