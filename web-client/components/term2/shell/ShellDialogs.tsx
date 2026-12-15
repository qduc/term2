'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { FolderSelector } from '../FolderSelector';
import { HelpContent } from '../HelpContent';
import { ProviderSetup } from '../ProviderSetup';
import { RewindContent } from '../RewindContent';
import { SetupDialog } from '../SetupDialog';
import { SshWorkspaceForm } from '../SshWorkspaceForm';
import { useAllowWrite, useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';

const useCloseDialog = () => {
  const { dispatch } = useShell();
  return () => dispatch({ type: 'DIALOG_CLOSED' });
};

/** Connect a first provider. */
export function ProviderDialog() {
  const shell = useShell();
  const close = useCloseDialog();
  const open = useShellState((s) => s.panels.dialog === 'provider');
  const settings = useStoreSelector(shell.data.settings, (s) => s.data);
  const models = useStoreSelector(shell.data.models, (s) => s);
  if (!open || !settings) return null;
  return (
    <ProviderSetup
      projection={settings}
      models={models.data}
      modelsLoading={models.loading}
      onContinue={shell.ops.providerChosen}
      onClose={close}
    />
  );
}

export function FolderDialog() {
  const shell = useShell();
  const close = useCloseDialog();
  const { homeFolder } = useShellEnv();
  const open = useShellState((s) => s.panels.dialog === 'folder');
  const sshHosts = useStoreSelector(shell.data.sshHosts, (s) => s);
  const allowWrite = useAllowWrite();
  const [tab, setTab] = useState<'local' | 'ssh'>('local');
  if (!open) return null;
  return (
    <SetupDialog title="Add a folder" wide fixedHeight onClose={close}>
      {/* A column at the body's full height, so the folder browser's list takes the spare room and its footer stays
          on screen. */}
      <div className="flex h-full min-h-0 flex-col">
        <div className="mb-3 flex shrink-0 items-center gap-1 border-b border-border pb-2">
          <Button
            type="button"
            size="sm"
            variant={tab === 'local' ? 'secondary' : 'ghost'}
            onClick={() => setTab('local')}
          >
            Local folder
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === 'ssh' ? 'secondary' : 'ghost'}
            onClick={() => {
              setTab('ssh');
              shell.data.sshHosts.ensure();
            }}
          >
            SSH remote
          </Button>
        </div>
        {tab === 'local' ? (
          <FolderSelector
            homeFolder={homeFolder}
            allowWrite={allowWrite}
            onSelected={shell.ops.folderSelected}
          />
        ) : (
          <SshWorkspaceForm
            allowWrite={allowWrite}
            hosts={sshHosts.data}
            loadingHosts={sshHosts.loading}
            onConnect={(body) => shell.data.addSshWorkspace(body)}
            onConnected={(workspace) => {
              close();
              shell.ops.createNewChat(workspace.workspaceId);
            }}
          />
        )}
      </div>
    </SetupDialog>
  );
}

export function HelpDialog() {
  const close = useCloseDialog();
  const open = useShellState((s) => s.panels.dialog === 'help');
  const allowWrite = useAllowWrite();
  if (!open) return null;
  return (
    <SetupDialog title="Help & shortcuts" onClose={close}>
      <HelpContent allowWrite={allowWrite} />
    </SetupDialog>
  );
}

export function RewindDialog() {
  const shell = useShell();
  const close = useCloseDialog();
  const open = useShellState((s) => s.panels.dialog === 'rewind');
  const sessionId = useChatFacts((f) => f.sessionId);
  if (!open || !sessionId) return null;
  return (
    <SetupDialog title="Rewind conversation" onClose={close}>
      <RewindContent sessionId={sessionId} onRewind={shell.ops.rewind} onClose={close} />
    </SetupDialog>
  );
}
