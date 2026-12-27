'use client';

import { GitFork, Redo2, Trash2, TriangleAlert, Undo2 } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { DialogTitle } from '@/components/ui/dialog';
import { useStoreSelector } from '@/hooks/useStoreSelector';
import {
  changeDraft,
  count,
  initialHistory,
  projectDraft,
  removalScope,
  type Change,
  type EditorSnapshot,
  type Scope,
} from '@/lib/term2/conversation-editor/draft';
import type { EditorSession } from '@/lib/term2/conversation-editor/session';
import { EditorProvider, Remove } from './EditorActions';
import { Turn } from './Turn';

const presets = ['Outline', 'Conversation', 'Full'] as const;
type Preset = (typeof presets)[number];

export function EditorWorkspace({
  editor,
  snapshot,
  cancel,
  dirty,
}: {
  editor: EditorSession;
  snapshot: EditorSnapshot;
  cancel(): void;
  dirty: RefObject<boolean>;
}) {
  const state = useStoreSelector(editor.state, (s) => s);
  const [history, setHistory] = useState(initialHistory);
  const draft = history.present;
  const projection = useMemo(() => projectDraft(snapshot, draft), [snapshot, draft]);
  const { changes, invalid, summary, cache } = projection;
  const [editing, setEditing] = useState<string | null>(null);
  const [preview, setPreview] = useState<Scope | null>(null);
  const [preset, setPreset] = useState<Preset | null>('Outline');
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selected, setSelected] = useState(new Set<string>());
  const anchor = useRef<number | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef<{ element: HTMLElement; offset: number } | null>(null);
  const focus = useRef<string | null>(null);
  const { turns } = snapshot;
  const selection = turns.filter((turn) => selected.has(turn.id) && !draft.removed.has(turn.id));
  const locked = Boolean(state.busy || state.unresolved);
  const stale = state.problem?.code === 'stale';
  const disabled = locked || Boolean(editing);
  const canCommit = !disabled && !stale && changes.length > 0 && !invalid.size && state.problem?.code !== 'invalid';
  useLayoutEffect(() => {
    dirty.current = Boolean(changes.length || editing);
    if (position.current && scroll.current) {
      const { element, offset } = position.current;
      scroll.current.scrollTop += element.getBoundingClientRect().top - offset;
      position.current = null;
    }
    if (focus.current) {
      scroll.current?.querySelector<HTMLElement>(`[data-editor-focus="${CSS.escape(focus.current)}"]`)?.focus();
      focus.current = null;
    }
  });

  // Some keyboards resize the page, others only the visual viewport. Keep the editor
  // in the visible area while editing, without interfering with pinch zoom.
  useLayoutEffect(() => {
    const container = frame.current;
    const area = scroll.current;
    if (!editing || !container || !area) return;
    const form = area.querySelector<HTMLElement>('[data-editor-input]');
    const viewport = window.visualViewport;
    const fit = () => {
      const clipped = viewport && viewport.scale === 1 && viewport.height < window.innerHeight;
      container.style.maxHeight = clipped ? `${viewport.height}px` : '';
      container.style.marginTop = clipped ? `${viewport.offsetTop}px` : '';
    };
    const observer = new ResizeObserver(() => {
      if (form?.contains(document.activeElement)) form.scrollIntoView({ block: 'nearest' });
    });
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    observer.observe(area);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      container.style.maxHeight = '';
      container.style.marginTop = '';
    };
  }, [editing]);

  function expand(view: Preset) {
    const area = scroll.current!;
    const top = area.getBoundingClientRect().top;
    const first = Array.from(area.querySelectorAll<HTMLElement>('[data-editor-turn]')).find(
      (row) => row.getBoundingClientRect().bottom > top,
    );
    if (first) position.current = { element: first, offset: Math.max(top, first.getBoundingClientRect().top) };
    const ids = new Set<string>();
    if (view !== 'Outline')
      for (const turn of turns) {
        ids.add(turn.id);
        if (view === 'Full') for (const block of turn.blocks) if (block.type === 'tool') ids.add(block.id);
      }
    setPreset(view);
    setExpanded(ids);
  }

  function toggle(id: string) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpanded(next);
    setPreset(null);
  }

  function select(index: number, range: boolean) {
    const next = new Set(selected);
    if (range && anchor.current !== null) {
      for (let i = Math.min(anchor.current, index); i <= Math.max(anchor.current, index); i++) {
        const turn = turns[i]!;
        if (!turn.readOnly && !draft.removed.has(turn.id)) next.add(turn.id);
      }
    } else {
      const id = turns[index]!.id;
      if (next.has(id)) {
        next.delete(id);
        if (index === anchor.current) anchor.current = null;
      } else {
        next.add(id);
        anchor.current = index;
      }
    }
    setSelected(next);
    setPreview(null);
  }

  function clearSelection() {
    anchor.current = null;
    setSelected(new Set());
    setPreview(null);
  }

  function change(action: Change | 'undo' | 'redo', target?: string) {
    if (locked) return;
    if (state.problem && !stale) editor.state.set({ snapshot });
    const next = changeDraft(history, action);
    // Undo and redo may hide a selected row too. Selection is never restored with content.
    const remaining = new Set([...selected].filter((id) => !next.present.removed.has(id)));
    if (anchor.current !== null && !remaining.has(turns[anchor.current]!.id)) anchor.current = null;
    setSelected(remaining);
    focus.current = target ?? null;
    setPreview(null);
    setEditing(null);
    setHistory(next);
  }

  function edit(id: string | null) {
    if (id && !expanded.has(id)) toggle(id);
    if (!id) focus.current = editing;
    setEditing(id);
  }

  return (
    <EditorProvider
      value={{
        source: editor.source,
        revision: snapshot.revision,
        draft,
        projection,
        error: state.problem,
        preview,
        setPreview,
        expanded,
        toggle,
        selected,
        select,
        change,
        editing,
        edit,
      }}
    >
      <div ref={frame} className="flex min-h-0 flex-1 flex-col [container-type:size]">
        <header className="shrink-0 border-b border-border">
          <div className="mx-auto max-w-[51rem] space-y-2 px-3 py-2 sm:space-y-3 sm:px-4 sm:pt-4 sm:pb-3">
            <div className="flex items-center gap-1 sm:gap-3">
              <DialogTitle className="sm:text-title">Edit conversation</DialogTitle>
              <span className="hidden text-ui text-muted-foreground sm:inline">{count(turns.length, 'turn')}</span>
              <Button
                variant="ghost"
                className="ml-auto px-2 pointer-coarse:h-9"
                onClick={cancel}
                disabled={state.busy}
              >
                Cancel
              </Button>
              <Button
                className="px-2 sm:px-3 pointer-coarse:h-9"
                disabled={!canCommit}
                onClick={() => editor.commit(changes)}
              >
                <GitFork className="hidden sm:block" />
                {state.busy ? 'Saving…' : 'Commit & fork'}
              </Button>
            </div>
            <div
              className={`flex flex-wrap items-center gap-1 ${editing ? '[@container(max-height:28rem)]:hidden' : ''}`}
            >
              <div
                role="group"
                aria-label="Expand conversation"
                className="mr-auto flex items-center gap-0.5 rounded-control bg-muted p-0.5"
              >
                {presets.map((view) => (
                  <Button
                    key={view}
                    variant="ghost"
                    aria-pressed={view === preset}
                    disabled={disabled}
                    className="rounded-sm px-1.5 text-muted-foreground hover:text-foreground aria-pressed:border-input aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-card sm:px-3 pointer-coarse:h-8"
                    onClick={() => expand(view)}
                  >
                    {view}
                  </Button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <Button
                  size="icon"
                  variant="ghost"
                  className="pointer-coarse:size-9"
                  aria-label="Undo"
                  title="Undo"
                  disabled={disabled || !history.past.length}
                  onClick={() => change('undo')}
                >
                  <Undo2 />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="pointer-coarse:size-9"
                  aria-label="Redo"
                  title="Redo"
                  disabled={disabled || !history.future.length}
                  onClick={() => change('redo')}
                >
                  <Redo2 />
                </Button>
              </div>
            </div>
          </div>
        </header>
        <div
          ref={scroll}
          className="min-h-0 flex-1 overflow-y-auto px-2 scrollbar-thin [scrollbar-gutter:stable_both-edges] sm:px-4"
        >
          <fieldset disabled={locked} className="mx-auto min-w-0 max-w-[49rem] pt-2 pb-6">
            {snapshot.notice && <p className="mb-3 px-2 text-ui text-muted-foreground">{snapshot.notice}</p>}
            {!turns.length && <p className="py-6 text-center text-muted-foreground">There are no turns to edit.</p>}
            {turns.map((turn, index) => (
              <Turn key={turn.id} turn={turn} index={index} />
            ))}
          </fieldset>
        </div>
        <footer className="max-h-[45dvh] shrink-0 overflow-y-auto border-t border-border bg-sidebar">
          <div className="mx-auto max-w-[51rem] space-y-1 px-3 py-3 sm:px-4">
            {state.problem && (
              <div role="alert" className="mb-2 flex flex-wrap items-center justify-between gap-2 text-destructive">
                {state.problem.message}
                {stale && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      if (window.confirm('Discard the edits and reload the latest conversation?')) void editor.load();
                    }}
                  >
                    Reload conversation
                  </Button>
                )}
                {state.unresolved && (
                  <Button variant="outline" onClick={() => editor.retry()}>
                    Retry
                  </Button>
                )}
              </div>
            )}
            <div className="grid items-center gap-y-1 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div role="status" aria-atomic className="space-y-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-semibold">{summary || (preview ? 'Removal preview' : 'No changes')}</span>
                  {summary && <span className="text-meta text-muted-foreground">Token impact unavailable</span>}
                </div>
                {cache && (
                  <p className="flex items-start gap-1.5 text-meta text-warning">
                    <TriangleAlert className="size-4 shrink-0" />
                    <span>
                      Prompt cache may need rebuilding from turn {cache.firstIndex + 1}{' '}
                      <span className="inline-block">
                        ({count(cache.lastIndex - cache.firstIndex + 1, 'turn')} affected)
                      </span>
                    </span>
                  </p>
                )}
              </div>
              <p
                role="status"
                className={`min-h-4 text-meta sm:col-start-1 ${
                  preview || invalid.size ? 'text-destructive' : 'text-muted-foreground'
                }`}
              >
                {preview ? (
                  <span className="flex items-start gap-1.5">
                    <Trash2 className="size-4 shrink-0" />
                    <span className="flex flex-wrap gap-x-3">
                      <span className="sr-only">Removal scope. </span>
                      {preview.description}
                      <span className="font-semibold pointer-fine:hidden">Tap again to remove</span>
                    </span>
                  </span>
                ) : invalid.size ? (
                  'Fix the empty messages before committing.'
                ) : (
                  'The original stays intact. No message is sent.'
                )}
              </p>
              {selection.length > 0 && (
                <div className="sticky bottom-0 flex items-center justify-end gap-2 self-end bg-sidebar sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:pl-4">
                  <Button variant="ghost" className="pointer-coarse:h-9" onClick={clearSelection}>
                    Clear
                  </Button>
                  <Remove label={`Remove ${count(selection.length, 'turn')}`} scope={removalScope(selection, draft)} />
                </div>
              )}
            </div>
          </div>
        </footer>
      </div>
    </EditorProvider>
  );
}
