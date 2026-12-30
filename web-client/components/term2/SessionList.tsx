'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Folder, Monitor, Plus, Search, Server, SquarePen, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { chatActivityAt, compareChats } from '../../lib/term2/chat-order';
import type { SessionListItem, WorkspaceAlias } from '../../lib/term2/types';
import { SavedFolderMenu, type SavedFolderChange } from './SavedFolderMenu';

const COLLAPSED_KEY = 'term2:sidebar:collapsedFolders';
const SEEN_KEY = 'term2:sidebar:seenSequence';
const VIEWS = ['Recent', 'Folders'] as const;
/** Chat rows a list draws at a time: the whole Recent list, and each folder in the Folders view. */
const PAGE = 10;
/** Distance from the list bottom (px) at which scrolling loads more. */
const LOAD_MARGIN_PX = 64;

/**
 * Blue breathing = working, amber = waiting for approval, green = finished since you last looked. Everything else
 * stays quiet. Working is the only moving dot, and it is stepped (see `.t2-breathe`) to keep wakeups low.
 */
function StatusDot({ status, unread }: { status: SessionListItem['status']; unread: boolean }) {
  if (status === 'awaiting_interaction') {
    return <span title="Waiting for approval" className="h-2 w-2 shrink-0 rounded-full bg-warning" />;
  }
  if (status === 'running') {
    return <span title="Running" className="t2-breathe h-2 w-2 shrink-0 rounded-full bg-brand" />;
  }
  if (unread) {
    return <span title="Done, not yet viewed" className="h-2 w-2 shrink-0 rounded-full bg-success" />;
  }
  return null;
}

function shortTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function sessionTitle(session: SessionListItem, firstMessage: string | undefined, folderName: string): string {
  // Both are the shared chat title; the row's CSS truncates it to the sidebar width.
  const best = firstMessage?.trim() || session.title?.trim();
  if (best) return best;
  return folderName ? `${folderName} chat` : 'New chat';
}

function readCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

interface Entry {
  session: SessionListItem;
  title: string;
  folderName: string;
  /** Finished while another chat was open: not viewed since. */
  unread: boolean;
}

