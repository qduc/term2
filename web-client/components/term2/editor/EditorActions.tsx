'use client';

import { createContext, useContext, useRef } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { Change, Draft, Scope, projectDraft } from '@/lib/term2/conversation-editor/draft';

export interface EditorControls {
  source: string;
  revision: string;
  draft: Draft;
  projection: ReturnType<typeof projectDraft>;
  error?: { id?: string; message: string };
  preview: Scope | null;
  setPreview(value: Scope | null): void;
  expanded: ReadonlySet<string>;
  toggle(id: string): void;
  selected: ReadonlySet<string>;
  select(index: number, range: boolean): void;
  change(action: Change, focus: string): void;
  editing: string | null;
  edit(id: string | null): void;
}

const Controls = createContext<EditorControls | null>(null);
export const EditorProvider = Controls.Provider;
export const useEditor = () => useContext(Controls)!;

/** Pulse once. The attribute is also the exact preview boundary used by the browser flows. */
export function useRemovalPreview(id: string, className: string) {
  const { preview } = useEditor();
  const affected = preview?.ids.includes(id);
  return {
    'data-removal-preview': affected || undefined,
    className: cn('rounded-control', className, affected && 'bg-destructive-subtle ring-1 ring-destructive-border'),
  };
}

export function Remove({ scope, label }: { scope: Scope; label?: string }) {
  const { preview, setPreview, change, editing } = useEditor();
  const touch = useRef(false);
  const active =
    preview && scope.ids.length === preview.ids.length && scope.ids.every((id, i) => id === preview.ids[i]);
  const show = () => setPreview(scope);
  const clear = () => {
    if (active) setPreview(null);
  };
  const name = label ?? `Remove ${scope.label}`;
  return (
    <Button
      variant={label ? 'destructive' : 'ghost'}
      size={label ? 'default' : 'icon'}
      aria-label={name}
      aria-description={scope.description}
      title={name}
      disabled={Boolean(editing)}
      className={cn(
        label
          ? 'pointer-coarse:h-9'
          : 'text-muted-foreground hover:bg-destructive-subtle hover:text-destructive focus-visible:text-destructive pointer-coarse:size-9',
        active && 'text-destructive',
      )}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') show();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') clear();
      }}
      onPointerDown={(event) => {
        touch.current = event.pointerType === 'touch' && !active;
      }}
      onFocus={show}
      onBlur={clear}
      onClick={() => {
        if (touch.current) {
          touch.current = false;
          show();
        } else {
          change({ kind: 'remove', ids: scope.ids }, scope.ids[0]!);
        }
      }}
    >
      <Trash2 className="size-3.5 pointer-coarse:size-4" />
      {label}
    </Button>
  );
}

export function Restore({ id, label }: { id: string; label: string }) {
  const { change, editing } = useEditor();
  return (
    <div className="flex min-h-8 items-center gap-3 px-1 text-ui text-muted-foreground">
      <span className="min-w-0 truncate">{label} removed</span>
      <span className="flex-1 border-b border-dashed border-border" />
      <Button
        variant="ghost"
        size="sm"
        className="text-brand-text pointer-coarse:h-9"
        data-editor-focus={id}
        disabled={Boolean(editing)}
        onClick={() => change({ kind: 'restore', id }, id)}
      >
        <RotateCcw /> Restore
      </Button>
    </div>
  );
}

export function Boundary({ ids }: { ids: string[] }) {
  const {
    projection: { cache },
    error,
  } = useEditor();
  return (
    <>
      {cache && ids.includes(cache.firstId) && (
        <p className="my-1 flex items-center gap-2 text-meta font-medium text-warning">
          Prompt cache may need rebuilding from here
          <span className="flex-1 border-t border-warning-border" />
        </p>
      )}
      {error?.id && ids.includes(error.id) && (
        <p role="alert" className="text-ui text-destructive">
          {error.message}
        </p>
      )}
    </>
  );
}
