import type { SettingItem } from './settings-catalog';

type GroupCopy = { readonly label: string; readonly note?: string };
const GROUPS = {
  sandbox: { label: 'Sandbox' },
  context: { label: 'Context' },
  'agent-tools': { label: 'Tools the agent can use' },
  'agent-behavior': { label: 'Agent behavior' },
  'helper-models': { label: 'Helper models', note: 'Used for side tasks, so the chat’s model stays on your work.' },
  'second-opinions': { label: 'Second opinions' },
  'model-picker': { label: 'Model picker' },
  openai: { label: 'OpenAI' },
  'run-budget': { label: 'Run budget' },
  'shell-and-tools': { label: 'Shell and tools' },
  model: { label: 'Model' },
  'per-turn': { label: 'Per turn' },
  diagnostics: { label: 'Diagnostics' },
} as const satisfies Record<string, GroupCopy>;

export type SettingGroupId = keyof typeof GROUPS;
export const settingGroupLabel = (id: SettingGroupId | undefined): string | undefined =>
  id === undefined ? undefined : GROUPS[id].label;

interface SettingGroup {
  readonly key: string;
  readonly copy?: GroupCopy;
  items: SettingItem[];
}

/**
 * Catalog IDs, not translated labels or adjacency, identify groups in first-appearance order.
 * Ungrouped rows remain in contiguous runs, keyed by their first row rather than their position.
 */
export function groupSettingItems(items: SettingItem[]): SettingGroup[] {
  const groups: SettingGroup[] = [];
  const named = new Map<SettingGroupId, SettingGroup>();
  for (const item of items) {
    const { groupId } = item;
    if (groupId !== undefined) {
      const existing = named.get(groupId);
      if (existing) {
        existing.items.push(item);
        continue;
      }
      const group: SettingGroup = { key: `group:${groupId}`, copy: GROUPS[groupId], items: [item] };
      named.set(groupId, group);
      groups.push(group);
      continue;
    }
    const last = groups.at(-1);
    if (last && !last.copy) last.items.push(item);
    else groups.push({ key: `rows:${item.id}`, items: [item] });
  }
  return groups;
}
