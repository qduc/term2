'use client';

import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import { ListChecks, Orbit, Settings } from 'lucide-react';
import { useRunningTaskCounts } from './RunningTasksContext';
import { ChatHeader } from '../../ChatHeader';
import { ConversationMenu } from '../editor/ConversationMenu';
import { useAssistantDesk, useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';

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
      <h1 className="flex-1 text-ui font-semibold"><span className="hidden sm:inline">Term2 </span>Assistant</h1>
      {streaming && !runningCount && <span role="status" className="text-meta text-muted-foreground">Working…</span>}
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
