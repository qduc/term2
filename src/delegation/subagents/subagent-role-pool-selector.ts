import type { ISettingsService } from '../../shared/service-interfaces.js';
import type { SubagentDefinition, SupportedSubagentRole } from './types.js';
import { getSubagentPoolSettingKeyForRole } from './subagent-pool-config.js';
import { toTierModelPoolEntries, type TierModelPoolEntry } from '../../session/agent-runtime/model-resolver.js';
import { isExternalAgentEntry, type ExternalAgentProvider } from '../../config/settings/model-selection.js';

const POOL_ENTRY_COOLDOWN_MS = 10 * 60 * 1000;
export type PoolEntryFailure = 'balance' | 'authentication';

const entryKey = (entry: Pick<SubagentDefinition, 'provider' | 'model'>): string =>
  JSON.stringify([entry.provider, entry.model]);

/**
 * Session-scoped round-robin cursor over each role's tier model pool (the
 * role's `agent.<tier>Model` setting), one cursor per role.
 * `resolveForSpawn` reads the pool live from settings and, when it is
 * non-empty, advances that role's cursor by exactly one and returns a
 * definition with the picked provider/model pair applied. Reasoning effort
 * already resolves through the same tier in `loadRoleDefinition` and is left
 * untouched. An empty or unconfigured pool returns `definition` unchanged and
 * never touches the cursor.
 *
 * Call this exactly once per spawn and thread the result everywhere that
 * spawn's model is needed (execution, status display, tool construction).
 * Calling it more than once per spawn — e.g. once for display and again for
 * execution — silently advances the cursor twice and desyncs what a run is
 * reported to use from what it actually runs on. Tier resolution outside
 * this selector (`resolveAncillaryModelTier`) deliberately picks the first
 * entry so display and one-shot consumers stay stable.
 */
export class SubagentRolePoolSelector {
  #cursors = new Map<string, number>();
  #unhealthy = new Map<string, { until: number; failure: PoolEntryFailure }>();

  constructor(private readonly settings: ISettingsService, private readonly now: () => number = Date.now) {}

  markUnhealthy(entry: Pick<SubagentDefinition, 'provider' | 'model'>, failure: PoolEntryFailure): void {
    this.#unhealthy.set(entryKey(entry), { until: this.now() + POOL_ENTRY_COOLDOWN_MS, failure });
  }

  /**
   * `external` says whether an external agent's entry (`isExternalAgentEntry`) may take this spawn (design §4.5, D4):
   * absent or false skips it like an unhealthy entry, except that a pool of only skipped external entries returns
   * `definition`, the role's native model, instead of failing. A picked external entry keeps its own
   * `reasoningEffort`; a native entry changes only the provider and model, as before.
   */
  resolveForSpawn(
    role: SupportedSubagentRole,
    definition: SubagentDefinition,
    external?: (entry: TierModelPoolEntry) => boolean,
  ): SubagentDefinition {
    // Mentor fans a question out across every `agent.mentorPool` entry
    // (`delegation/direct/subagent-callbacks.ts`); it never round-robins, so this selector must not touch
    // it even though the settings UI keys mentor to the same pool-editor
    // config.
    if (role === 'mentor') return definition;
    const settingKey = getSubagentPoolSettingKeyForRole(role);
    if (!settingKey) return definition;
    const entries = toTierModelPoolEntries(this.settings.getDynamic(settingKey));
    if (entries.length === 0) return definition;

    const cursor = this.#cursors.get(role) ?? 0;
    const failures: string[] = [];
    for (let offset = 0; offset < entries.length; offset++) {
      const index = (cursor + offset) % entries.length;
      const entry = entries[index]!;
      const routed = isExternalAgentEntry(entry);
      if (routed && !external?.(entry)) continue;
      const candidate: SubagentDefinition = routed
        ? { ...definition, ...entry, reasoningEffort: entry.reasoningEffort ?? definition.reasoningEffort }
        : { ...definition, provider: entry.provider, model: entry.model };
      const health = this.#unhealthy.get(entryKey(candidate));
      if (health && health.until > this.now()) {
        failures.push(`${candidate.provider}/${candidate.model}: ${health.failure}`);
        continue;
      }
      this.#cursors.set(role, index + 1);
      return candidate;
    }
    // Every entry was an external agent this spawn may not use: the role's native model.
    if (!failures.length) return definition;
    throw new Error(`No healthy model in ${settingKey} pool: ${failures.join('; ')}`);
  }

  /** The external providers in the role's current tier pool, once each. */
  externalProviders(role: SupportedSubagentRole): readonly ExternalAgentProvider[] {
    const settingKey = role === 'mentor' ? undefined : getSubagentPoolSettingKeyForRole(role);
    if (!settingKey) return [];
    const entries = toTierModelPoolEntries(this.settings.getDynamic(settingKey));
    return [...new Set(entries.filter(isExternalAgentEntry).map((entry) => entry.provider))];
  }

  /** True when the role has a configured, non-empty pool right now. */
  hasPool(role: SupportedSubagentRole): boolean {
    if (role === 'mentor') return false;
    const settingKey = getSubagentPoolSettingKeyForRole(role);
    if (!settingKey) return false;
    return toTierModelPoolEntries(this.settings.getDynamic(settingKey)).length > 0;
  }
}
