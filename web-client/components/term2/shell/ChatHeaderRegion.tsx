'use client';

import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import { ChatHeader } from '../../ChatHeader';
import { ConversationMenu } from '../editor/ConversationMenu';
import { useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';

export function ChatHeaderRegion() {
  const shell = useShell();
  const { dispatch, ops } = shell;
  const { localControlEnabled } = useShellEnv();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  const sessionId = useChatFacts((f) => f.sessionId);
  const streaming = useChatFacts((f) => f.canAbort && f.hasStreamingTurn);
  const sessionTitle = useChatFacts((f) => f.sessionTitle);
  const selectedWorkspaceId = useChatFacts((f) => f.selectedWorkspaceId);
  const selectedWorkspaceInfo = useChatFacts((f) => f.selectedWorkspaceInfo, shallowEqual);
  const tasksPanelVisible = useChatFacts((f) => f.tasksPanelVisible);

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
