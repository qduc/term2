'use client';

import { useState } from 'react';
import { Check, ChevronDown, Loader2, Shield, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { SessionApprovalMode } from '../../lib/term2/types';

export const APPROVAL_MODES: ReadonlyArray<{
  value: SessionApprovalMode;
  shortLabel: string;
  label: string;
  hint: string;
  caution?: boolean;
}> = [
  {
    value: 'off',
    shortLabel: 'Ask',
    label: 'Ask before tools',
    hint: 'Prompt before gated tools. File reads of granted paths do not prompt.',
  },
  {
    value: 'auto',
    shortLabel: 'Auto',
    label: 'Smart auto-approve',
    hint: 'Auto-approve low- and medium-risk actions; ask when unsure.',
  },
  {
    value: 'unattended',
    shortLabel: 'Unattended',
    label: 'Unattended (safe only)',
    hint: 'Auto-approve safe actions and refuse risky ones without waiting.',
  },
  {
    value: 'always',
    shortLabel: 'Auto-approve all',
    label: 'Auto-approve all',
    hint: 'Bypass eligible permission prompts automatically.',
    caution: true,
  },
];

function ModeIcon({ mode, className }: { mode: SessionApprovalMode; className?: string }) {
  switch (mode) {
    case 'auto':
      return <ShieldCheck aria-hidden className={className} />;
    case 'unattended':
      return <ShieldAlert aria-hidden className={className} />;
    case 'always':
      return <ShieldOff aria-hidden className={className} />;
    default:
      return <Shield aria-hidden className={className} />;
  }
}

export function ApprovalPicker({
  mode,
  disabled,
  busy,
  side = 'top',
  onSelect,
}: {
  mode: SessionApprovalMode;
  disabled: boolean;
  busy: boolean;
  side?: 'top' | 'bottom';
  onSelect: (mode: SessionApprovalMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmAlways, setConfirmAlways] = useState(false);

  const current = APPROVAL_MODES.find((item) => item.value === mode) ?? APPROVAL_MODES[0];

  const toneClass =
    mode === 'always'
      ? 'border-warning-border bg-warning-subtle text-warning hover:bg-warning-subtle'
      : mode === 'auto'
        ? 'border-brand-border bg-brand-subtle text-brand-text hover:bg-brand-subtle'
        : mode === 'unattended'
          ? 'border-brand-border bg-brand-subtle text-brand-text hover:bg-brand-subtle'
          : '';

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setConfirmAlways(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={disabled || busy}
          aria-haspopup="menu"
          aria-label={`Approval mode: ${current.label}`}
          title={`Approval mode: ${current.label} — click to change`}
          className={cn('rounded-full text-foreground disabled:opacity-75', toneClass)}
        >
          {busy ? <Loader2 aria-hidden className="animate-spin" /> : <ModeIcon mode={mode} />}
          <span>{current.shortLabel}</span>
          <ChevronDown aria-hidden className="opacity-60" />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        side={side}
        align="start"
        role="menu"
        aria-label="Select approval mode"
        className="w-72 gap-0 p-1"
        onOpenAutoFocus={(event) => {
          const menu = event.currentTarget as HTMLElement | null;
          const activeItem = menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]');
          if (activeItem) {
            event.preventDefault();
            activeItem.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (confirmAlways) {
            event.preventDefault();
            setConfirmAlways(false);
          }
        }}
        onKeyDown={(event) => {
          if (confirmAlways) return;
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
          );
          if (items.length === 0) return;
          event.preventDefault();
          const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
          let nextIndex = 0;
          if (event.key === 'Home') nextIndex = 0;
          else if (event.key === 'End') nextIndex = items.length - 1;
          else {
            const step = event.key === 'ArrowDown' ? 1 : -1;
            nextIndex = currentIndex === -1 ? 0 : (currentIndex + step + items.length) % items.length;
          }
          items[nextIndex]?.focus();
        }}
      >
          <p className="px-2.5 py-1.5 text-meta font-medium text-muted-foreground">
            Tool approval mode
          </p>

          {confirmAlways ? (
            <div className="space-y-2.5 rounded-control border border-warning-border bg-warning-subtle p-2.5 text-meta text-foreground">
              <p className="font-semibold">Auto-approve all tools in this chat?</p>
              <p className="text-meta opacity-90">
                Eligible file and command tools will run without asking for confirmation. Questions still require your
                answer.
              </p>
              <div className="flex justify-end gap-1.5 pt-1">
                <Button type="button" variant="outline" size="xs" onClick={() => setConfirmAlways(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="xs"
                  onClick={() => {
                    setConfirmAlways(false);
                    setOpen(false);
                    onSelect('always');
                  }}
                  variant="warning"
                >
                  Enable auto-approve all
                </Button>
              </div>
            </div>
          ) : (
            APPROVAL_MODES.map((item) => {
              const active = mode === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    if (item.value === 'always' && mode !== 'always') {
                      setConfirmAlways(true);
                      return;
                    }
                    setOpen(false);
                    if (item.value !== mode) onSelect(item.value);
                  }}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-control px-2.5 py-2 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent',
                    active && 'bg-accent text-foreground',
                  )}
                >
                  <ModeIcon
                    mode={item.value}
                    className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                      item.caution
                        ? 'text-warning'
                        : 'text-muted-foreground'
                    }`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-meta font-medium">{item.label}</span>
                    <span className="mt-0.5 block text-meta text-muted-foreground">
                      {item.hint}
                    </span>
                  </span>
                  {active && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                </button>
              );
            })
          )}
      </PopoverContent>
    </Popover>
  );
}
