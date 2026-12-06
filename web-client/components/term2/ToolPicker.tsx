'use client';

import { ChevronDown, Lock, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import {
  SESSION_TOOL_TOGGLE_KEYS,
  type SessionConfigRecord,
  type SessionToolToggleKey,
  type SettingsProjection,
  type WorkspaceAlias,
} from '../../lib/term2/types';
import { TOOL_ITEMS } from './settings/settings-catalog-parity';

export const TOOLS_LOCKED_TOOLTIP = 'Tools can only be changed in a new chat to preserve the prompt cache.';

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

function constraintNoteFor(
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

export function ToolPickerPill({
  enabledCount,
  totalCount,
  readOnly,
  disabled,
  open,
  onClick,
}: {
  enabledCount: number;
  totalCount: number;
  readOnly: boolean;
  disabled: boolean;
  open: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-tool-picker-pill=""
      disabled={disabled}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={
        readOnly
          ? `Tools: ${enabledCount} of ${totalCount} enabled (locked for this chat)`
          : `Tools: ${enabledCount} of ${totalCount} enabled`
      }
      title={
        readOnly
          ? `${TOOLS_LOCKED_TOOLTIP} Click to view active tools.`
          : `Tools: ${enabledCount} of ${totalCount} enabled — click to change`
      }
      onClick={onClick}
      className={cn(
        'rounded-full',
        !readOnly &&
          'border-zinc-400/50 bg-zinc-500/[0.06] text-zinc-800 hover:bg-zinc-500/10 dark:border-zinc-500/40 dark:bg-zinc-400/10 dark:text-zinc-200',
      )}
    >
      <Wrench aria-hidden />
      <span>
        {enabledCount}/{totalCount} tools
      </span>
      {readOnly ? <Lock aria-hidden className="opacity-60" /> : <ChevronDown aria-hidden className="opacity-60" />}
    </Button>
  );
}

export function ToolPickerPopover({
  toolToggles,
  defaults,
  readOnly,
  mode,
  workspace,
  settings,
  onToggle,
  onSetAll,
  onReset,
}: {
  toolToggles: Record<SessionToolToggleKey, boolean>;
  defaults: Record<SessionToolToggleKey, boolean>;
  readOnly: boolean;
  mode?: SessionConfigRecord['mode'];
  workspace?: WorkspaceAlias | null;
  settings: SettingsProjection | null;
  onToggle: (key: SessionToolToggleKey, enabled: boolean) => void;
  onSetAll: (enabled: boolean) => void;
  onReset: () => void;
}) {
  const { enabledCount, totalCount, customizedCount } = summarizeToolToggles(toolToggles, defaults);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b px-3 py-2">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
            Tools
          </span>
          <span className="flex items-center gap-2">
            {!readOnly && (
              <span className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={enabledCount === totalCount}
                  onClick={() => onSetAll(true)}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  All
                </button>
                <span aria-hidden className="opacity-40">
                  ·
                </span>
                <button
                  type="button"
                  disabled={enabledCount === 0}
                  onClick={() => onSetAll(false)}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  None
                </button>
              </span>
            )}
            <span>
              {enabledCount}/{totalCount} on
            </span>
          </span>
        </div>
        {readOnly && (
          <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
            <Lock aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />
            <span>{TOOLS_LOCKED_TOOLTIP}</span>
          </p>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1 scrollbar-thin">
        {TOOL_PICKER_ITEMS.map((item) => {
          const checked = toolToggles[item.key] !== false;
          const note = constraintNoteFor(item.key, checked, { mode, workspace, settings });
          const switchId = `tool-picker-${item.key}`;
          return (
            <label
              key={item.key}
              htmlFor={switchId}
              className={cn(
                'flex items-start gap-3 rounded-md px-2.5 py-2 transition-colors',
                readOnly ? 'cursor-default' : 'cursor-pointer hover:bg-accent/60',
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-foreground">{item.label}</span>
                {item.description && (
                  <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">{item.description}</span>
                )}
                {note && (
                  <span
                    className={cn(
                      'mt-1 block text-xs leading-4',
                      note.tone === 'warning'
                        ? 'text-amber-700 dark:text-amber-300'
                        : 'text-muted-foreground/85',
                    )}
                  >
                    {note.text}
                  </span>
                )}
              </span>
              <Switch
                id={switchId}
                checked={checked}
                disabled={readOnly}
                aria-label={item.label}
                onCheckedChange={(next) => onToggle(item.key, next)}
                className="mt-0.5"
              />
            </label>
          );
        })}
      </div>

      {!readOnly && customizedCount > 0 && (
        <div className="shrink-0 border-t px-3 py-2">
          <Button type="button" variant="link" size="xs" className="h-auto p-0" onClick={onReset}>
            Reset to defaults
          </Button>
        </div>
      )}
    </div>
  );
}
