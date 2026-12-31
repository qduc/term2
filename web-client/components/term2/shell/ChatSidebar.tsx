'use client';

import { PanelLeft, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { openSettings } from '../../../lib/term2/navigation';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { shallowEqual } from '../../../lib/term2/store';
import { SessionList } from '../SessionList';
import { useAssistantDesk, useAllowWrite, useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';
import { Wordmark } from './Wordmark';
import { useSidebarResize } from './SidebarResize';

/** The chat history and saved folders. */
export function ChatSidebar({ uiVersion }: { uiVersion?: string }) {
  const shell = useShell();
  const { dispatch, ops } = shell;
  const { settingsOpen, localControlEnabled } = useShellEnv();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  const sessionId = useChatFacts((f) => f.sessionId);
  const selectedWorkspaceId = useChatFacts((f) => f.selectedWorkspaceId);
  const selectedWorkspaceInfo = useChatFacts((f) => f.selectedWorkspaceInfo, shallowEqual);
  const startingChat = useChatFacts((f) => f.startingChat);
  const firstMessages = useChatFacts((f) => f.firstMessages, shallowEqual);
  const chats = useStoreSelector(shell.data.chats, (s) => s.data);
  const folderCursors = useStoreSelector(shell.data.folderCursors, (s) => s);
  const loadingSessions = useStoreSelector(shell.data.chats, (s) => s.loading && !s.loaded);
  const folders = useStoreSelector(shell.data.folders, (s) => s.data);
  const loadingWorkspaces = useStoreSelector(shell.data.folders, (s) => s.loading && !s.loaded);
  const folderDetails = useStoreSelector(shell.data.folderDetails, (s) => s);
  const allowWrite = useAllowWrite();
  const sidebarReveal = useShellState((s) => s.sidebarReveal);
  const resize = useSidebarResize('left', 280);

  if (useAssistantDesk()) return null;
  return (
    <aside
      style={resize.style}
      aria-label="Chat history and folders"
      inert={sidebarOpen !== true ? true : undefined}
      aria-hidden={sidebarOpen !== true ? 'true' : undefined}
      className={`${
        settingsOpen ? 'hidden! ' : ''
      }fixed inset-y-0 left-0 z-[70] flex w-[var(--sidebar-width)] max-w-[85vw] shrink-0 flex-col bg-sidebar shadow-popover transition-[transform,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] lg:relative lg:z-auto lg:shadow-none ${
        sidebarOpen === true
          ? 'translate-x-0'
          : sidebarOpen === false
            ? '-translate-x-full invisible pointer-events-none lg:ml-[calc(-1*var(--sidebar-width))]'
            : // Not measured yet (server render and first paint): open on desktop, closed on small screens.
              '-translate-x-full invisible pointer-events-none lg:pointer-events-auto lg:visible lg:translate-x-0'
      }`}
    >
      {resize.handle}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 pl-4 pr-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <button
            type="button"
            onClick={() => {
              dispatch({ type: 'DRAFT_DISCARDED' });
            }}
            className="shrink-0 text-body hover:opacity-80"
            title="Go to welcome screen"
          >
            <Wordmark />
          </button>
          {uiVersion && (
            <span className="truncate text-meta text-muted-foreground" title={`Web UI version ${uiVersion}`}>
              v{uiVersion}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close chat history"
            onClick={() => dispatch({ type: 'SIDEBAR_SET', open: false })}
            className="text-muted-foreground"
          >
            <PanelLeft strokeWidth={1.75} />
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-2 pb-2 pt-1">
        {/* Chats and folders arrive separately; drawing the list once both are first in keeps Recent from pushing
            Folders down. A later reload keeps the list on screen. */}
        {loadingSessions || loadingWorkspaces ? (
          <p className="mb-2 px-2.5 text-meta text-muted-foreground">Loading chats…</p>
        ) : (
        <SessionList
          sessions={chats.sessions}
          selected={sessionId}
          selectedWorkspaceId={selectedWorkspaceId}
          selectedWorkspaceName={selectedWorkspaceInfo.displayName || 'this folder'}
          startingChat={startingChat}
          workspaces={folders}
          workspaceMetadata={folderDetails}
          firstMessages={firstMessages}
          onSelect={ops.selectChat}
          onDelete={ops.deleteChat}
          onCreate={(workspaceId) => void ops.createNewChat(workspaceId)}
          onAddFolder={localControlEnabled ? () => dispatch({ type: 'DIALOG_OPENED', dialog: 'folder' }) : undefined}
          onSavedFolderChanged={localControlEnabled ? (change) => void ops.savedFolderChanged(change) : undefined}
          allowWrite={allowWrite}
          nextCursor={chats.nextCursor}
          onNextPage={() => shell.data.loadMoreChats()}
          folderCursors={folderCursors}
          onLoadOlderFolder={(workspaceId) => shell.data.loadMoreChatsForWorkspace(workspaceId)}
          reveal={sidebarReveal}
        />
        )}
      </div>
      {localControlEnabled && (
        <div className="shrink-0 border-t border-border px-3 py-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Open settings"
            onClick={() => openSettings()}
            className="w-full justify-start text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Settings aria-hidden strokeWidth={1.75} />
            Settings
          </Button>
        </div>
      )}
    </aside>
  );
}

/** The dimmed backdrop behind the open sidebar on a small screen. */
export function SidebarScrim() {
  const { dispatch } = useShell();
  const { settingsOpen } = useShellEnv();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  if (useAssistantDesk() || !sidebarOpen || settingsOpen) return null;
  return (
    <button
      type="button"
      aria-label="Dismiss chat history"
      className="fixed inset-0 z-[60] bg-overlay lg:hidden"
      onClick={() => dispatch({ type: 'SIDEBAR_SET', open: false })}
    />
  );
}
