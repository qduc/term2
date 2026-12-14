'use client';

import { useState } from 'react';
import { useLoadOnOpen } from '../../hooks/useLoadOnOpen';
import { History, Loader2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { RewindTargetSummary } from '../../lib/term2/types';
import { useServerData } from './shell/ShellContext';

/** The checkpoint selected when the dialog opens: the one named, else the latest. */
function defaultTargetId(targets: readonly RewindTargetSummary[], initialTurnId: string | null | undefined): string | null {
  const match = initialTurnId
    ? targets.find((t) => t.turnId === initialTurnId || t.targetId === initialTurnId)
    : targets[targets.length - 1];
  return match?.targetId ?? targets[0]?.targetId ?? null;
}

const NO_TARGETS: RewindTargetSummary[] = [];

export function RewindContent({
  sessionId,
  initialTurnId,
  expectedRevision,
  onRewind,
  onClose,
}: {
  sessionId: string;
  initialTurnId?: string | null;
  expectedRevision?: string;
  onRewind: (target: RewindTargetSummary, restoreText: boolean) => Promise<void>;
  onClose: () => void;
}) {
  // Read each time the dialog opens: a turn or a rewind changes the list.
  const opened = useLoadOnOpen(useServerData().rewindTargets, sessionId);
  const targets = opened.status === 'ready' ? opened.data : NO_TARGETS;
  const loading = opened.status === 'loading';
  // A failed rewind; a failed load is shown from the resource.
  const [rewindError, setError] = useState<string | null>(null);
  const error =
    rewindError ?? (opened.status === 'failed' ? opened.error || 'Could not load rewind points.' : null);
  // Null until the user picks: the default checkpoint then.
  const [pickedId, setSelectedId] = useState<string | null>(null);
  const selectedId = pickedId ?? defaultTargetId(targets, initialTurnId);
  const [busy, setBusy] = useState(false);

  const selected = targets.find((t) => t.targetId === selectedId) ?? null;
  const files = selected?.editedFiles ?? selected?.affectedFiles ?? [];

  const confirm = async (restoreText: boolean) => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRewind(selected, restoreText);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rewind failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-ui">
      <p className="text-muted-foreground">
        Choose a previous message to rewind to. Later turns in this conversation will be discarded, and you can edit and
        resend your prompt.
      </p>

      {loading && (
        <div className="flex items-center gap-2 py-6 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading conversation checkpoints…
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-control border border-destructive-border bg-destructive-subtle px-3 py-2 text-meta text-destructive">
          {error}
        </p>
      )}

      {!loading && targets.length === 0 && !error && (
        <p className="rounded-card bg-muted px-3.5 py-3 text-muted-foreground">
          No earlier checkpoints are available to rewind to yet.
        </p>
      )}

      {!loading && targets.length > 0 && (
        <ul
          className="max-h-60 space-y-1.5 overflow-y-auto pr-1 scrollbar-thin"
          role="radiogroup"
          aria-label="Rewind checkpoints"
          onKeyDown={(event) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            if (targets.length === 0) return;
            event.preventDefault();
            const currentIndex = targets.findIndex((t) => t.targetId === selectedId);
            let nextIndex = 0;
            if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = targets.length - 1;
            else {
              const step = event.key === 'ArrowDown' ? 1 : -1;
              nextIndex = currentIndex === -1 ? 0 : (currentIndex + step + targets.length) % targets.length;
            }
            const next = targets[nextIndex];
            if (!next) return;
            setSelectedId(next.targetId);
            const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
            buttons[nextIndex]?.focus();
          }}
        >
          {targets.map((target, index) => {
            const active = target.targetId === selectedId;
            return (
              <li key={target.targetId}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setSelectedId(target.targetId)}
                  className={`flex w-full items-start gap-2.5 rounded-card border p-3 text-left transition-colors ${
                    active
                      ? 'border-brand-border bg-brand-subtle'
                      : 'border-border hover:bg-accent'
                  }`}
                >
                  <History className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-foreground">
                      #{index + 1} · {target.text.trim().split('\n')[0] || '(empty prompt)'}
                    </span>
                    <span className="mt-0.5 block text-meta text-muted-foreground">
                      Discards {target.discardedTurns} turn{target.discardedTurns === 1 ? '' : 's'}
                      {(target.editedFiles?.length ?? target.affectedFiles?.length ?? 0) > 0
                        ? ` · ${(target.editedFiles ?? target.affectedFiles ?? []).length} file(s) touched after this point`
                        : ''}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {selected && files.length > 0 && (
        <div className="rounded-card border border-warning-border bg-warning-subtle p-3 text-meta text-foreground">
          <p className="font-medium">Files changed after this message:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-meta">
            {files.slice(0, 8).map((file) => (
              <li key={file}>{file}</li>
            ))}
            {files.length > 8 && <li>and {files.length - 8} more…</li>}
          </ul>
          <p className="mt-1.5 text-meta opacity-80">
            Rewinding removes the conversation turns; verify file changes on disk if needed.
          </p>
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="button" disabled={!selected || busy} onClick={() => void confirm(true)}>
          {busy ? <Loader2 className="animate-spin" /> : <RotateCcw />}
          Rewind &amp; edit prompt
        </Button>
      </div>
      {expectedRevision ? <span className="sr-only">{expectedRevision}</span> : null}
    </div>
  );
}
