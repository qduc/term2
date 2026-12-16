'use client';

import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { isRemoteShell } from '@/lib/transport';
import { isTerm2LocalControlEnabled } from './flags';
import { parseSettingsSection } from './settings/settings-catalog';
import { ChatColumn } from './shell/ChatColumn';
import { ChatSidebar, SidebarScrim } from './shell/ChatSidebar';
import { SettingsRegion } from './shell/SettingsRegion';
import { FilePreviewProvider } from './FilePreview';
import { Term2ShellProvider, type ShellEnv } from './shell/ShellContext';
import {
  FolderDialog,
  HelpDialog,
  ProviderDialog,
  RewindDialog,
} from './shell/ShellDialogs';
import { ContextDialog } from './ContextDialog';
import { TasksPanelRegion } from './shell/TasksPanelRegion';

// Connect marks the document before hydration; switching hosts loads a new document.
const subscribeToDocument = () => () => {};

/**
 * The chat page: layout only. The runtime (lib/term2/shell/shell-runtime.ts) holds the state and its rules; each
 * region under ./shell/ reads what it needs by selector (docs/plans/web-client/web-shell-decomposition.md). The
 * children keep the page's DOM order.
 */
export function SessionShell({
  initialSessionId,
  authUserId,
  homeFolder,
  allowWrite = false,
  uiVersion,
  versionWarning,
  settingsSection = null,
  settingsProvider = null,
}: {
  initialSessionId: string | null;
  /** Current authenticated user id (or null). A change resets session selection. */
  authUserId?: string | null;
  homeFolder?: string;
  allowWrite?: boolean;
  uiVersion?: string;
  versionWarning?: ReactNode;
  /** `?settings=` URL value; when set, the settings page replaces the chat view. */
  settingsSection?: string | null;
  /** `?provider=` URL value: the provider shown on the settings page's Providers section. */
  settingsProvider?: string | null;
}) {
  const remote = useSyncExternalStore(subscribeToDocument, isRemoteShell, () => false);
  const localControlEnabled = isTerm2LocalControlEnabled() && !remote;
  const activeSettingsSection = localControlEnabled ? parseSettingsSection(settingsSection) : null;
  const env = useMemo<ShellEnv>(
    () => ({
      ...(homeFolder !== undefined ? { homeFolder } : {}),
      allowWrite,
      localControlEnabled,
      settingsSection: activeSettingsSection,
      settingsProvider,
      settingsOpen: activeSettingsSection !== null,
    }),
    [homeFolder, allowWrite, localControlEnabled, activeSettingsSection, settingsProvider],
  );
  return (
    <Term2ShellProvider initialSessionId={initialSessionId} authUserId={authUserId ?? null} env={env}>
      <FilePreviewProvider>
        <div className="flex h-dvh flex-col">
          {versionWarning}
          <main className="relative flex min-h-0 flex-1 overflow-hidden bg-sidebar text-foreground">
            <ChatSidebar uiVersion={uiVersion} />
            <SettingsRegion />
            <ChatColumn />
            <TasksPanelRegion />
            <ProviderDialog />
            <FolderDialog />
            <SidebarScrim />
            <HelpDialog />
            <RewindDialog />
            <ContextDialog />
          </main>
        </div>
      </FilePreviewProvider>
    </Term2ShellProvider>
  );
}
