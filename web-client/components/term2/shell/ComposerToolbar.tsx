'use client';

import { memo, useCallback, useMemo, type RefObject } from 'react';
import { ArrowUp, LoaderCircle, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import { SESSION_TOOL_TOGGLE_KEYS, type SessionToolToggleKey, type SessionToolToggles } from '../../../lib/term2/types';
import { ApprovalPicker } from '../ApprovalPicker';
import { goalCommandText } from '../../../lib/term2/composer-text';
import { CommandMenu } from '../CommandMenu';
import { SkillsPopover } from '../ComposerPopovers';
import { ModelPicker } from '../ModelPicker';
import {
  readDefaultToolToggles,
  summarizeToolToggles,
  ToolPickerPill,
  ToolPickerPopover,
  TOOLS_LOCKED_TOOLTIP,
} from '../ToolPicker';
import { UsagePopover } from '../UsagePopover';
import { isFreehand, toggleFreehand } from '../../../lib/term2/assistant-instructions';
import { useChatFacts, useSessionView, useShell, useShellState } from './ShellContext';

/** Under the message box: skills and commands, the model and approval pickers, usage, and send/steer/stop. */
export const ComposerToolbar = memo(function ComposerToolbar({
  composerRef,
  skillPickedRef,
  onAttachImage,
  onMentionFile,
}: {
  composerRef: RefObject<HTMLTextAreaElement | null>;
  skillPickedRef: RefObject<boolean>;
  onAttachImage: () => void;
  onMentionFile: () => void;
}) {
  const shell = useShell();
  const { dispatch, ops, session } = shell;
  const skillsOpen = useShellState((s) => s.panels.skills);
  const toolsOpen = useShellState((s) => s.panels.tools);
  const draftToolToggles = useShellState((s) => s.draft?.config.toolToggles);
  const draftInstructions = useShellState((s) => s.draft?.assistantInstructions);
  const armedSkill = useShellState((s) => s.composer.armedSkill);
  const hasContent = useShellState((s) => Boolean(s.composer.input.trim()) || s.composer.attachments.length > 0);
  const isGoalCommand = useShellState((s) => goalCommandText(s.composer.input) !== null);
  const f = useChatFacts(
    (facts) => ({
      isDraft: facts.isDraft,
      hasSession: Boolean(facts.sessionId),
      selectedWorkspaceId: facts.selectedWorkspaceId,
      composerDisabled: facts.composerDisabled,
      commandDisabled: facts.commandDisabled,
      commandPending: facts.commandPending,
      commandNotice: facts.commandNotice,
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
  const settings = useStoreSelector(shell.data.settings, (s) => s.data);
  const workspaces = useStoreSelector(shell.data.folders, (s) => s.data);
  const configBusy = useShellState((s) => s.configApply !== null);
  const { pickerConfig } = f;
  const activeWorkspace = useMemo(
    () => workspaces.find((item) => item.workspaceId === f.selectedWorkspaceId) ?? null,
    [workspaces, f.selectedWorkspaceId],
  );
  const defaultToolToggles = useMemo(() => readDefaultToolToggles(settings), [settings]);
  const effectiveToolToggles = pickerConfig?.toolToggles ?? defaultToolToggles;
  const toolSummary = useMemo(
    () => summarizeToolToggles(effectiveToolToggles, defaultToolToggles),
    [effectiveToolToggles, defaultToolToggles],
  );
  const toolsReadOnly = !f.isDraft;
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
  const handleToggleTool = useCallback(
    (key: SessionToolToggleKey, enabled: boolean) => {
      if (!f.isDraft) return;
      const next: SessionToolToggles = { ...draftToolToggles };
      if (enabled === defaultToolToggles[key]) delete next[key];
      else next[key] = enabled;
      void ops.updateSessionConfig({ toolToggles: Object.keys(next).length > 0 ? next : undefined });
    },
    [f.isDraft, draftToolToggles, defaultToolToggles, ops],
  );
  const handleResetTools = useCallback(() => {
    if (!f.isDraft) return;
    void ops.updateSessionConfig({ toolToggles: undefined });
  }, [f.isDraft, ops]);
  const handleSetAllTools = useCallback(
    (enabled: boolean) => {
      if (!f.isDraft) return;
      const next: SessionToolToggles = {};
      for (const key of SESSION_TOOL_TOGGLE_KEYS) {
        if (enabled !== defaultToolToggles[key]) next[key] = enabled;
      }
      void ops.updateSessionConfig({ toolToggles: Object.keys(next).length > 0 ? next : undefined });
    },
    [f.isDraft, defaultToolToggles, ops],
  );
  const handleToggleFavorite = useCallback((key: string) => void ops.toggleFavorite(key), [ops]);
  const handleRefreshModels = useCallback(() => void shell.data.models.load(), [shell.data.models]);
  const handleOpenSettings = useCallback(() => openSettings(), []);

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5 pt-1 text-xs text-zinc-500 dark:text-zinc-400">
      <Popover
        open={skillsOpen || toolsOpen}
        onOpenChange={(open) => {
          if (!open) {
            if (skillsOpen) dispatch({ type: 'SKILLS_SET', open: false });
            if (toolsOpen) dispatch({ type: 'TOOLS_SET', open: false });
          }
        }}
      >
        <PopoverAnchor asChild>
          <div className="min-w-0">
            <CommandMenu
              composerDisabled={f.composerDisabled}
              commandsDisabled={f.commandDisabled}
              showSessionCommands={f.hasSession}
              side={popoverSide}
              toolsDisabled={toolsReadOnly}
              toolsDisabledReason={TOOLS_LOCKED_TOOLTIP}
              pending={f.commandPending}
              notice={f.commandNotice}
              onAttachImage={onAttachImage}
              onMentionFile={onMentionFile}
              onUseSkill={ops.toggleSkills}
              onConfigureTools={pickerConfig ? ops.toggleTools : undefined}
              onEditAssistantInstructions={f.isDraft ? () => dispatch({ type: 'DIALOG_OPENED', dialog: 'assistant-instructions' }) : undefined}
              freehand={isFreehand(draftInstructions)}
              onToggleFreehand={
                f.isDraft && draftInstructions
                  ? () =>
                      dispatch({
                        type: 'DRAFT_ASSISTANT_INSTRUCTIONS_PICKED',
                        selection: toggleFreehand(draftInstructions),
                      })
                  : undefined
              }
              onCommand={(commandId) => void session.invokeCommand(commandId)}
              onHandoff={() => void ops.handoff()}
            />
          </div>
        </PopoverAnchor>
        <PopoverContent
          side={popoverSide}
          align="start"
          aria-label={toolsOpen ? 'Configure tools' : 'Choose a skill'}
          className={
            toolsOpen
              ? 'flex max-h-96 w-[min(24rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0'
              : 'flex max-h-72 w-[min(22rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0'
          }
          onEscapeKeyDown={() => {
            if (skillsOpen) skillPickedRef.current = true;
          }}
          onInteractOutside={(event) => {
            if (toolsOpen && (event.target as HTMLElement | null)?.closest?.('[data-tool-picker-pill]')) {
              event.preventDefault();
            }
          }}
          onCloseAutoFocus={(event) => {
            // Selecting or pressing Escape returns to the composer without stealing focus from outside clicks.
            if (!skillPickedRef.current) return;
            skillPickedRef.current = false;
            event.preventDefault();
            composerRef.current?.focus();
          }}
        >
          {toolsOpen ? (
            <ToolPickerPopover
              toolToggles={effectiveToolToggles}
              defaults={defaultToolToggles}
              readOnly={toolsReadOnly}
              mode={pickerConfig?.mode}
              workspace={activeWorkspace}
              settings={settings}
              onToggle={handleToggleTool}
              onSetAll={handleSetAllTools}
              onReset={handleResetTools}
            />
          ) : (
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
          )}
        </PopoverContent>
      </Popover>

      {pickerConfig && (
        <>
          <ModelPicker
            config={pickerConfig}
            models={models.data}
            loadingModels={models.loading}
            modelsError={models.error}
            settings={settings}
            disabled={f.pickerDisabled}
            busy={configBusy}
            onSelectModel={handleSelectModel}
            onSelectEffort={handleSelectEffort}
            onToggleFavorite={settings ? handleToggleFavorite : undefined}
            onRefreshModels={handleRefreshModels}
            onOpenSettings={handleOpenSettings}
            pending={f.staged}
            note={f.pickerNote}
            warning={f.pickerWarning}
            side={popoverSide}
          />
          <ApprovalPicker
            mode={pickerConfig.approvalMode ?? 'off'}
            disabled={f.pickerDisabled}
            busy={configBusy}
            side={popoverSide}
            onSelect={(approvalMode) => void ops.updateSessionConfig({ approvalMode })}
          />
          {toolSummary.customizedCount > 0 && (
            <ToolPickerPill
              enabledCount={toolSummary.enabledCount}
              totalCount={toolSummary.totalCount}
              readOnly={toolsReadOnly}
              disabled={!toolsReadOnly && f.pickerDisabled}
              open={toolsOpen}
              onClick={ops.toggleTools}
            />
          )}
        </>
      )}

      <div className="ml-auto flex items-center gap-1.5">
        <UsageChip canCompact={!f.commandDisabled} />

        {f.streaming && hasContent && !isGoalCommand && (
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void ops.send('follow_up')}
              title="Queue message for after this turn (Alt+Enter)"
              className="rounded-full"
            >
              Queue
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={() => void ops.send('steer')}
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
            title={isGoalCommand ? 'Set goal (Enter)' : 'Send (Enter) · new line (Shift+Enter)'}
            className="rounded-full"
            disabled={f.composerDisabled || (f.sendBlocked && !isGoalCommand) || !hasContent}
            onClick={() => void ops.send()}
          >
            {f.starting ? <LoaderCircle className="animate-spin" /> : <ArrowUp strokeWidth={2.25} />}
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
