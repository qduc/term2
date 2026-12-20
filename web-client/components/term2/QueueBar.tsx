'use client';

import { useState } from 'react';
import { PauseCircle, Pencil, Play, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { QueueManageAction, Term2SessionView } from '../../lib/term2/types';
import { readQueueEntries } from '../../lib/term2/queue';

export function QueueBar({
  view,
  onManageQueue,
}: {
  view: Term2SessionView;
  onManageQueue: (action: QueueManageAction) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<{ id: string; revision?: number } | null>(null);
  const revision = view.session?.queueRevision;
  const [editDraft, setEditDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const entries = readQueueEntries(view);
  const queueState = view.session?.queueState;
  const paused = queueState === 'paused';

  const removed = editing && !entries.some((entry) => entry.messageId === editing.id);
  if (entries.length === 0 && !paused && !removed) return null;

  const runAction = async (action: QueueManageAction) => {
    setBusy(true);
    try {
      // A live update while typing must not silently rebase the draft.
      const expectedQueueRevision = action.action === 'edit' ? editing?.revision : revision;
      const ok = await onManageQueue({ ...action, expectedQueueRevision });
      if (ok && action.action === 'edit') {
        setEditing(null);
        setEditDraft('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pointer-events-auto mx-auto mb-2 max-w-[46rem] space-y-1.5">
      {removed && (
        <div className="rounded-card border border-border bg-muted px-3 py-2 text-meta">
          <p role="status">This message left the queue. You can still copy your unsaved edit.</p>
          <div className="flex items-center gap-2">
            <input readOnly aria-label="Unsaved queue edit" value={editDraft}
              className="min-w-0 flex-1 rounded-sm border border-border bg-card px-2 py-1" />
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>Dismiss</Button>
          </div>
        </div>
      )}
      {paused && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-warning-border bg-warning-subtle px-3.5 py-2 text-meta text-foreground"
        >
          <span className="flex items-center gap-2 font-medium">
            <PauseCircle className="h-4 w-4 shrink-0 text-warning" />
            Message queue is paused ({entries.length} waiting)
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="warning"
              size="sm"
              disabled={busy}
              onClick={() => void runAction({ action: 'resume' })}
            >
              <Play className="h-3 w-3" />
              Resume
            </Button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction({ action: 'discard' })}
              className="inline-flex items-center gap-1 rounded-control border border-warning-border px-2.5 py-1 font-medium text-foreground hover:bg-warning-subtle disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" />
              Discard all
            </button>
          </div>
        </div>
      )}

      {entries.length > 0 && (
        <div
          aria-label="Queued messages"
          className="rounded-card border border-border bg-muted px-3 py-2 text-meta"
        >
          <div className="mb-1 flex items-center justify-between text-meta font-medium text-muted-foreground">
            <span>Queued messages ({entries.length})</span>
            <span>Runs automatically when ready</span>
          </div>
          <ul className="space-y-1">
            {entries.map((entry) => (
              <li
                key={entry.messageId}
                className="flex items-center gap-2 rounded-control bg-card px-2.5 py-1.5"
              >
                <span
                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-meta font-medium ${
                    entry.delivery === 'steering'
                      ? 'bg-brand-subtle text-brand-text'
                      : 'bg-selected text-muted-foreground'
                  }`}
                >
                  {entry.delivery === 'steering' ? 'Steer' : 'Next'}
                </span>
                {editing?.id === entry.messageId ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (editDraft.trim()) {
                        void runAction({ action: 'edit', messageId: entry.messageId, text: editDraft.trim() });
                      }
                    }}
                  >
                    <input
                      autoFocus
                      value={editDraft}
                      onChange={(event) => setEditDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setEditing(null);
                        }
                      }}
                      disabled={busy}
                      aria-label="Edit queued message"
                      className="min-w-0 flex-1 rounded-sm border border-brand-border bg-transparent px-2 py-0.5 text-meta outline-none"
                    />
                    <button
                      type="submit"
                      disabled={busy || !editDraft.trim()}
                      className="rounded-sm bg-brand px-2 py-0.5 text-meta font-medium text-primary-foreground disabled:opacity-40"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                      aria-label="Cancel edit"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate text-foreground">{entry.text}</span>
                    <button
                      type="button"
                      disabled={busy || Boolean(editing)}
                      aria-label="Edit queued message"
                      onClick={() => {
                        setEditing({ id: entry.messageId, revision });
                        setEditDraft(entry.text);
                      }}
                      className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label="Remove queued message"
                      onClick={() => void runAction({ action: 'retract', messageId: entry.messageId })}
                      className="rounded-sm p-1 text-muted-foreground hover:bg-destructive-subtle hover:text-destructive"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
