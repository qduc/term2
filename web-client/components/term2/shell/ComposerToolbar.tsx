'use client';

import { memo, useCallback, useMemo, type RefObject } from 'react';
import { ArrowUp, LoaderCircle, Lock, SlidersHorizontal, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import { ApprovalPicker } from '../ApprovalPicker';
import { goalCommandText } from '../../../lib/term2/composer-text';
import { CommandMenu } from '../CommandMenu';
import { SkillsPopover } from '../ComposerPopovers';
import { ModelPicker } from '../ModelPicker';
import { readDefaultToolToggles, summarizeToolToggles } from '../tool-switches';
import { UsagePopover } from '../UsagePopover';
import { allPresets, presetToolToggles, toAssistantInstructions } from '../../../lib/term2/context-presets';
import { useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';

/** Under the message box: skills and commands, the model and approval pickers, usage, and send/steer/stop. */
export const ComposerToolbar = memo(function ComposerToolbar({
  composerRef,
  modelTrigger,
  skillPickedRef,
  onAttachImage,
  onMentionFile,
  onRecovery,
}: {
  composerRef: RefObject<HTMLTextAreaElement | null>;
  modelTrigger: RefObject<HTMLButtonElement | null>;
  skillPickedRef: RefObject<boolean>;
  onAttachImage: () => void;
  onMentionFile: () => void;
  onRecovery: (action: 'retry-tool' | 'retry-turn') => void;
}) {
  const shell = useShell();
  const { dispatch, ops, session } = shell;
  const { localControlEnabled } = useShellEnv();
  const skillsOpen = useShellState((s) => s.panels.skills);
  const draftInstructions = useShellState((s) => s.draft?.assistantInstructions);
  const armedSkill = useShellState((s) => s.composer.armedSkill);
  const hasContent = useShellState((s) => Boolean(s.composer.input.trim()) || s.composer.attachments.length > 0);
  const isGoalCommand = useShellState((s) => goalCommandText(s.composer.input) !== null);
  // A remote answer can arrive through the stream before the submit receipt.
  // The machine still owns that send. Keep the next draft editable and Stop live.
  const awaitingReceipt = useShellState((s) => s.remote && s.sending !== null);
  const sending = awaitingReceipt && !isGoalCommand;
  const f = useChatFacts(
    (facts) => ({
      isDraft: facts.isDraft,
      hasSession: Boolean(facts.sessionId),
      selectedWorkspaceId: facts.selectedWorkspaceId,
      composerDisabled: facts.composerDisabled,
      commandDisabled: facts.commandDisabled,
      commandPending: facts.commandPending,
      commandNotice: facts.commandNotice,
      sessionConfig: facts.sessionConfig,
      pickerConfig: facts.pickerConfig,
      pickerDisabled: facts.pickerDisabled,
      pickerNote: facts.pickerNote,
      pickerWarning: facts.pickerWarning,
      staged: Boolean(facts.stagedForChat),
      sendBlocked: facts.sendBlocked,
      starting: facts.startingChat,
      streaming: facts.canAbort && facts.hasStreamingTurn,
    }),
    shallowEqual,
  );
  const skills = useStoreSelector(shell.data.skills, (s) => s);
  const models = useStoreSelector(shell.data.models, (s) => s);
  const failedModelProviders = useStoreSelector(shell.data.models.failedProviders, (s) => s);
  const settings = useStoreSelector(shell.data.settings, (s) => s.data);
  const modelsError = useMemo(() => {
    if (models.error) return models.error;
    if (failedModelProviders.length === 0) return null;
    const labelById = new Map((settings?.settings.providers ?? []).map((p) => [p.id, p.label]));
    const names = failedModelProviders.map((id) => labelById.get(id) ?? id).join(', ');
    return `Couldn’t refresh ${names}. Showing cached models.`;
  }, [models.error, failedModelProviders, settings]);
  const configBusy = useShellState((s) => s.configApply !== null);
  const { pickerConfig } = f;
  const defaultToolToggles = useMemo(() => readDefaultToolToggles(settings), [settings]);
  const effectiveToolToggles = pickerConfig?.toolToggles ?? defaultToolToggles;
  const toolSummary = useMemo(
    () => summarizeToolToggles(effectiveToolToggles, defaultToolToggles),
    [effectiveToolToggles, defaultToolToggles],
  );
  const contextReadOnly = !f.isDraft;
  const chatInstructions = f.isDraft ? draftInstructions : f.sessionConfig?.assistantInstructions;
  // Named when the chat uses a preset, "Custom" when it differs from the default, nothing when it does not.
  const contextName =
    (chatInstructions?.kind === 'composed' ? chatInstructions.presetName : undefined) ??
    ((chatInstructions && chatInstructions.kind !== 'inherited') || toolSummary.customizedCount > 0 ? 'Custom' : null);
  const openContext = useCallback(() => dispatch({ type: 'DIALOG_OPENED', dialog: 'context' }), [dispatch]);
  const pickPreset = (name: string) => {
    const preset = allPresets().find((item) => item.name === name);
    if (!preset) return;
    dispatch({ type: 'DRAFT_ASSISTANT_INSTRUCTIONS_PICKED', selection: toAssistantInstructions(preset, name) });
    const toggles = presetToolToggles(preset, defaultToolToggles);
    void ops.updateSessionConfig({ toolToggles: Object.keys(toggles).length > 0 ? toggles : undefined });
  };
  const popoverSide: 'top' | 'bottom' = f.isDraft ? 'bottom' : 'top';
  const handleSelectModel = useCallback(
    (provider: string, model: string) => void ops.updateSessionConfig({ modelSelection: { provider, model } }),
    [ops],
  );
  const handleSelectEffort = useCallback(
    (reasoningEffort: NonNullable<Parameters<typeof ops.updateSessionConfig>[0]['reasoningEffort']>) =>
      void ops.updateSessionConfig({ reasoningEffort }),
    [ops],
  );
  const handleToggleFavorite = useCallback((key: string) => void ops.toggleFavorite(key), [ops]);
  const handleRefreshModels = useCallback((provider?: string) => {
    // The resource already exposes any failure to the picker.
    void shell.data.models.refresh(provider).catch(() => undefined);
  }, [shell.data.models]);
  const handleOpenSettings = useCallback(() => openSettings(), []);

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5 pt-1 text-meta text-muted-foreground">
      <Popover open={skillsOpen} onOpenChange={(open) => !open && dispatch({ type: 'SKILLS_SET', open: false })}>
        <PopoverAnchor asChild>
          <div className="min-w-0">
            <CommandMenu
              composerDisabled={f.composerDisabled}
              commandsDisabled={f.commandDisabled}
              showSessionCommands={f.hasSession}
              side={popoverSide}
              pending={f.commandPending}
              notice={f.commandNotice}
              onAttachImage={onAttachImage}
              onMentionFile={onMentionFile}
              onUseSkill={ops.toggleSkills}
              context={
                localControlEnabled && (f.isDraft ? Boolean(draftInstructions && pickerConfig) : Boolean(chatInstructions))
                  ? {
                      readOnly: contextReadOnly,
                      presets: () => allPresets().map((preset) => preset.name),
                      active: contextName === 'Custom' ? null : contextName ?? 'Default',
                      onPick: pickPreset,
                      onOpen: openContext,
                    }
                  : undefined
              }
              onCommand={(commandId) => {
                if (commandId === 'retry-tool' || commandId === 'retry-turn') onRecovery(commandId);
                else void session.invokeCommand(commandId);
              }}
            />
          </div>
        </PopoverAnchor>
        <PopoverContent
          side={popoverSide}
          align="start"
          aria-label="Choose a skill"
          className="flex max-h-72 w-[min(22rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0"
          onEscapeKeyDown={() => {
            skillPickedRef.current = true;
          }}
          onCloseAutoFocus={(event) => {
            // Selecting or pressing Escape returns to the composer without stealing focus from outside clicks.
            if (!skillPickedRef.current) return;
            skillPickedRef.current = false;
            event.preventDefault();
            // This runs a moment after the picker closed. If it was reopened meanwhile, taking focus would shut the new one.
            if (!shell.store.get().panels.skills) composerRef.current?.focus();
          }}
        >
          <SkillsPopover
            skills={skills.data}
            loading={skills.loading}
            failed={skills.error !== null}
            selectedSkill={armedSkill}
            onSelect={(skill) => {
              dispatch({ type: 'COMPOSER_EDITED', patch: { armedSkill: skill ? skill.name : null } });
              skillPickedRef.current = true;
              dispatch({ type: 'SKILLS_SET', open: false });
              composerRef.current?.focus();
            }}
          />
        </PopoverContent>
      </Popover>

      {pickerConfig && (
        <>
          <ModelPicker
            triggerRef={modelTrigger}
            config={pickerConfig}
            models={models.data}
            loadingModels={models.loading || models.refreshing}
            modelsError={modelsError}
            settings={settings}
            disabled={f.pickerDisabled}
            busy={configBusy}
            onSelectModel={handleSelectModel}
            onSelectEffort={handleSelectEffort}
            onToggleFavorite={localControlEnabled && settings ? handleToggleFavorite : undefined}
            onRefreshModels={handleRefreshModels}
            onOpenSettings={localControlEnabled ? handleOpenSettings : undefined}
            pending={f.staged}
            note={f.pickerNote}
            warning={f.pickerWarning}
            side={popoverSide}
          />
          {localControlEnabled && (
            <ApprovalPicker
              mode={pickerConfig.approvalMode ?? 'off'}
              disabled={f.pickerDisabled}
              busy={configBusy}
              side={popoverSide}
              onSelect={(approvalMode) => void ops.updateSessionConfig({ approvalMode })}
            />
          )}
          {localControlEnabled && contextName && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="max-w-48 rounded-full"
              aria-haspopup="dialog"
              aria-label={`Context: ${contextName}${contextReadOnly ? ' (fixed for this chat)' : ''}`}
              // Like the other pickers, a draft's context is fixed while its first send is creating the chat.
              disabled={contextReadOnly ? !chatInstructions : f.pickerDisabled}
              onClick={openContext}
            >
              <SlidersHorizontal aria-hidden />
              <span className="truncate">{contextName}</span>
              {contextReadOnly && <Lock aria-hidden className="opacity-60" />}
            </Button>
          )}
        </>
      )}

      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
        <UsageChip canCompact={!f.commandDisabled} />

        {f.streaming && hasContent && !isGoalCommand && (
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void ops.send('follow_up')}
              disabled={awaitingReceipt}
              title="Queue message for after this turn (Alt+Enter)"
              className="rounded-full"
            >
              Queue
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={() => void ops.send('steer')}
              disabled={awaitingReceipt}
              title="Steer the active turn immediately (Enter)"
              className="rounded-full"
            >
              Steer
            </Button>
          </>
        )}

        {f.streaming ? (
          <Button
            type="button"
            size="icon"
            aria-label="Stop agent turn"
            title="Stop"
            className="rounded-full"
            onClick={() => void session.abort()}
          >
            <Square className="size-3 fill-current" />
          </Button>
        ) : (
          <Button
            type="button"
            size="icon"
            aria-label={f.starting ? 'Starting chat…' : isGoalCommand ? 'Set goal' : 'Send message'}
            aria-busy={sending || undefined}
            title={sending ? 'Waiting for your computer to confirm the message' : isGoalCommand ? 'Set goal (Enter)' : 'Send (Enter) · new line (Shift+Enter)'}
            className="rounded-full"
            disabled={f.composerDisabled || sending || (f.sendBlocked && !isGoalCommand) || !hasContent}
            onClick={() => void ops.send()}
          >
            {f.starting || sending ? <LoaderCircle className="animate-spin" /> : <ArrowUp strokeWidth={2.25} />}
          </Button>
        )}
      </div>
    </div>
  );
});

/** The usage popover reads the whole view; it subscribes on its own so a stream frame re-renders only it. */
function UsageChip({ canCompact }: { canCompact: boolean }) {
  const shell = useShell();
  const view = useSessionView((v) => v);
  const config = useChatFacts((f) => f.sessionConfig);
  const models = useStoreSelector(shell.data.models, (s) => s.data);
  return (
    <UsagePopover
      view={view}
      config={config}
      models={models}
      canCompact={canCompact}
      onCompact={() => void shell.session.invokeCommand('compact')}
    />
  );
}