function ChatRow({
  entry,
  active,
  meta,
  indent,
  onSelect,
  onDelete,
}: {
  entry: Entry;
  active: boolean;
  /** Shown on the right: the folder in Recent, the time inside a folder. */
  meta: 'folder' | 'time';
  indent?: boolean;
  onSelect: (id: string) => void;
  onDelete: (entry: Entry) => void;
}) {
  const { session, title, folderName } = entry;
  const when = relativeTime(chatActivityAt(session));
  const showFolder = meta === 'folder' && Boolean(folderName);
  return (
    <li className="group/chat relative flex items-center">
      <button
        type="button"
        aria-current={active ? 'page' : undefined}
        aria-label={`${title}, ${folderName ? `${folderName}, ` : ''}${when}`}
        title={`${title} · ${session.status.replace('_', ' ')} · ${when}`}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2 rounded-control py-1.5 pr-2 text-left text-ui transition-colors',
          indent ? 'pl-8' : 'pl-2.5',
          active
            ? 'bg-selected font-medium text-foreground'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        )}
        onClick={() => onSelect(session.id)}
      >
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate', meta === 'folder' && !active && 'text-foreground')}>{title}</span>
          {showFolder && <span className="block truncate text-meta font-normal text-muted-foreground">{folderName}</span>}
        </span>
        <StatusDot status={session.status} unread={entry.unread} />
        {!showFolder && (
          <span className="shrink-0 text-meta font-normal tabular-nums text-muted-foreground">
            {shortTime(chatActivityAt(session))}
          </span>
        )}
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Delete chat: ${title}`}
        title={`Delete chat: ${title}`}
        onClick={() => onDelete(entry)}
        className="shrink-0 text-muted-foreground [@media(hover:hover)]:opacity-0 focus-visible:opacity-100 group-hover/chat:opacity-100"
      >
        <Trash2 aria-hidden />
      </Button>
    </li>
  );
}

/**
 * Sidebar chat navigation: one list at a time, either chats by last human activity or chats grouped by folder.
 * Search matches the same loaded chats across all folders, regardless of the selected view.
 */
export function SessionList({
  sessions,
  selected,
  onSelect,
  onDelete,
  onCreate,
  onAddFolder,
  onSavedFolderChanged,
  allowWrite = false,
  selectedWorkspaceId,
  selectedWorkspaceName = 'this folder',
  startingChat = false,
  workspaces,
  workspaceMetadata,
  firstMessages,
  nextCursor = null,
  onNextPage,
  folderCursors,
  onLoadOlderFolder,
  reveal = null,
}: {
  sessions: SessionListItem[];
  selected: string | null;
  onSelect: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
  /** Starts a chat in the given folder. */
  onCreate: (workspaceId: string) => void;
  onAddFolder?: () => void;
  /** Enables each saved folder's menu (change access, remove). */
  onSavedFolderChanged?: (change: SavedFolderChange) => void;
  /** Whether the server allows read & write; widening is disabled otherwise. */
  allowWrite?: boolean;
  selectedWorkspaceId: string | null;
  selectedWorkspaceName?: string;
  startingChat?: boolean;
  workspaces: WorkspaceAlias[];
  workspaceMetadata?: Record<string, { displayName: string; fullPath?: string }>;
  firstMessages?: Record<string, string>;
  nextCursor?: string | null;
  /** Loads the next server page. Scroll-driven loading awaits it so it does not fetch twice. */
  onNextPage?: () => void | Promise<void>;
  /**
   * Per-folder server cursors for older chats: a missing key means that folder was never asked, `null`
   * means it is fully loaded. Paired with `onLoadOlderFolder`, which loads a folder's next older page.
   */
  folderCursors?: Readonly<Record<string, string | null>>;
  onLoadOlderFolder?: (workspaceId: string) => void | Promise<void>;
  /** A request to show a folder: switch to Folders, expand it and scroll it into view. A new `seq` repeats it. */
  reveal?: { workspaceId: string; seq: number } | null;
}) {
  const listRef = useRef<HTMLElement>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const requestDelete = (entry: Entry) => {
    deleteTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDeleting(entry);
  };
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [view, setView] = useState<(typeof VIEWS)[number]>('Recent');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  useEffect(() => setCollapsed(readCollapsed()), []);

  const saveCollapsed = (next: Set<string>) => {
    try {
      window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      // Collapse state is a convenience; ignore storage failures.
    }
  };
  const toggleFolder = (workspaceId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      saveCollapsed(next);
      return next;
    });
  };

  // Last sequence seen per chat, kept per browser. A chat we first meet while it is busy starts at -1,
  // so finishing counts as unread; one we first meet idle starts fully read.
  const [seen, setSeen] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? '{}');
      setSeen(parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {});
    } catch {
      setSeen({});
    }
  }, []);
  useEffect(() => {
    if (!seen) return;
    const next = { ...seen };
    let changed = false;
    for (const session of sessions) {
      const busy = session.status === 'running' || session.status === 'awaiting_interaction';
      const want =
        session.id === selected ? session.latestSequence : next[session.id] ?? (busy ? -1 : session.latestSequence);
      if (next[session.id] !== want) {
        next[session.id] = want;
        changed = true;
      }
    }
    if (!changed) return;
    setSeen(next);
    try {
      window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
    } catch {
      // Unread dots are a convenience; ignore storage failures.
    }
  }, [sessions, selected, seen]);

  const folderName = (workspaceId: string) => {
    const label = workspaceMetadata?.[workspaceId]?.displayName || workspaces.find((w) => w.workspaceId === workspaceId)?.label || '';
    if (!label || label.startsWith('ws_')) return '';
    return label.includes('/') ? label.split('/').filter(Boolean).pop() ?? label : label;
  };

  const entries: Entry[] = useMemo(
    () =>
      [...sessions]
        .sort(compareChats)
        .map((session) => {
          const name = folderName(session.workspaceId);
          const seenSequence = seen?.[session.id];
          const unread =
            session.status === 'idle' &&
            session.id !== selected &&
            seenSequence !== undefined &&
            session.latestSequence > seenSequence;
          return { session, folderName: name, unread, title: sessionTitle(session, firstMessages?.[session.id], name) };
        }),
    // folderName reads workspaces and workspaceMetadata, which are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, firstMessages, workspaces, workspaceMetadata, seen, selected],
  );

  // Saved folders first (in gateway order), then any folder a listed chat uses that isn't saved.
  const folders = useMemo(() => {
    const ids = workspaces.map((w) => w.workspaceId);
    for (const entry of entries) if (!ids.includes(entry.session.workspaceId)) ids.push(entry.session.workspaceId);
    return ids.map((workspaceId) => ({
      workspaceId,
      name: folderName(workspaceId) || 'Unknown folder',
      fullPath: workspaceMetadata?.[workspaceId]?.fullPath,
      saved: workspaces.find((w) => w.workspaceId === workspaceId),
      access: workspaces.find((w) => w.workspaceId === workspaceId)?.access,
      chats: entries.filter((entry) => entry.session.workspaceId === workspaceId),
    }));
    // folderName reads workspaces and workspaceMetadata, which are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, workspaces, workspaceMetadata]);

  // A host folder with no chats starts collapsed, so "open" means opposite membership in `collapsed` for it.
  const startsCollapsed = (folder: (typeof folders)[number]) =>
    folder.saved?.kind === 'host' && folder.chats.length === 0 && folder.workspaceId !== selectedWorkspaceId;

  const [scrollTo, setScrollTo] = useState<string | null>(null);
  // A request made before this list mounted (it remounts after loading) is not replayed: it is already stale.
  const handledReveal = useRef(reveal?.seq);
  useEffect(() => {
    if (!reveal || reveal.seq === handledReveal.current) return;
    handledReveal.current = reveal.seq;
    setView('Folders');
    setQuery('');
    setSearchOpen(false);
    const folder = folders.find((item) => item.workspaceId === reveal.workspaceId);
    if (folder) {
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (startsCollapsed(folder)) next.add(folder.workspaceId);
        else next.delete(folder.workspaceId);
        saveCollapsed(next);
        return next;
      });
    }
    setScrollTo(reveal.workspaceId);
    // Runs once per request; `seq` is what changes between requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq]);
  useEffect(() => {
    if (!scrollTo || view !== 'Folders') return;
    document
      .querySelector(`[data-folder-id="${CSS.escape(scrollTo)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
    setScrollTo(null);
  }, [scrollTo, view]);

  // Each view windows what is already loaded, then reaches the server its own way:
  // Recent draws one page at a time and scrolling past its loaded chats fetches the next server page;
  // Folders caps each folder at a page and its "Load older chats" button (below that folder) reveals the
  // next loaded batch, or fetches that folder's next server page once the loaded ones run out;
  // search draws everything loaded and scrolling to its bottom fetches the next server page.
  const [visibleCount, setVisibleCount] = useState(PAGE);
  const [folderVisible, setFolderVisible] = useState<Readonly<Record<string, number>>>({});
  const [loadingFolder, setLoadingFolder] = useState<string | null>(null);
  const loadingMoreRef = useRef(false);
  const loadOlder = () => {
    if (!onNextPage || !nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    Promise.resolve(onNextPage())
      .catch(() => undefined)
      .finally(() => {
        loadingMoreRef.current = false;
      });
  };
  const loadOlderInFolder = (workspaceId: string, hasHiddenLoaded: boolean) => {
    const revealNext = () =>
      setFolderVisible((prev) => ({ ...prev, [workspaceId]: (prev[workspaceId] ?? PAGE) + PAGE }));
    if (hasHiddenLoaded) {
      revealNext();
      return;
    }
    if (loadingFolder) return;
    setLoadingFolder(workspaceId);
    Promise.resolve(onLoadOlderFolder ? onLoadOlderFolder(workspaceId) : onNextPage?.())
      .then(revealNext)
      .catch(() => undefined)
      .finally(() => setLoadingFolder(null));
  };
  const handleListScroll = (el: HTMLDivElement) => {
    if (el.scrollTop + el.clientHeight < el.scrollHeight - LOAD_MARGIN_PX) return;
    if (!needle && view === 'Recent' && visibleCount < entries.length) {
      setVisibleCount((count) => Math.min(count + PAGE, entries.length));
    } else if (!needle && view === 'Folders') {
      // The bottom of the Folders list is below every folder, so it loads nothing: each folder's own
      // "Load older chats" button loads that folder's older chats.
      return;
    } else {
      loadOlder();
    }
  };

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? entries.filter(
        (entry) => entry.title.toLowerCase().includes(needle) || entry.folderName.toLowerCase().includes(needle),
      )
    : [];

  return (
    <section ref={listRef} tabIndex={-1} aria-label="Chats and folders" className="flex min-h-0 flex-1 flex-col">
      <div className="mx-1 mb-2 flex h-8 shrink-0 items-center gap-1">
        {sessions.length > 1 && searchOpen ? (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-control bg-muted pl-2.5 pr-1 text-ui transition-colors focus-within:bg-background focus-within:ring-1 focus-within:ring-ring">
            <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="search"
              autoFocus
              aria-label="Search chats"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onBlur={() => {
                if (!query.trim()) setSearchOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setQuery('');
                  setSearchOpen(false);
                }
              }}
              placeholder="Search chats"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Close chat search"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setQuery('');
                setSearchOpen(false);
              }}
              className="shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X strokeWidth={1.75} />
            </Button>
          </div>
        ) : (
          <>
            {selectedWorkspaceId && (
              <Button
                type="button"
                variant="ghost"
                className="flex-1 justify-start hover:bg-accent"
                disabled={startingChat}
                aria-label={`New chat in ${selectedWorkspaceName}`}
                onClick={() => onCreate(selectedWorkspaceId)}
              >
                <SquarePen strokeWidth={1.75} /> New chat
              </Button>
            )}
            {sessions.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Search chats"
                aria-expanded={false}
                onClick={() => setSearchOpen(true)}
                className="ml-auto text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Search strokeWidth={1.75} />
              </Button>
            )}
          </>
        )}
      </div>

      {!needle && (
        <div className="mx-1 mb-2 flex shrink-0 items-center justify-between border-b border-border">
          <div role="group" aria-label="Chat list view" className="flex items-center gap-1">
            {VIEWS.map((mode) => (
              <Button
                key={mode}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={view === mode}
                onClick={() => {
                  setView(mode);
                  setQuery('');
                }}
                className={cn(
                  'relative rounded-b-none text-muted-foreground',
                  view === mode &&
                    'font-semibold text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-current',
                )}
              >
                {mode}
              </Button>
            ))}
          </div>
          {onAddFolder && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Add a folder"
              title="Add a folder"
              onClick={onAddFolder}
              className="text-muted-foreground"
            >
              <Plus />
            </Button>
          )}
        </div>
      )}

      <div
        key={needle ? 'search' : view}
        className="min-h-0 flex-1 overflow-y-auto px-1 scrollbar-thin"
        onScroll={(event) => handleListScroll(event.currentTarget)}
      >
        {needle ? (
          <>
            <h2 className="px-2.5 pb-1 text-meta font-medium text-muted-foreground">Results</h2>
            {matches.length === 0 ? (
              <p className="px-2.5 py-6 text-center text-meta text-muted-foreground">No matching chats.</p>
            ) : (
              <ul className="space-y-px">
                {matches.map((entry) => (
                  <ChatRow
                    key={entry.session.id}
                    entry={entry}
                    active={selected === entry.session.id}
                    meta="folder"
                    onSelect={onSelect}
                    onDelete={requestDelete}
                  />
                ))}
              </ul>
            )}
          </>
        ) : view === 'Recent' ? (
          <>
            {entries.length === 0 ? (
              <p className="px-2.5 py-1 text-ui text-muted-foreground">No chats yet.</p>
            ) : (
              <ul className="space-y-px">
                {entries.slice(0, visibleCount).map((entry) => (
                  <ChatRow
                    key={entry.session.id}
                    entry={entry}
                    active={selected === entry.session.id}
                    meta="folder"
                    onSelect={onSelect}
                    onDelete={requestDelete}
                  />
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            {folders.length === 0 && (
              <p className="px-2.5 py-1 text-ui text-muted-foreground">
                {onAddFolder ? 'Add a folder to start chatting.' : 'No folders yet.'}
              </p>
            )}
            <ul className="space-y-px">
              {folders.map((folder) => {
                const current = folder.workspaceId === selectedWorkspaceId;
                const defaultCollapsed = startsCollapsed(folder);
                const open = defaultCollapsed ? collapsed.has(folder.workspaceId) : !collapsed.has(folder.workspaceId);
                // A folder draws a page of chats at a time. The open chat always stays within the drawn
                // page, even before its button is used. The older-chats button appears below the folder
                // only when it has more than a page: loaded chats still hidden, or more on the server
                // (its cursor is known to continue, or was never asked while the global list continues).
                const selectedIndex = folder.chats.findIndex((entry) => entry.session.id === selected);
                const visible = Math.max(folderVisible[folder.workspaceId] ?? PAGE, selectedIndex + 1);
                const hasHiddenLoaded = folder.chats.length > visible;
                const folderCursor = folderCursors?.[folder.workspaceId];
                const mayHaveServerMore =
                  folderCursor === undefined
                    ? Boolean(onLoadOlderFolder && nextCursor)
                    : folderCursor !== null;
                const showOlder =
                  folder.chats.length > 0 &&
                  (hasHiddenLoaded || (folder.chats.length > PAGE && mayHaveServerMore));
                const WorkspaceIcon =
                  folder.saved?.kind === 'host'
                    ? Monitor
                    : folder.saved?.kind === 'ssh'
                      ? Server
                      : Folder;
                return (
                  <li key={folder.workspaceId} data-folder-id={folder.workspaceId}>
                    <div className="group/folder flex items-center rounded-control hover:bg-accent">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => toggleFolder(folder.workspaceId)}
                        title={
                          folder.saved?.kind === 'host'
                            ? 'Free-roaming: starts in ~ and can reach any folder you approve'
                            : folder.fullPath || folder.name
                        }
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-1.5 text-left text-ui',
                          current ? 'font-medium text-foreground' : 'text-foreground',
                        )}
                      >
                        <ChevronRight
                          aria-hidden
                          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
                        />
                        <WorkspaceIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                        <span className="truncate">{folder.name}</span>
                        {/* Most folders are read and write; only the exception is worth a label. */}
                        {folder.access === 'read' && (
                          <span className="shrink-0 rounded-sm bg-muted px-1 py-px text-meta font-normal text-muted-foreground">
                            Read only
                          </span>
                        )}
                      </button>
                      {folder.access && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`New chat in ${folder.name}`}
                          title={`New chat in ${folder.name}`}
                          onClick={() => onCreate(folder.workspaceId)}
                          className="text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover/folder:opacity-100"
                        >
                          <Plus />
                        </Button>
                      )}
                      {folder.saved && folder.saved.kind !== 'host' && onSavedFolderChanged && (
                        <SavedFolderMenu
                          workspace={folder.saved}
                          displayName={folder.name}
                          allowWrite={allowWrite}
                          onChanged={onSavedFolderChanged}
                          className="mr-1 opacity-0 focus-visible:opacity-100 group-hover/folder:opacity-100 data-[state=open]:opacity-100"
                        />
                      )}
                    </div>
                    {open && (
                      <>
                        <ul className="space-y-px">
                          {folder.chats.length === 0 ? (
                            <li className="py-1 pl-8 text-meta text-muted-foreground">No chats yet</li>
                          ) : (
                            folder.chats.slice(0, visible).map((entry) => (
                              <ChatRow
                                key={entry.session.id}
                                entry={entry}
                                active={selected === entry.session.id}
                                meta="time"
                                indent
                                onSelect={onSelect}
                                onDelete={requestDelete}
                              />
                            ))
                          )}
                        </ul>
                        {showOlder && (
                          <button
                            type="button"
                            aria-label={`Load older chats in ${folder.name}`}
                            disabled={loadingFolder !== null}
                            className="mt-0.5 w-full rounded-control py-1.5 pl-8 pr-2 text-left text-meta text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
                            onClick={() => loadOlderInFolder(folder.workspaceId, hasHiddenLoaded)}
                          >
                            Load older chats
                          </button>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {/* Recent's next server page. Folders loads older chats per folder (above); search loads on scroll. */}
        {!needle && view === 'Recent' && onNextPage && nextCursor && (
          <button
            type="button"
            className="mt-2 w-full rounded-control px-2.5 py-1.5 text-left text-meta text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onNextPage}
          >
            Load older chats
          </button>
        )}
      </div>
      <AlertDialog open={deleting !== null} onOpenChange={(open) => {
        if (!open && !deleteBusy) { setDeleting(null); setDeleteError(null); }
      }}>
        <AlertDialogContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = deleteTriggerRef.current;
          (trigger?.isConnected ? trigger : listRef.current)?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.title}”?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the chat from web history. Its original log remains available in the terminal.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && <p role="alert" className="text-ui text-destructive">{deleteError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={deleteBusy} onClick={(event) => {
              event.preventDefault();
              if (!deleting || deleteBusy) return;
              setDeleteBusy(true);
              setDeleteError(null);
              void onDelete(deleting.session.id).then(() => setDeleting(null)).catch((error: unknown) => {
                setDeleteError(error instanceof Error ? error.message : 'Could not delete this chat. Please try again.');
              }).finally(() => setDeleteBusy(false));
            }}>{deleteBusy ? 'Deleting…' : 'Delete chat'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
