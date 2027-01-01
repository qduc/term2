'use client';

import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import { Check, ChevronDown, ListChecks, Orbit, Settings, SquarePen } from 'lucide-react';
import { useState } from 'react';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useRunningTaskCounts } from './RunningTasksContext';
import { ChatHeader } from '../../ChatHeader';
import { ConversationMenu } from '../editor/ConversationMenu';
import { useAssistantDesk, useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';

/** Keep prior desk conversations reachable even after the browser has closed. */
function AssistantChats({ sessionId }: { sessionId: string | null }) {
  const { data, ops, dispatch } = useShell();
  const { sessions, nextCursor } = useStoreSelector(data.chats, (s) => s.data);
  const starting = useChatFacts((f) => f.startingChat);
  const failedOpen = useShellState((s) => !!s.pageError && !s.draft?.freshDesk && !s.draft?.createdSessionId);
  const [loading, setLoading] = useState(false);
  const title = <><span className="hidden sm:inline">Term2 </span>Assistant</>;
  const loadOlder = async () => {
    setLoading(true);
    try {
      await data.loadMoreChats();
    } catch {
      dispatch({ type: 'PAGE_ERROR', message: 'Could not load older chats. Try again.' });
    } finally {
      setLoading(false);
    }
  };
  return (
    <>
      <h1 className="min-w-0 flex-1 text-ui font-semibold">
        {sessions.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Chat history" disabled={starting}
                className="inline-flex max-w-full items-center gap-1 rounded-control py-2 hover:bg-muted">
                <span className="truncate">{title}</span><ChevronDown aria-hidden className="size-4 shrink-0" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72" collisionPadding={12}>
              <DropdownMenuLabel>Chat history</DropdownMenuLabel>
              {sessions.map(chat => (
                <DropdownMenuItem key={chat.id} onSelect={() => ops.selectChat(chat.id)}
                  aria-current={chat.id === sessionId ? 'page' : undefined} className="py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{chat.title?.trim() || 'New chat'}</span>
                    <span className="block text-meta text-muted-foreground">{new Date(chat.lastUserMessageAt ?? chat.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                  </span>
                  {chat.id === sessionId && <Check aria-hidden />}
                </DropdownMenuItem>
              ))}
              {nextCursor && <DropdownMenuItem disabled={loading} onSelect={event => {
                event.preventDefault();
                void loadOlder();
              }}>{loading ? 'Loading…' : 'Load older chats'}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : title}
      </h1>
      {(sessionId || failedOpen) && <button type="button" disabled={starting} onClick={() => ops.createNewChat('desk')}
        className="flex shrink-0 items-center gap-1.5 rounded-control px-2 py-2 text-ui hover:bg-muted">
        <SquarePen aria-hidden className="size-4" />New chat
      </button>}
    </>
  );
}

export function ChatHeaderRegion() {
  const shell = useShell();
  const { dispatch, ops } = shell;
  const { localControlEnabled } = useShellEnv();
  const assistant = useAssistantDesk();
  const { runningCount, needsYouCount } = useRunningTaskCounts();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  const sessionId = useChatFacts((f) => f.sessionId);

  const streaming = useChatFacts((f) => f.canAbort && f.hasStreamingTurn);
  const sessionTitle = useChatFacts((f) => f.sessionTitle);
  const selectedWorkspaceId = useChatFacts((f) => f.selectedWorkspaceId);
  const selectedWorkspaceInfo = useChatFacts((f) => f.selectedWorkspaceInfo, shallowEqual);
  const tasksPanelVisible = useChatFacts((f) => f.tasksPanelVisible);

  if (assistant) return (
    <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-3 sm:gap-2 sm:px-6">
      <Orbit aria-hidden className="size-5 text-brand-text" />
      <AssistantChats sessionId={sessionId} />
      {sessionId && <button type="button" aria-label={tasksPanelVisible ? 'Hide work activity' : 'Open work activity'}
        aria-describedby={runningCount ? 'assistant-task-status' : undefined}
        aria-expanded={tasksPanelVisible} onClick={() => dispatch({ type: 'TASKS_PANEL_TOGGLED' })}
        className="flex items-center gap-1.5 rounded-control px-2 py-2 text-ui hover:bg-muted aria-expanded:bg-muted">
        <ListChecks aria-hidden className="size-4" />Work
        {!!runningCount && <span id="assistant-task-status" className={needsYouCount ? 'text-warning' : 'text-brand-text'}>
          {needsYouCount ? `${needsYouCount} ${needsYouCount === 1 ? 'needs' : 'need'} you` : <>{runningCount}<span className="sr-only"> running</span></>}
        </span>}
      </button>}
      {localControlEnabled && <button type="button" aria-label="Settings" className="rounded-control p-2 hover:bg-muted" onClick={() => openSettings()}>
        <Settings aria-hidden className="size-4" />
      </button>}
    </header>
  );

  return (
    <ChatHeader
      conversationMenu={sessionId && <ConversationMenu sessionId={sessionId} />}
      isStreaming={streaming}
      model=""
      onModelChange={() => {}}
      showModelSelector={false}
      title={sessionTitle}
      subtitle={selectedWorkspaceInfo.displayName || undefined}
      subtitleTooltip={selectedWorkspaceInfo.fullPath || undefined}
      // The breadcrumb's folder segment goes to that folder, like any breadcrumb: its chats in the sidebar.
      onOpenFolder={
        selectedWorkspaceId ? () => dispatch({ type: 'FOLDER_REVEALED', workspaceId: selectedWorkspaceId }) : undefined
      }
      onNewChat={sidebarOpen === false && selectedWorkspaceId ? () => void ops.createNewChat() : undefined}
      newChatLabel="New chat"
      onOpenHelp={() => dispatch({ type: 'DIALOG_OPENED', dialog: 'help' })}
      onOpenSettings={() => openSettings()}
      showSettingsButton={localControlEnabled && sidebarOpen === false}
      onToggleLeftSidebar={() => dispatch({ type: 'SIDEBAR_SET', open: !shell.store.get().panels.sidebar })}
      showLeftSidebarButton={sidebarOpen !== true}
      // Before the page measures the screen the sidebar shows on desktop only, so its button does too.
      alwaysShowLeftSidebarButton={sidebarOpen === false}
      leftSidebarToggleLabel="Open chat history"
      showRightSidebarButton={Boolean(sessionId)}
      rightSidebarOpen={tasksPanelVisible}

      onToggleRightSidebar={() => dispatch({ type: 'TASKS_PANEL_TOGGLED' })}
    />
  );
}
