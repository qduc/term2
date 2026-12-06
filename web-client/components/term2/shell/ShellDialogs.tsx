'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { useLoadOnOpen } from '../../../hooks/useLoadOnOpen';
import { assistantInstructionsPreviewKey } from '../../../lib/term2/data/server-data';
import {
  assistantFeatureEnabled,
  INHERITED_ASSISTANT_INSTRUCTIONS,
  isFreehand,
  MAX_ASSISTANT_INSTRUCTIONS_LENGTH,
} from '../../../lib/term2/assistant-instructions';
import {
  deleteInstructionPreset,
  MAX_PRESET_NAME_LENGTH,
  readInstructionPresets,
  saveInstructionPreset,
  type InstructionPreset,
} from '../../../lib/term2/instruction-presets';
import type { DraftConfig } from '../../../lib/term2/shell-machine';
import type { AssistantInstructions } from '../../../lib/term2/assistant-instructions';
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
  const folders = useStoreSelector(shell.data.folders, (s) => s.data);
  const sshHosts = useStoreSelector(shell.data.sshHosts, (s) => s);
  const selectedWorkspaceId = useChatFacts((f) => f.selectedWorkspaceId);
  const allowWrite = useAllowWrite();
  const [tab, setTab] = useState<'local' | 'ssh'>('local');
  if (!open) return null;
  return (
    <SetupDialog title="Choose a folder" wide fixedHeight onClose={close}>
      <div className="mb-3 flex items-center gap-1 border-b border-border pb-2">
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
          savedWorkspaces={folders}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelectExisting={(workspaceId) => {
            close();
            shell.ops.createNewChat(workspaceId);
          }}
          onSelected={shell.ops.folderSelected}
          onSavedFolderChanged={(change) => void shell.ops.savedFolderChanged(change)}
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

export function AssistantInstructionsDialog() {
  const open = useShellState((state) => state.panels.dialog === 'assistant-instructions');
  const draft = useShellState((state) => state.draft);
  if (!open || !draft) return null;
  return (
    <AssistantInstructionsEditor
      key={`${draft.workspaceId}:${draft.createdSessionId ?? 'new'}`}
      workspaceId={draft.workspaceId}
      config={draft.config}
      applied={draft.assistantInstructions}
    />
  );
}

function AssistantInstructionsEditor({
  workspaceId,
  config,
  applied,
}: {
  workspaceId: string;
  config: DraftConfig;
  applied: AssistantInstructions;
}) {
  const shell = useShell();
  const close = useCloseDialog();
  const pickerConfig = useChatFacts((facts) => facts.pickerConfig);
  const settings = useStoreSelector(shell.data.settings, (state) => state.data);
  const request = pickerConfig?.providerId && pickerConfig.modelId
    ? {
        modelSelection: { provider: pickerConfig.providerId, model: pickerConfig.modelId },
        ...(config.toolToggles && Object.keys(config.toolToggles).length > 0
          ? { toolToggles: config.toolToggles }
          : {}),
      }
    : null;
  const previewKey = assistantInstructionsPreviewKey(workspaceId, request, settings?.revision ?? null);
  const opened = useLoadOnOpen(shell.data.assistantInstructionsPreview, previewKey);
  const preview = opened.status === 'ready' ? opened.data : null;
  const defaultText = preview ? preview.instructions : null;
  const [mode, setMode] = useState<'inherited' | 'custom'>(applied.kind);
  const [text, setText] = useState(applied.kind === 'custom' ? applied.text : '');
  const [edited, setEdited] = useState(applied.kind === 'custom');
  const [features, setFeatures] = useState<Record<FeatureKey, boolean>>(() => ({
    memory: assistantFeatureEnabled(applied, 'memory'),
    goals: assistantFeatureEnabled(applied, 'goals'),
    rollover: assistantFeatureEnabled(applied, 'rollover'),
  }));
  const [statusLine, setStatusLine] = useState(isFreehand(applied));
  // The dialog mounts only after a click, so reading browser storage in the initializer is safe.
  const [presets, setPresets] = useState<readonly InstructionPreset[]>(readInstructionPresets);
  const [presetName, setPresetName] = useState('');
  const [presetError, setPresetError] = useState<string | null>(null);

  // Until the user types or loads a preset, the editor shows the current default; nothing is copied into state.
  const shown = mode === 'custom' ? text : defaultText ?? '';

  const restore = () => {
    setMode('inherited');
    setEdited(false);
    setText('');
    setFeatures({ memory: true, goals: true, rollover: true });
    setStatusLine(false);
  };
  const allFeaturesOn = FEATURE_KEYS.every((key) => features[key]);
  const apply = () => {
    const unchanged = allFeaturesOn && !statusLine && (mode === 'inherited' || (!edited && defaultText !== null && shown === defaultText));
    const selection: AssistantInstructions = unchanged
      ? INHERITED_ASSISTANT_INSTRUCTIONS
      : {
          kind: 'custom',
          text: shown,
          ...(allFeaturesOn ? {} : { features: { ...features } }),
          ...(statusLine ? { statusLine: true } : {}),
        };
    shell.dispatch({ type: 'DRAFT_ASSISTANT_INSTRUCTIONS_PICKED', selection });
    close();
  };
  const loadPreset = (preset: InstructionPreset) => {
    setText(preset.text);
    setMode('custom');
    setEdited(true);
    setPresetName(preset.name);
    setPresetError(null);
  };
  const savePreset = () => {
    const next = saveInstructionPreset(presetName, shown);
    if (!next) setPresetError('Could not save the preset. Use a name of up to 80 characters.');
    else {
      setPresets(next);
      setPresetError(null);
    }
  };

  const emptyInstructions = preview !== null && shown === '';
  const stillAdded = FEATURE_KEYS.filter((key) => features[key]).map((key) => FEATURES[key].label.toLowerCase());
  const noText = defaultText === null;

  return (
    <SetupDialog title="Assistant instructions" wide onClose={close}>
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          These instructions apply only to this new chat. Tools, filesystem access and approvals stay the same.
        </p>
        {previewKey === null && (
          <p role="status" className="text-sm text-muted-foreground">
            Choose a workspace and model to preview Term2’s default instructions.
          </p>
        )}
        {previewKey !== null && opened.status === 'loading' && (
          <p role="status" className="text-sm text-muted-foreground">Loading default instructions…</p>
        )}
        {previewKey !== null && opened.status === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {opened.error || 'Could not load the default assistant instructions.'}
          </p>
        )}
        <label className="block space-y-2 text-sm font-medium" htmlFor="assistant-instructions-editor">
          Instructions
          <textarea
            id="assistant-instructions-editor"
            value={shown}
            maxLength={MAX_ASSISTANT_INSTRUCTIONS_LENGTH}
            disabled={noText}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setMode('custom');
              setEdited(true);
            }}
            spellCheck={false}
            className="min-h-64 w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm leading-6 shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
          />
        </label>
        <fieldset className="space-y-1.5 text-sm">
          <legend className="font-medium">Added after your text</legend>
          {FEATURE_KEYS.map((key) => (
            <label key={key} className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={features[key]}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setFeatures((current) => ({ ...current, [key]: checked }));
                }}
              />
              <span>
                {FEATURES[key].label}
                <span className="block text-xs text-muted-foreground">{FEATURES[key].detail}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {emptyInstructions && (
          <p role="status" className="text-sm text-muted-foreground">
            {stillAdded.length === 0
              ? 'No instructions from Term2 will be sent.'
              : `The instructions are empty, but Term2 will still add: ${stillAdded.join(', ')}. Turn those off to send nothing.`}
          </p>
        )}
        <div className="space-y-2 border-t border-border pt-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label="Preset name"
              value={presetName}
              maxLength={MAX_PRESET_NAME_LENGTH}
              onChange={(event) => setPresetName(event.currentTarget.value)}
              placeholder="Preset name"
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm"
            />
            <Button type="button" variant="outline" size="sm" onClick={savePreset} disabled={!presetName.trim()}>
              Save as preset
            </Button>
          </div>
          {presetError && <p role="alert" className="text-xs text-destructive">{presetError}</p>}
          {presets.length > 0 && (
            <ul aria-label="Saved presets" className="space-y-1">
              {presets.map((preset) => (
                <li key={preset.name} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">{preset.name}</span>
                  <span className="flex shrink-0 gap-1">
                    <Button type="button" variant="ghost" size="sm" onClick={() => loadPreset(preset)}>
                      Load {preset.name}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setPresets(deleteInstructionPreset(preset.name))}
                    >
                      Delete {preset.name}
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button type="button" variant="outline" onClick={restore}>Restore defaults</Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" onClick={close}>Cancel</Button>
            <Button type="button" onClick={apply} disabled={noText && !edited}>Use for this chat</Button>
          </div>
        </div>
      </div>
    </SetupDialog>
  );
}

const FEATURE_KEYS = ['memory', 'goals', 'rollover'] as const;
type FeatureKey = (typeof FEATURE_KEYS)[number];
const FEATURES: Record<FeatureKey, { readonly label: string; readonly detail: string }> = {
  memory: { label: 'Memory', detail: 'Memory guidance, global context and personal-memory notices.' },
  goals: { label: 'Goals', detail: 'Goal context, goal tools and the goal verifier.' },
  rollover: { label: 'Rollover', detail: 'The session-rollover tool and context-limit reminders.' },
};
