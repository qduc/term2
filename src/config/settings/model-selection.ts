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
export type ExternalAgentProvider = 'antigravity' | 'claude';
export const isExternalAgentEntry = <Entry extends { readonly provider: string }>(
  entry: Entry,
): entry is Entry & { readonly provider: ExternalAgentProvider } =>
  entry.provider === 'antigravity' || entry.provider === 'claude';
