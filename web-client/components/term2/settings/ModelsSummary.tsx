'use client';

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Loader2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { SettingRow, SUMMARY_GRID, SUMMARY_LABEL, SUMMARY_VALUE_INDENT, type RowStatus } from './SettingRow';
import { itemKeys, type SettingItem } from './settings-catalog';
import { groupSettingItems } from './settings-groups';

type PoolEntry = { provider?: string; model?: string };

const shortModel = (id: string) => id.slice(id.lastIndexOf('/') + 1);

/**
 * The Models section as a summary: one line per setting with the chosen models in focus.
 * Clicking a line opens its editor underneath; one editor is open at a time.
 */
export function ModelsSummary({
  items,
  value,
  providerLabel,
  isModified,
  lockedReason,
  status,
  editor,
  onCommit,
  onReset,
}: {
  items: SettingItem[];
  value: (key: string) => unknown;
  providerLabel: (id: string) => string;
  isModified: (item: SettingItem) => boolean;
  lockedReason: (item: SettingItem) => string | undefined;
  status: (item: SettingItem) => RowStatus | undefined;
  /** The full editor for list rows (models, favorites, nicknames) and the tier effort picker. */
  editor: (item: SettingItem) => ReactNode;
  onCommit: (item: SettingItem, value: unknown) => void;
  onReset: (item: SettingItem) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    if (!openId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
      event.preventDefault();
      setOpenId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openId]);

  const groups = groupSettingItems(items);

  /** The bold part of a line, with quieter extras after it. */
  const summary = (item: SettingItem): ReactNode => {
    const stored = value(itemKeys(item)[0] ?? item.id);
    const empty = (text: string) => <span className="text-body font-normal text-muted-foreground">{text}</span>;
    const more = (count: number) =>
      count > 0 ? <span className="text-ui font-normal text-muted-foreground"> · +{count} more</span> : null;
    if (item.kind === 'model-tier' || item.kind === 'model-pool') {
      const pool = Array.isArray(stored) ? (stored as PoolEntry[]).filter((entry) => entry?.model) : [];
      if (pool.length === 0) return empty(item.kind === 'model-tier' ? 'Same as the chat' : 'None');
      const [first] = pool;
      return (
        <>
          {shortModel(first!.model!)}
          {first!.provider && (
            <span className="ml-1.5 text-ui font-normal text-muted-foreground">{providerLabel(first!.provider)}</span>
          )}
          {more(pool.length - 1)}
        </>
      );
    }
    if (item.kind === 'favorites') {
      const list = Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === 'string') : [];
      if (list.length === 0) return empty('None');
      return (
        <>
          {list.slice(0, 2).map(shortModel).join(', ')}
          {more(list.length - 2)}
        </>
      );
    }
    if (item.kind === 'image-input') {
      const count = stored && typeof stored === 'object' ? Object.keys(stored).length : 0;
      return count ? `${count} override${count === 1 ? '' : 's'}` : empty('Automatic');
    }
    if (item.kind === 'nicknames') {
      const names = stored && typeof stored === 'object' && !Array.isArray(stored) ? Object.keys(stored) : [];
      if (names.length === 0) return empty('None');
      return (
        <>
          {names.slice(0, 3).join(', ')}
          {more(names.length - 3)}
        </>
      );
    }
    if (typeof stored === 'string' && stored) return shortModel(stored);
    return empty(item.placeholder ?? 'None');
  };

  /** The tier effort, shown on the right of the line. */
  const effort = (item: SettingItem): string => {
    const key = item.kind === 'model-tier' ? itemKeys(item)[1] : undefined;
    const stored = key ? value(key) : undefined;
    if (typeof stored !== 'string' || !stored) return '';
    return item.options?.find((option) => option.value === stored)?.label ?? (stored === 'default' ? 'Model default' : stored);
  };

  const footer = (item: SettingItem) => {
    const state = status(item);
    const locked = lockedReason(item);
    return (
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta">
        {state?.state === 'saving' && <Loader2 aria-label="Saving" className="size-3.5 animate-spin text-muted-foreground" />}
        {state?.state === 'saved' && (
          <span role="status" className="inline-flex items-center gap-1 text-success">
            <Check className="size-3.5" />
            Saved
          </span>
        )}
        {state?.state === 'error' && (
          <span role="alert" className="inline-flex items-center gap-1 text-destructive">
            <CircleAlert className="size-3.5" />
            {state.message}
          </span>
        )}
        {locked && <span className="text-muted-foreground">{locked}</span>}
        <span className="flex-1" />
        {isModified(item) && !locked && (
          <button
            type="button"
            onClick={() => onReset(item)}
            className="text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground"
          >
            Reset to default
          </button>
        )}
      </div>
    );
  };

  const row = (item: SettingItem) => {
    if (item.kind === 'boolean') {
      return (
        <SettingRow
          key={item.id}
          item={item}
          value={value(item.id)}
          modified={isModified(item)}
          lockedReason={lockedReason(item)}
          status={status(item)}
          onCommit={(next) => onCommit(item, next)}
          onReset={() => onReset(item)}
        />
      );
    }
    const open = openId === item.id;
    const panelId = `model-setting-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    return (
      <Fragment key={item.id}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpenId(open ? null : item.id)}
          className={cn(
            SUMMARY_GRID,
            'w-full items-center text-left transition-colors hover:bg-accent',
            open ? 'rounded-t-control bg-muted' : 'rounded-control',
          )}
        >
          <span className={cn(SUMMARY_LABEL, 'text-ui text-muted-foreground')}>{item.label}</span>
          <span className="flex min-h-7 items-center truncate text-body font-medium text-foreground">{summary(item)}</span>
          <span className="min-w-16 text-right text-ui text-muted-foreground">{effort(item)}</span>
          <span aria-hidden className="w-6" />
        </button>
        {open && (
          <div id={panelId} data-settings-inline-open="" className={cn('mb-1 rounded-b-control bg-muted px-2 pb-2 pt-1.5', SUMMARY_VALUE_INDENT)}>
            <p className="mb-2.5 text-ui text-muted-foreground">{item.description}</p>
            {item.kind === 'text' ? (
              <InlineText
                value={value(item.id)}
                placeholder={item.placeholder}
                label={item.label}
                disabled={Boolean(lockedReason(item)) || status(item)?.state === 'saving'}
                onCommit={(next) => onCommit(item, next)}
              />
            ) : (
              editor(item)
            )}
            {footer(item)}
          </div>
        )}
      </Fragment>
    );
  };

  return (
    <div className="-mx-2 mt-2">
      {groups.map((group) => (
        <section key={group.key} className="mt-7">
          {group.copy && (
            <h3 className="mb-1.5 px-2 text-meta text-muted-foreground">
              <span className="font-medium uppercase tracking-wide">{group.copy.label}</span>
              {group.copy.note && <span> · {group.copy.note}</span>}
            </h3>
          )}
          {group.items.map(row)}
        </section>
      ))}
    </div>
  );
}

/** A text value that saves on Enter or blur; clearing it resets the setting. */
function InlineText({
  value,
  placeholder,
  label,
  disabled,
  onCommit,
}: {
  value: unknown;
  placeholder?: string;
  label: string;
  disabled?: boolean;
  onCommit: (value: string | null) => void;
}) {
  const shown = typeof value === 'string' ? value : '';
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    if (next !== shown) onCommit(next === '' ? null : next);
  };
  return (
    <Input
      value={draft ?? shown}
      placeholder={placeholder}
      aria-label={label}
      disabled={disabled}
      data-escape-cancels-edit
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape' && draft !== null) {
          event.preventDefault();
          setDraft(null);
        }
      }}
      className="h-8 w-full bg-background sm:w-72"
    />
  );
}
