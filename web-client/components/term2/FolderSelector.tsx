'use client';

import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderSymlink,
  Home,
  Loader2,
  Pencil,
  Search,
  X,
} from 'lucide-react';
import { term2Client, Term2ApiError } from '../../lib/api/term2';
import { filterNamedEntries } from '../../lib/term2/picker-filters';
import type { BrowseEntry, CandidateValidation, WorkspaceAlias } from '../../lib/term2/types';
import { SavedFolderMenu, type SavedFolderChange } from './SavedFolderMenu';

export interface SelectedTerm2Workspace {
  workspaceId: string;
  displayName: string;
  access: 'read' | 'read_write';
  fullPath?: string;
}

interface BreadcrumbItem {
  label: string;
  folderPath: string;
  childToken?: string;
}

function cleanUserFacingMessage(msg?: string): string {
  if (!msg) return '';
  return msg.replace(/^[a-z0-9_]+:\s*/iu, '').trim();
}

// Preserve the meaning of backslashes in POSIX file names. Only a drive
// prefix makes this a Windows path, regardless of the browser's own platform.
function pickerPath(folderPath: string): string {
  return /^[a-z]:[\\/]/iu.test(folderPath) ? folderPath.replace(/\\/gu, '/') : folderPath;
}

function baseName(folderPath: string): string {
  const cleaned = pickerPath(folderPath).replace(/\/+$/u, '');
  if (!cleaned) return '/';
  const slash = cleaned.lastIndexOf('/');
  return slash >= 0 ? cleaned.slice(slash + 1) || '/' : cleaned;
}

function parentDirectory(folderPath: string): string | null {
  const normalized = pickerPath(folderPath);
  const cleaned = normalized.replace(/\/+$/u, '');
  const drivePath = /^[a-z]:\//iu.test(normalized);
  if (!cleaned || (drivePath && cleaned.length === 2)) return null;
  const slash = cleaned.lastIndexOf('/');
  if (drivePath && slash === 2) return cleaned.slice(0, 3);
  if (slash <= 0) return '/';
  return cleaned.slice(0, slash);
}

function joinPath(base: string, segment: string): string {
  if (base === '/') return `/${segment}`;
  return `${pickerPath(base).replace(/\/+$/u, '')}/${segment}`;
}

function workspaceShortName(label: string): string {
  if (!label) return 'Folder';
  if (pickerPath(label).includes('/')) {
    return baseName(label);
  }
  return label;
}

