'use client';

import { memo, useCallback, type RefObject } from 'react';
import { ArrowUp, LoaderCircle, Square } from 'lucide-react';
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
import { UsagePopover } from '../UsagePopover';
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
  const armedSkill = useShellState((s) => s.composer.armedSkill);
  const hasContent = useShellState((s) => Boolean(s.composer.input.trim()) || s.composer.attachments.length > 0);
  const isGoalCommand = useShellState((s) => goalCommandText(s.composer.input) !== null);
  const f = useChatFacts(
    (facts) => ({
      hasSession: Boolean(facts.sessionId),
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
  const configBusy = useShellState((s) => s.configApply !== null);
  const { pickerConfig } = f;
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
  const handleRefreshModels = useCallback(() => void shell.data.models.load(), [shell.data.models]);
  const handleOpenSettings = useCallback(() => openSettings(), []);

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2.5 pt-1 text-xs text-zinc-500 dark:text-zinc-400">
      <Popover
        open={skillsOpen}
        onOpenChange={(open) => {
          if (open) ops.toggleSkills();
          else dispatch({ type: 'SKILLS_SET', open: false });
        }}
      >
        <PopoverAnchor asChild>
          <div className="min-w-0">
            <CommandMenu
              composerDisabled={f.composerDisabled}
              commandsDisabled={f.commandDisabled}
              showSessionCommands={f.hasSession}
              pending={f.commandPending}
              notice={f.commandNotice}
              onAttachImage={onAttachImage}
              onMentionFile={onMentionFile}
              onUseSkill={ops.toggleSkills}
              onCommand={(commandId) => void session.invokeCommand(commandId)}
              onHandoff={() => void ops.handoff()}
            />
          </div>
        </PopoverAnchor>
        <PopoverContent
          side="top"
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
            composerRef.current?.focus();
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
          />
          <ApprovalPicker
            mode={pickerConfig.approvalMode ?? 'off'}
            disabled={f.pickerDisabled}
            busy={configBusy}
            onSelect={(approvalMode) => void ops.updateSessionConfig({ approvalMode })}
          />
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
