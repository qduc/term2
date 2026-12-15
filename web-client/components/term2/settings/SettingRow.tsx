'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Loader2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { fromDisplay, toDisplay, type SettingItem } from './settings-catalog';

export type RowStatus = { state: 'saving' } | { state: 'saved' } | { state: 'error'; message: string };
/** 'saving' when the change is being saved now; 'confirming' when it first waits for a confirmation. */
export type CommitResult = 'saving' | 'confirming' | void;

export function controlId(id: string): string {
  return `setting-${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function valueText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}


/**
 * Spacing: 4px between the lines inside a row (value, description, hint), 20px between rows, so a row's
 * lines read as one item however many lines its description wraps to.
 *
 * The grid every settings line shares, so labels and values start at the same place in every section:
 * label, value (the loudest part), a control on the right, and a fixed slot for save state and Reset.
 * It follows the width of the settings column (the `@container` in SettingsPage), not the window: with the
 * section list beside it a tablet-wide column is narrow, so the label takes its own line until the column
 * is 36rem wide.
 */
export const SUMMARY_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto_1.5rem] items-start gap-x-4 gap-y-0.5 px-2 py-2.5 @xl:grid-cols-[12rem_minmax(0,1fr)_auto_1.5rem]';
/** The label's cell: its own line in a narrow column, the first column otherwise. */
export const SUMMARY_LABEL = 'col-span-3 @xl:col-span-1';
/** Indent that lines an open editor up with the value column (px-2 + 12rem + gap-x-4). */
export const SUMMARY_VALUE_INDENT = '@xl:pl-54';

/** Controls drawn as plain text until hovered or focused, so the value, not its box, is what the eye reads. */
const QUIET_CONTROL =
  '-ml-1.5 border-transparent bg-transparent px-1.5 text-body font-medium placeholder:font-normal hover:border-input';
/**
 * Typed values (numbers, paths) keep a faint dashed underline at rest: the one sign, without hover (touch has
 * none), that the bold text can be edited. Hover and focus draw the full box.
 */
const EDITABLE_TEXT = 'border-dashed border-b-input hover:border-solid focus-visible:border-solid';
/** No stepper arrows: they appear on focus and would push the unit sideways. Arrow keys still step. */
const NO_STEPPER =
  '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

/**
 * A number in display units (seconds, percent) that saves on Enter or blur, in stored units.
 * Escape or an empty field puts the saved value back.
 */
export function NumberField({
  id,
  value,
  factor = 1,
  unit,
  min,
  max,
  step,
  integer,
  disabled,
  saving,
  label,
  onCommit,
}: {
  id: string;
  value: unknown;
  integer?: boolean;
  factor?: number;
  unit?: string;
  min?: number;
  max?: number;
  step?: string;
  disabled?: boolean;
  saving?: boolean;
  label?: string;
  onCommit: (stored: number) => CommitResult;
}) {
  const shown = typeof value === 'number' ? String(toDisplay(value, factor)) : '';
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The typed value stays visible while it saves instead of flashing back to the old one.
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (!saving) setPending(null);
  }, [saving]);

  const commit = () => {
    if (draft === null) return;
    const raw = draft.trim();
    if (raw === '' || raw === shown) {
      setDraft(null);
      setError(null);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || (min !== undefined && parsed < min) || (max !== undefined && parsed > max)) {
      setError(
        min !== undefined && max !== undefined
          ? `Enter a number from ${min} to ${max}.`
          : min !== undefined
            ? `Enter a number of at least ${min}.`
            : 'Enter a number.',
      );
      return;
    }
    if (integer && factor === 1 && !Number.isInteger(parsed)) {
      setError('Enter a whole number.');
      return;
    }
    // A rejected entry stays in the box beside its error, so it can be corrected; Escape restores the saved value.
    setDraft(null);
    setError(null);
    // Seconds may have decimals; the stored milliseconds must still be whole.
    const stored = integer ? Math.round(fromDisplay(parsed, factor)) : fromDisplay(parsed, factor);
    if (onCommit(stored) === 'saving') setPending(raw);
  };

  return (
    <span className="inline-flex flex-col items-start">
      <span className="inline-flex items-center gap-1">
        <Input
          id={id}
          type="number"
          inputMode="decimal"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={draft ?? pending ?? shown}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          data-escape-cancels-edit
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            } else if (event.key === 'Escape') {
              setDraft(null);
              setError(null);
            }
          }}
          className={cn(QUIET_CONTROL, EDITABLE_TEXT, NO_STEPPER, 'field-sizing-content w-auto min-w-8 max-w-32')}
        />
        {unit && <span className="text-ui text-muted-foreground">{unit}</span>}
      </span>
      {error && (
        <span role="alert" className="flex items-center gap-1.5 text-meta text-destructive">
          <CircleAlert className="size-3.5 shrink-0" />
          {error}
        </span>
      )}
    </span>
  );
}

/**
 * A text value that saves on Enter or blur. Clearing it resets the setting. Without a
 * placeholder it is a web address.
 */
function TextField({
  id,
  value,
  label,
  placeholder,
  disabled,
  saving,
  onCommit,
}: {
  id: string;
  value: unknown;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  saving?: boolean;
  onCommit: (value: string | null) => CommitResult;
}) {
  const shown = valueText(value);
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (!saving) setPending(null);
  }, [saving]);
  const commit = () => {
    if (draft === null) return;
    const raw = draft.trim();
    setDraft(null);
    if (raw === shown) return;
    if (onCommit(raw === '' ? null : raw) === 'saving') setPending(raw);
  };
  return (
    <Input
      id={id}
      type="text"
      aria-label={label}
      inputMode={placeholder ? 'text' : 'url'}
      value={draft ?? pending ?? shown}
      disabled={disabled}
      placeholder={placeholder ?? 'https://'}
      data-escape-cancels-edit
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') setDraft(null);
      }}
      className={cn(QUIET_CONTROL, EDITABLE_TEXT, 'field-sizing-content w-auto min-w-24 max-w-full')}
    />
  );
}

/**
 * The right-hand slot: saving and saved state, or Reset for a changed value. It keeps its width when
 * empty, so a value that changes never moves the line.
 */
export function RowStateSlot({
  label,
  status,
  canReset,
  defaultLabel,
  onReset,
}: {
  label: string;
  status?: RowStatus;
  canReset: boolean;
  defaultLabel?: string;
  onReset: () => void;
}) {
  return (
    <div className="flex h-7 w-6 items-center justify-center">
      {status?.state === 'saving' ? (
        <Loader2 aria-label="Saving" className="size-3.5 animate-spin text-muted-foreground" />
      ) : status?.state === 'saved' ? (
        <span role="status" className="text-success">
          <Check aria-hidden className="size-3.5" />
          <span className="sr-only">Saved</span>
        </span>
      ) : canReset ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Reset to default"
          title={defaultLabel ? `Reset ${label} to ${defaultLabel}` : `Reset ${label} to its default`}
          onClick={onReset}
          className="text-muted-foreground"
        >
          <RotateCcw />
        </Button>
      ) : null}
    </div>
  );
}

/**
 * One settings line: the label, the value in bold as a control that reads like text (one click edits it),
 * a switch on the right for on/off settings, and the state slot. Saves as soon as it changes.
 */
export function SettingRow({
  item,
  breadcrumb,
  value,
  modified,
  defaultLabel,
  lockedReason,
  status,
  onCommit,
  onReset,
  control,
  trailing,
}: {
  item: SettingItem;
  /** "Section › Group" path, shown above the line in search results. */
  breadcrumb?: string;
  /** The stored value, for single-value rows. */
  value: unknown;
  modified: boolean;
  /** The default, in words ("120 seconds", "Ask first"), shown beside a changed value. */
  defaultLabel?: string;
  /** Why the value cannot be changed here (for example, set by an environment variable). */
  lockedReason?: string;
  status?: RowStatus;
  onCommit: (value: unknown) => CommitResult;
  onReset: () => void;
  /** Replaces the built-in value (API keys, lists and combined controls). */
  control?: ReactNode;
  /** Replaces the built-in right-hand control (the switch of a combined control). */
  trailing?: ReactNode;
}) {
  const id = controlId(item.id);
  const saving = status?.state === 'saving';
  const disabled = Boolean(lockedReason) || saving;
  const selectedHint =
    item.kind === 'select' ? item.options?.find((option) => option.value === value)?.hint : undefined;
  const isSwitch = item.kind === 'boolean';

  let input: ReactNode = control;
  if (!input && isSwitch) {
    input = <span className="text-ui text-muted-foreground">{item.description}</span>;
  } else if (!input && item.kind === 'select' && item.options) {
    const current = valueText(value);
    input = (
      <Select value={current} disabled={disabled} onValueChange={(next) => onCommit(next)}>
        <SelectTrigger id={id} aria-label={item.label} className={cn(QUIET_CONTROL, 'max-w-full')}>
          <SelectValue placeholder={item.placeholder} />
        </SelectTrigger>
        <SelectContent>
          {current && !item.options.some((option) => option.value === current) && (
            <SelectItem value={current}>{current}</SelectItem>
          )}
          {item.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  } else if (!input && item.kind === 'number') {
    input = (
      <NumberField
        id={id}
        label={item.label}
        value={value}
        factor={item.factor}
        unit={item.unit}
        min={item.min}
        max={item.max}
        step={item.step}
        integer={item.integer}
        disabled={disabled}
        saving={saving}
        onCommit={(stored) => onCommit(stored)}
      />
    );
  } else if (!input) {
    input = (
      <TextField
        id={id}
        label={item.label}
        value={value}
        placeholder={item.placeholder}
        disabled={disabled}
        saving={saving}
        onCommit={(next) => onCommit(next)}
      />
    );
  }

  const right: ReactNode =
    trailing ??
    (isSwitch ? (
      <Switch
        id={id}
        aria-label={item.label}
        checked={value === true}
        disabled={disabled}
        onCheckedChange={(checked) => onCommit(checked)}
      />
    ) : null);

  return (
    <div role="group" aria-label={item.label} className={SUMMARY_GRID}>
      {breadcrumb && <p className="col-span-full mb-1 text-meta text-muted-foreground">{breadcrumb}</p>}
      <div className={cn(SUMMARY_LABEL, 'pt-1')}>
        <p className="text-ui text-muted-foreground">{item.label}</p>
      </div>
      <div className="min-w-0">
        <div className="flex min-h-7 flex-wrap items-center gap-x-2">
          {input}
          {modified && defaultLabel && !isSwitch && (
            <span className="text-ui text-muted-foreground">· default {defaultLabel}</span>
          )}
        </div>
        {!isSwitch && item.description && <p className="mt-1 text-ui text-muted-foreground">{item.description}</p>}
        {selectedHint && <p className="mt-1 text-ui text-foreground">{selectedHint}</p>}
        {lockedReason && <p className="mt-1.5 text-meta text-muted-foreground">{lockedReason}</p>}
        {status?.state === 'error' && (
          <p role="alert" className="mt-1.5 flex items-center gap-1.5 text-meta text-destructive">
            <CircleAlert className="size-3.5 shrink-0" />
            {status.message}
          </p>
        )}
      </div>
      <div className="flex h-7 items-center">{right}</div>
      <RowStateSlot
        label={item.label}
        status={status}
        canReset={modified && !lockedReason && !saving}
        defaultLabel={defaultLabel}
        onReset={onReset}
      />
    </div>
  );
}