export function FolderSelector({
  homeFolder,
  allowWrite = false,
  savedWorkspaces = [],
  selectedWorkspaceId = null,
  onSelectExisting,
  onSelected,
  onSavedFolderChanged,
}: {
  homeFolder?: string;
  allowWrite?: boolean;
  savedWorkspaces?: WorkspaceAlias[];
  selectedWorkspaceId?: string | null;
  onSelectExisting?: (workspaceId: string) => void;
  onSelected?: (workspace: SelectedTerm2Workspace) => void;
  /** When set, each saved folder gets a menu to change its access or remove it. */
  onSavedFolderChanged?: (change: SavedFolderChange) => void;
}) {
  const [rootPath, setRootPath] = useState<string>('');
  const [rootCandidateId, setRootCandidateId] = useState<string | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([]);
  const [entries, setEntries] = useState<BrowseEntry[]>([]);
  const [truncated, setTruncated] = useState(false);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState(homeFolder ?? '');
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const [access, setAccess] = useState<'read' | 'read_write'>(allowWrite ? 'read_write' : 'read');
  const [busy, setBusy] = useState(false);
  const [selectingPath, setSelectingPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedValidation, setFailedValidation] = useState<CandidateValidation | null>(null);
  const [lastValidRoot, setLastValidRoot] = useState<string>(homeFolder ?? '');

  const pathInputRef = useRef<HTMLInputElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  const currentPath = breadcrumbs.at(-1)?.folderPath ?? rootPath;
  const currentName = currentPath ? baseName(currentPath) : '';

  useEffect(() => {
    setAccess(allowWrite ? 'read_write' : 'read');
  }, [allowWrite]);

  useEffect(() => {
    if (editingPath) {
      pathInputRef.current?.focus();
      pathInputRef.current?.select();
    }
  }, [editingPath]);

  const showError = useCallback((reason: unknown) => {
    setError(reason instanceof Term2ApiError ? cleanUserFacingMessage(reason.message) : 'Workspace operation failed');
  }, []);

  /** Validate a new root folder and list its contents (consumes 1 candidate slot). */
  const openRoot = useCallback(
    async (folder: string) => {
      const trimmed = folder.trim();
      if (!trimmed) return;
      setBusy(true);
      setError(null);
      setFailedValidation(null);
      setEditingPath(false);
      setFilter('');
      setActiveIndex(0);
      try {
        const result = await term2Client.validateCandidate(trimmed);
        if (!result.valid || !result.selectable || !result.candidateId) {
          setFailedValidation(result);
          setPathDraft(trimmed);
          return;
        }
        const browse = await term2Client.browseCandidate(result.candidateId);
        setRootPath(trimmed);
        setLastValidRoot(trimmed);
        setRootCandidateId(result.candidateId);
        setBreadcrumbs([]);
        setEntries(browse.entries);
        setTruncated(browse.truncated);
        setPathDraft(trimmed);
      } catch (reason) {
        showError(reason);
      } finally {
        setBusy(false);
      }
    },
    [showError],
  );

  useEffect(() => {
    if (homeFolder) {
      void openRoot(homeFolder);
    } else {
      setEditingPath(true);
    }
  }, [homeFolder, openRoot]);

  /** Browse a child or ancestor inside the already-validated root without creating a new candidate. */
  const browseWithinRoot = useCallback(
    async (nextTrail: BreadcrumbItem[], targetPath: string, childToken?: string) => {
      if (!rootCandidateId) {
        await openRoot(targetPath);
        return;
      }
      setBusy(true);
      setError(null);
      setFailedValidation(null);
      setFilter('');
      setActiveIndex(0);
      try {
        const browse = await term2Client.browseCandidate(rootCandidateId, childToken);
        setBreadcrumbs(nextTrail);
        setEntries(browse.entries);
        setTruncated(browse.truncated);
        setPathDraft(targetPath);
      } catch (reason) {
        // Candidate token or root expired after 5 minutes — transparently re-open target as root.
        if (
          reason instanceof Term2ApiError &&
          (reason.code === 'candidate_expired' || reason.code === 'candidate_not_found')
        ) {
          await openRoot(targetPath);
          return;
        }
        showError(reason);
      } finally {
        setBusy(false);
      }
    },
    [openRoot, rootCandidateId, showError],
  );

  const resolveEntryPath = useCallback(
    (entry: BrowseEntry): string => {
      if (entry.type === 'symlink' && entry.targetDisplay) {
        return entry.targetDisplay === '.' ? rootPath : joinPath(rootPath, entry.targetDisplay);
      }
      return joinPath(currentPath, entry.name);
    },
    [currentPath, rootPath],
  );

  const enterDirectory = useCallback(
    (entry: BrowseEntry) => {
      if (busy || !entry.selectable) return;
      const nextPath = resolveEntryPath(entry);
      const nextTrail: BreadcrumbItem[] = [
        ...breadcrumbs,
        { label: entry.name, folderPath: nextPath, childToken: entry.childToken },
      ];
      if (entry.childToken && rootCandidateId) {
        void browseWithinRoot(nextTrail, nextPath, entry.childToken);
      } else {
        void openRoot(nextPath);
      }
    },
    [breadcrumbs, browseWithinRoot, busy, openRoot, resolveEntryPath, rootCandidateId],
  );

  const navigateUp = useCallback(() => {
    if (busy || !currentPath) return;
    if (breadcrumbs.length > 0) {
      const parentTrail = breadcrumbs.slice(0, -1);
      const parentCrumb = parentTrail.at(-1);
      const targetPath = parentCrumb?.folderPath ?? rootPath;
      void browseWithinRoot(parentTrail, targetPath, parentCrumb?.childToken);
      return;
    }
    const parent = parentDirectory(rootPath);
    if (parent && parent !== rootPath) {
      void openRoot(parent);
    }
  }, [breadcrumbs, browseWithinRoot, busy, currentPath, openRoot, rootPath]);

  const selectFolderPath = useCallback(
    async (targetPath: string) => {
      if (!targetPath || busy || selectingPath) return;
      setSelectingPath(targetPath);
      setError(null);
      setFailedValidation(null);
      try {
        const effectiveAccess = allowWrite ? access : 'read';
        let chosenCandidateId: string | undefined;

        if (targetPath === rootPath && rootCandidateId) {
          chosenCandidateId = rootCandidateId;
        } else {
          const validated = await term2Client.validateCandidate(targetPath);
          if (!validated.valid || !validated.selectable || !validated.candidateId) {
            setFailedValidation(validated);
            return;
          }
          chosenCandidateId = validated.candidateId;
        }

        const commitSelection = async (candidate: string) => {
          const result = await term2Client.selectCandidate(candidate, effectiveAccess);
          onSelected?.({
            workspaceId: result.workspaceId,
            displayName: result.displayName,
            access: result.access,
            fullPath: targetPath,
          });
        };

        try {
          await commitSelection(chosenCandidateId);
        } catch (reason) {
          if (
            reason instanceof Term2ApiError &&
            (reason.code === 'candidate_expired' || reason.code === 'candidate_not_found')
          ) {
            const revalidated = await term2Client.validateCandidate(targetPath);
            if (!revalidated.valid || !revalidated.selectable || !revalidated.candidateId) {
              setFailedValidation(revalidated);
              return;
            }
            await commitSelection(revalidated.candidateId);
          } else {
            throw reason;
          }
        }
      } catch (reason) {
        showError(reason);
      } finally {
        setSelectingPath(null);
      }
    },
    [access, allowWrite, busy, onSelected, rootCandidateId, rootPath, selectingPath, showError],
  );

  const directoryEntries = useMemo(() => {
    const dirs = entries.filter((entry) => entry.type !== 'file');
    const visible = showHidden ? dirs : dirs.filter((entry) => !entry.name.startsWith('.'));
    const matched = filterNamedEntries(visible, currentPath, filter);
    return {
      totalVisible: visible.length,
      hiddenCount: dirs.filter((entry) => entry.name.startsWith('.')).length,
      selectable: matched.filter((entry) => entry.selectable),
      unavailable: matched.filter((entry) => !entry.selectable),
    };
  }, [entries, filter, showHidden, currentPath]);

  const clampedActiveIndex =
    directoryEntries.selectable.length > 0 ? Math.min(activeIndex, directoryEntries.selectable.length - 1) : 0;

  const handleFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && directoryEntries.selectable.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % directoryEntries.selectable.length);
      return;
    }
    if (event.key === 'ArrowUp' && directoryEntries.selectable.length > 0) {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + directoryEntries.selectable.length) % directoryEntries.selectable.length);
      return;
    }
    if (event.key === 'Enter' && directoryEntries.selectable.length > 0) {
      event.preventDefault();
      const entry = directoryEntries.selectable[clampedActiveIndex];
      if (entry) enterDirectory(entry);
      return;
    }
    if (event.key === 'Backspace' && filter === '' && (breadcrumbs.length > 0 || parentDirectory(rootPath))) {
      event.preventDefault();
      navigateUp();
    }
  };

  const canGoUp = Boolean(currentPath && (breadcrumbs.length > 0 || parentDirectory(rootPath)));
  const isAtHome = Boolean(homeFolder && currentPath === homeFolder);
  const rootLabel = homeFolder && rootPath === homeFolder ? '~' : rootPath ? baseName(rootPath) : '';

  return (
    <section aria-labelledby="term2-folder-heading" className="space-y-3.5">
      <p id="term2-folder-heading" className="text-meta text-muted-foreground">
        Pick a folder for Term2 to work in. Click a folder to open it, or click <strong className="font-medium text-foreground">Select</strong> on any subfolder.
      </p>

      {savedWorkspaces.length > 0 && onSelectExisting && (
        <div className="space-y-1.5">
          <div className="text-meta font-medium uppercase tracking-wide text-muted-foreground">
            Saved folders
          </div>
          <div className="flex flex-wrap gap-1.5">
            {savedWorkspaces.map((workspace) => {
              const active = workspace.workspaceId === selectedWorkspaceId;
              const shortName = workspaceShortName(workspace.label);
              return (
                <span key={workspace.workspaceId} className="inline-flex max-w-full items-center">
                <button
                  type="button"
                  title={workspace.label}
                  onClick={() => onSelectExisting(workspace.workspaceId)}
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-control border px-2.5 py-1.5 text-meta transition-colors ${
                    active
                      ? 'border-brand-border bg-brand-subtle font-medium text-brand-text'
                      : 'border-border bg-muted text-foreground hover:border-input hover:bg-accent'
                  }`}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 text-brand-text" />
                  <span className="max-w-[12rem] truncate">{shortName}</span>
                  <span className="rounded-sm bg-muted px-1 py-0.5 text-meta font-normal text-muted-foreground">
                    {workspace.access === 'read_write' ? 'R/W' : 'Read'}
                  </span>
                  {active && <Check className="h-3 w-3 shrink-0 text-brand-text" />}
                </button>
                {onSavedFolderChanged && (
                  <SavedFolderMenu
                    workspace={workspace}
                    displayName={shortName}
                    allowWrite={allowWrite}
                    onChanged={onSavedFolderChanged}
                  />
                )}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Main file browser surface */}
      <div className="overflow-hidden rounded-card border border-border bg-card">
        {/* Path / breadcrumb navigation header */}
        <div className="flex items-center gap-1 border-b border-border bg-muted px-2 py-1.5">
          {homeFolder && (
            <Button
              type="button"
              disabled={busy || isAtHome}
              title={`Home folder (${homeFolder})`}
              aria-label="Go to home folder"
              onClick={() => {
                if (rootPath === homeFolder && rootCandidateId) {
                  void browseWithinRoot([], homeFolder, undefined);
                } else {
                  void openRoot(homeFolder);
                }
              }}
              variant="ghost" size="icon-sm"
            >
              <Home className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            type="button"
            disabled={busy || !canGoUp}
            title="Go to parent folder (Backspace)"
            aria-label="Go to parent folder"
            onClick={navigateUp}
            variant="ghost" size="icon-sm"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </Button>

          {editingPath ? (
            <form
              className="flex min-w-0 flex-1 items-center gap-1.5 pl-1"
              onSubmit={(event) => {
                event.preventDefault();
                void openRoot(pathDraft);
              }}
            >
              <label className="sr-only" htmlFor="term2-folder-path">
                Folder path
              </label>
              <input
                ref={pathInputRef}
                id="term2-folder-path"
                data-escape-cancels-edit
                value={pathDraft}
                disabled={busy}
                onChange={(event) => setPathDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    setPathDraft(currentPath);
                    setEditingPath(false);
                  }
                }}
                placeholder="/absolute/path/to/folder"
                className="min-w-0 flex-1 rounded-control border border-brand-border bg-card px-2 py-1 font-mono text-meta text-foreground outline-none ring-2 ring-ring"
              />
              <Button
                type="submit"
                disabled={busy || !pathDraft.trim()}
                size="sm"
              >
                Go
              </Button>
              {currentPath && (
                <Button
                  type="button"
                  aria-label="Cancel path edit"
                  onClick={() => {
                    setPathDraft(currentPath);
                    setEditingPath(false);
                  }}
                  variant="ghost" size="icon-sm"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </form>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <nav
                aria-label="Folder breadcrumbs"
                className="flex min-h-6 min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1 py-0.5 text-meta scrollbar-thin"
              >
                {rootPath && (
                  <button
                    type="button"
                    disabled={busy || breadcrumbs.length === 0}
                    title={rootPath}
                    onClick={() => void browseWithinRoot([], rootPath, undefined)}
                    className={`shrink-0 rounded-sm px-1.5 py-0.5 transition-colors ${
                      breadcrumbs.length === 0
                        ? 'font-semibold text-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    {rootLabel}
                  </button>
                )}
                {breadcrumbs.map((crumb, index) => {
                  const isLast = index === breadcrumbs.length - 1;
                  return (
                    <span key={`${crumb.folderPath}-${index}`} className="flex shrink-0 items-center gap-0.5">
                      <ChevronRight aria-hidden className="h-3 w-3 text-muted-foreground" />
                      <button
                        type="button"
                        disabled={busy || isLast}
                        title={crumb.folderPath}
                        onClick={() =>
                          void browseWithinRoot(breadcrumbs.slice(0, index + 1), crumb.folderPath, crumb.childToken)
                        }
                        className={`max-w-[10rem] truncate rounded-sm px-1.5 py-0.5 transition-colors ${
                          isLast
                            ? 'font-semibold text-foreground'
                            : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                        }`}
                      >
                        {crumb.label}
                      </button>
                    </span>
                  );
                })}
              </nav>
              <Button
                type="button"
                title="Type a folder path directly"
                aria-label="Edit folder path"
                onClick={() => {
                  setPathDraft(currentPath);
                  setEditingPath(true);
                }}
                variant="ghost" size="icon-sm"
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>

        {/* Filter & view options bar */}
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5 text-meta">
          <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={filterInputRef}
            type="text"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleFilterKeyDown}
            placeholder="Filter folders… (↑↓ Enter to open)"
            aria-label="Filter folders"
            className="min-w-0 flex-1 bg-transparent text-meta text-foreground outline-none placeholder:text-muted-foreground"
          />
          {filter && (
            <button
              type="button"
              aria-label="Clear folder filter"
              onClick={() => {
                setFilter('');
                filterInputRef.current?.focus();
              }}
              className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowHidden((v) => !v)}
            aria-pressed={showHidden}
            title={showHidden ? 'Hide dot-folders' : 'Show hidden dot-folders'}
            className={`inline-flex shrink-0 items-center gap-1 rounded-control px-2 py-0.5 text-meta transition-colors ${
              showHidden
                ? 'bg-brand-subtle font-medium text-brand-text'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            }`}
          >
            {showHidden ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            Hidden{directoryEntries.hiddenCount > 0 ? ` (${directoryEntries.hiddenCount})` : ''}
          </button>
        </div>

        {/* Error / validation banner */}
        {(error || (failedValidation && !failedValidation.valid)) && (
          <div
            role="alert"
            className="border-b border-destructive-border bg-destructive-subtle px-3 py-2.5 text-meta text-destructive"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <p className="font-medium">
                  {error ?? cleanUserFacingMessage(failedValidation?.reason ?? 'This folder cannot be opened.')}
                </p>
              </div>
              {(lastValidRoot || homeFolder) && (
                <Button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setFailedValidation(null);
                    const target = lastValidRoot || homeFolder;
                    if (target && target !== currentPath) {
                      void openRoot(target);
                    }
                  }}
                  variant="outline" size="xs" className="shrink-0 text-destructive"
                >
                  Back to {baseName(lastValidRoot || homeFolder || '')}
                </Button>
              )}
            </div>
            {failedValidation && !failedValidation.valid && failedValidation.checks.length > 0 && (
              <details className="mt-1.5 text-meta">
                <summary className="cursor-pointer opacity-80 hover:opacity-100">Folder checks</summary>
                <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                  {failedValidation.checks.map((check) => (
                    <li key={check.name}>
                      {check.status === 'ok' ? '✓' : '✕'} {check.name}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}

        {/* Directory list, at a fixed height: showing hidden folders or a fuller folder never resizes the dialog. */}
        <div className="relative h-64 overflow-y-auto scrollbar-thin">
          {busy ? (
            <div className="flex h-full items-center justify-center gap-2 text-meta text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin text-brand-text" />
              Loading folders…
            </div>
          ) : directoryEntries.selectable.length === 0 && directoryEntries.unavailable.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
              <FolderOpen className="h-7 w-7 text-muted-foreground" strokeWidth={1.5} />
              {filter ? (
                <>
                  <p className="text-meta font-medium text-muted-foreground">
                    No folders match “{filter}”
                  </p>
                  <Button
                    type="button"
                    onClick={() => setFilter('')}
                    variant="link" size="xs"
                  >
                    Clear filter
                  </Button>
                </>
              ) : (
                <>
                  <p className="text-meta font-medium text-muted-foreground">No subfolders here</p>
                  <p className="text-meta text-muted-foreground">
                    {directoryEntries.hiddenCount > 0 && !showHidden
                      ? `${directoryEntries.hiddenCount} hidden folder${directoryEntries.hiddenCount === 1 ? '' : 's'} · click “Use ${currentName || 'this folder'}” below to select it.`
                      : `Click “Use ${currentName || 'this folder'}” below to work in this folder.`}
                  </p>
                </>
              )}
            </div>
          ) : (
            <ul role="listbox" aria-label="Subfolders" className="divide-y divide-border p-1">
              {directoryEntries.selectable.map((entry, idx) => {
                const entryPath = resolveEntryPath(entry);
                const isHighlighted = idx === clampedActiveIndex && Boolean(filter);
                const isSelectingThis = selectingPath === entryPath;
                return (
                  <li
                    key={`${entry.name}-${entry.type}`}
                    role="option"
                    aria-selected={isHighlighted}
                    className={`group flex items-center gap-1 rounded-control transition-colors ${
                      isHighlighted
                        ? 'bg-brand-subtle'
                        : 'hover:bg-accent'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={busy || Boolean(selectingPath)}
                      aria-label={`Open ${entry.name}`}
                      onClick={() => enterDirectory(entry)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-ui text-foreground"
                    >
                      {entry.type === 'symlink' ? (
                        <FolderSymlink className="h-4 w-4 shrink-0 text-brand-text" />
                      ) : (
                        <Folder className="h-4 w-4 shrink-0 text-warning" />
                      )}
                      <span className="min-w-0 truncate font-medium">{entry.name}</span>
                      {entry.targetDisplay && (
                        <span className="truncate font-mono text-meta text-muted-foreground">→ {entry.targetDisplay}</span>
                      )}
                    </button>
                    <Button
                      type="button"
                      disabled={busy || Boolean(selectingPath)}
                      aria-label={`Select ${entry.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        void selectFolderPath(entryPath);
                      }}
                      variant="outline" size="xs" className="shrink-0"
                    >
                      {isSelectingThis ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Select'}
                    </Button>
                    <ChevronRight
                      aria-hidden
                      className="mr-1.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-muted-foreground"
                    />
                  </li>
                );
              })}

              {directoryEntries.unavailable.map((entry) => {
                const cleanReason =
                  entry.rejectionReason && entry.rejectionReason !== 'workspace_not_directory'
                    ? cleanUserFacingMessage(entry.rejectionReason)
                    : 'Unavailable';
                return (
                  <li
                    key={`unavail-${entry.name}-${entry.type}`}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 text-meta text-muted-foreground"
                  >
                    <span className="flex min-w-0 items-center gap-2.5 truncate">
                      <Folder className="h-4 w-4 shrink-0 opacity-50" />
                      <span className="truncate">{entry.name}</span>
                    </span>
                    <span className="shrink-0 text-meta">{cleanReason}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Subtle status strip */}
        {currentPath && !busy && (
          <div className="flex items-center justify-between border-t border-border bg-muted px-3 py-1 text-meta text-muted-foreground">
            <span className="truncate font-mono" title={currentPath}>
              {currentPath}
            </span>
            <span className="ml-2 shrink-0 tabular-nums">
              {directoryEntries.selectable.length} folder{directoryEntries.selectable.length === 1 ? '' : 's'}
              {truncated ? '+' : ''}
            </span>
          </div>
        )}
      </div>

      {/* Action footer */}
      {currentPath && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-muted px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            {allowWrite ? (
              <div
                role="radiogroup"
                aria-label="Folder permissions"
                className="inline-flex rounded-control border border-border bg-card p-0.5 text-meta"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={access === 'read_write'}
                  onClick={() => setAccess('read_write')}
                  className={`rounded-control px-2.5 py-1 text-meta font-medium transition-colors ${
                    access === 'read_write'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Read &amp; write
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={access === 'read'}
                  onClick={() => setAccess('read')}
                  className={`rounded-control px-2.5 py-1 text-meta font-medium transition-colors ${
                    access === 'read'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Read only
                </button>
              </div>
            ) : (
              <span
                title="term2-web was started with --read-only. Restart it without that flag to allow editing files."
                className="rounded-control bg-muted px-2 py-1 text-meta font-medium text-muted-foreground"
              >
                Read only
              </span>
            )}
          </div>

          <Button
            type="button"
            disabled={busy || Boolean(selectingPath) || !currentPath}
            onClick={() => void selectFolderPath(currentPath)}
          >
            {selectingPath === currentPath ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            Use {currentName || 'this folder'}
          </Button>
        </div>
      )}
    </section>
  );
}
