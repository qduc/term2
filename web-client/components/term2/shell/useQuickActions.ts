'use client';

import { Archive, CircleHelp, Folder, History, Plus, RotateCcw, Settings, Target, Wand2 } from 'lucide-react';
import { useMemo } from 'react';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { folderInfo } from '../../../lib/term2/data/folder-info';
import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import type { QuickActionItem } from '../ComposerPopovers';
import { useChatFacts, useSessionView, useShell, useShellEnv } from './ShellContext';

/** The slash / Cmd+K quick actions, filtered by what follows the slash. */
export function useQuickActions(slashQuery: string | null, clearPalette: () => void, onRestart: () => void): QuickActionItem[] {
  const shell = useShell();
  const { localControlEnabled } = useShellEnv();
  const f = useChatFacts(
    (facts) => ({
      selectedWorkspaceId: facts.selectedWorkspaceId,
      startingChat: facts.startingChat,
      composerDisabled: facts.composerDisabled,
      commandDisabled: facts.commandDisabled,
      sendBlocked: facts.sendBlocked,
      lastTurnStatus: facts.lastTurn?.status,
    }),
    shallowEqual,
  );
  const hasTurns = useSessionView((v) => v.turns.length > 0);
  const folders = useStoreSelector(shell.data.folders, (s) => s.data);
  const folderDetails = useStoreSelector(shell.data.folderDetails, (s) => s, shallowEqual);
  return useMemo(() => {
    const { dispatch, ops, session } = shell;
    const items: QuickActionItem[] = [
      {
        id: 'skill',
        label: 'Use a skill…',
        hint: 'Find a skill and attach it to your next message',
        icon: Wand2,
        disabled: f.composerDisabled || !f.selectedWorkspaceId,
        run: () => {
          clearPalette();
          ops.toggleSkills();
        },
      },
      {
        id: 'new-chat',
        label: 'New chat',
        hint: 'Start a fresh conversation in the selected folder',
        icon: Plus,
        disabled: !f.selectedWorkspaceId || f.startingChat,
        run: () => {
          clearPalette();
          void ops.createNewChat();
        },
      },
      {
        id: 'goal',
        label: 'Set a goal…',
        hint: 'Type /goal followed by the outcome for this chat',
        icon: Target,
        disabled: f.composerDisabled,
        run: () => {
          clearPalette();
          shell.composer.current?.setText('/goal ');
        },
      },
      {
        id: 'compact',
        label: 'Compact context',
        hint: 'Summarize older turns to free up context window',
        icon: Archive,
        disabled: f.commandDisabled,
        run: () => {
          clearPalette();
          void session.invokeCommand('compact');
        },
      },
      {
        id: 'rewind',
        label: 'Rewind conversation',
        hint: 'Undo back to an earlier message and edit your prompt',
        icon: History,
        disabled: f.commandDisabled || !hasTurns,
        run: () => {
          clearPalette();
          dispatch({ type: 'DIALOG_OPENED', dialog: 'rewind' });
        },
      },
      {
        id: 'retry-turn',
        label: 'Restart last turn',
        hint: 'Replace the reply. File changes stay in place.',
        icon: RotateCcw,
        disabled:
          f.commandDisabled ||
          f.sendBlocked ||
          f.lastTurnStatus === undefined ||
          !['failed', 'aborted'].includes(f.lastTurnStatus),
        run: () => {
          clearPalette();
          onRestart();
        },
      },
      {
        id: 'settings',
        label: 'Open settings',
        hint: 'Manage AI providers, API keys, models, and preferences',
        icon: Settings,
        disabled: !localControlEnabled,
        run: () => {
          clearPalette();
          openSettings();
        },
      },
      {
        id: 'folder',
        label: 'Add a folder…',
        hint: 'Browse to a folder and give Term2 access to it',
        icon: Folder,
        disabled: !localControlEnabled,
        run: () => {
          clearPalette();
          dispatch({ type: 'DIALOG_OPENED', dialog: 'folder' });
        },
      },
      {
        id: 'help',
        label: 'Help & keyboard shortcuts',
        hint: 'Learn how to mention files, paste images, and manage chats',
        icon: CircleHelp,
        run: () => {
          clearPalette();
          dispatch({ type: 'DIALOG_OPENED', dialog: 'help' });
        },
      },
    ];
    const needle = (slashQuery ?? '').toLowerCase();
    if (!needle) return items;
    // One row per saved folder, only once the user types: listing every folder by default would bury the actions.
    const folderItems: QuickActionItem[] = folders.map((folder) => {
      const name = folderInfo(folder.workspaceId, folderDetails, folders).displayName || folder.label;
      return {
        id: `folder-chat-${folder.workspaceId}`,
        label: `New chat in ${name}`,
        hint: folder.access === 'read' ? 'Read only' : 'Start a fresh conversation in this folder',
        icon: Folder,
        disabled: f.startingChat,
        run: () => {
          clearPalette();
          void ops.createNewChat(folder.workspaceId);
        },
      };
    });
    return [...items, ...folderItems].filter(
      (item) => item.label.toLowerCase().includes(needle) || item.id.includes(needle),
    );
  }, [shell, f, hasTurns, localControlEnabled, slashQuery, clearPalette, onRestart, folders, folderDetails]);
}
