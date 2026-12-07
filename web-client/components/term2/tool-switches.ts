/** The tool switches a chat can set, with their Settings labels and the reasons one may have no effect. */
import {
  SESSION_TOOL_TOGGLE_KEYS,
  type SessionConfigRecord,
  type SessionToolToggleKey,
  type SettingsProjection,
  type WorkspaceAlias,
} from '../../lib/term2/types';
import { TOOL_ITEMS } from './settings/settings-catalog-parity';

const TOOL_KEY_SET = new Set<string>(SESSION_TOOL_TOGGLE_KEYS);

export interface ToolPickerItem {
  readonly key: SessionToolToggleKey;
  readonly label: string;
  readonly description: string;
}

/** Same order, labels and descriptions as Settings -> Tools. */
export const TOOL_PICKER_ITEMS: readonly ToolPickerItem[] = TOOL_ITEMS.filter(
  (item) => item.groupId === 'agent-tools' && TOOL_KEY_SET.has(item.id),
).map((item) => ({
  key: item.id as SessionToolToggleKey,
  label: item.label,
  description: item.description ?? '',
}));

export function readDefaultToolToggles(settings: SettingsProjection | null): Record<SessionToolToggleKey, boolean> {
  const defaults = settings?.settings.safeDefaults;
  const result = {} as Record<SessionToolToggleKey, boolean>;
  for (const key of SESSION_TOOL_TOGGLE_KEYS) {
    result[key] = defaults?.[key]?.value !== false;
  }
  return result;
}

export function summarizeToolToggles(
  effective: Record<SessionToolToggleKey, boolean>,
  defaults: Record<SessionToolToggleKey, boolean>,
): { enabledCount: number; totalCount: number; customizedCount: number } {
  let enabledCount = 0;
  let customizedCount = 0;
  for (const key of SESSION_TOOL_TOGGLE_KEYS) {
    if (effective[key]) enabledCount += 1;
    if (effective[key] !== defaults[key]) customizedCount += 1;
  }
  return { enabledCount, totalCount: SESSION_TOOL_TOGGLE_KEYS.length, customizedCount };
}

function hasMentorModels(settings: SettingsProjection | null): boolean {
  const pool = settings?.settings.safeDefaults['agent.mentorPool']?.value;
  return Array.isArray(pool) && pool.length > 0;
}

export function constraintNoteFor(
  key: SessionToolToggleKey,
  enabled: boolean,
  context: {
    mode?: SessionConfigRecord['mode'];
    workspace?: WorkspaceAlias | null;
    settings: SettingsProjection | null;
  },
): { tone: 'warning' | 'muted'; text: string } | null {
  if (key === 'tools.fileWrite.enabled' && context.workspace?.access === 'read') {
    return { tone: 'muted', text: 'Folder is read-only; file edits are disabled.' };
  }
  if (key === 'tools.codeContext.enabled' && context.workspace?.kind === 'ssh') {
    return { tone: 'muted', text: 'Unavailable on remote SSH workspaces.' };
  }
  if (key === 'tools.mentor.enabled' && enabled && context.settings && !hasMentorModels(context.settings)) {
    return { tone: 'muted', text: 'No mentor models configured in Settings.' };
  }
  return null;
}
