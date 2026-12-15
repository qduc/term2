'use client';

import { Check, ChevronDown, Folder, Monitor, Plus, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { folderInfo } from '../../../lib/term2/data/folder-info';
import { shallowEqual } from '../../../lib/term2/store';
import { useChatFacts, useShell, useShellEnv } from './ShellContext';

/**
 * The blank chat's folder: a menu of saved folders, plus "Add folder…" (which opens the browse dialog) when this
 * page may add folders. Picking a folder opens the new draft there.
 */
export function FolderSwitcher() {
  const shell = useShell();
  const { localControlEnabled } = useShellEnv();
  const selectedWorkspaceId = useChatFacts((f) => f.selectedWorkspaceId);
  const currentName = useChatFacts((f) => f.selectedWorkspaceInfo.displayName);
  const folders = useStoreSelector(shell.data.folders, (s) => s.data);
  const details = useStoreSelector(shell.data.folderDetails, (s) => s, shallowEqual);
  const label = currentName ? `In ${currentName}` : 'Choose a folder';

  // Nothing to switch to and nothing to add: say where the chat is, without a control.
  if (!localControlEnabled && folders.length <= 1) return <span>{label}</span>;

  // The new draft keeps what was typed: the composer's draft store carries an unsent new-chat draft across folders.
  const switchTo = (workspaceId: string) => {
    if (workspaceId !== selectedWorkspaceId) shell.ops.createNewChat(workspaceId);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm">
          {label} <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="w-60">
        {folders.map((folder) => {
          const info = folderInfo(folder.workspaceId, details, folders);
          const Icon = folder.kind === 'host' ? Monitor : folder.kind === 'ssh' ? Server : Folder;
          const current = folder.workspaceId === selectedWorkspaceId;
          return (
            <DropdownMenuItem
              key={folder.workspaceId}
              title={info.fullPath || undefined}
              onSelect={() => switchTo(folder.workspaceId)}
            >
              <Icon aria-hidden />
              <span className="min-w-0 flex-1 truncate">{info.displayName || folder.label}</span>
              {/* Most folders are read and write; only the exception is worth a label. */}
              {folder.access === 'read' && <span className="text-meta text-muted-foreground">Read only</span>}
              {current ? <Check aria-label="Current folder" /> : <span aria-hidden className="size-4" />}
            </DropdownMenuItem>
          );
        })}
        {localControlEnabled && (
          <>
            {folders.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => shell.dispatch({ type: 'DIALOG_OPENED', dialog: 'folder' })}>
              <Plus aria-hidden />
              Add folder…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
