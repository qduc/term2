'use client';

import { useAssistantDesk } from './ShellContext';
import { Target } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { shallowEqual } from '../../../lib/term2/store';
import { NoticeLine } from '../TurnTimeline';
import { useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';
import { FolderSwitcher } from './FolderSwitcher';

const STARTER_PROMPTS = [
  { label: 'Explore this folder', prompt: 'What files are in this folder?' },
  { label: 'Summarize the project', prompt: 'Summarize how this project is organized' },
  { label: 'Find TODOs', prompt: 'Find any TODOs or potential issues here' },
];

/** Runtime notices with no transcript position; anchored ones render inside their turn (present.ts placeNotices). */
export function SessionNotices() {
  const notices = useSessionView((v) => v.session?.notices);
  const hasStreamingTurn = useChatFacts((f) => f.hasStreamingTurn);
  const visible = (notices ?? []).filter((n) => {
    const msg = n.message.trim();
    if (!msg) return false;
    if (hasStreamingTurn && n.kind === 'context_compaction' && /compacting/iu.test(msg)) return false;
    return true;
  });
  if (visible.length === 0) return null;
  return (
    <div role="status" aria-label="Session notices" className="space-y-1.5">
      {visible.map((notice, index) => (
        <NoticeLine key={`${notice.kind}:${index}:${notice.message}`} text={notice.message} />
      ))}
    </div>
  );
}

/** The session's active goal and any proposed goal, with interactive actions when supported. */
export function GoalBanner() {
  const shell = useShell();
  const sessionId = useChatFacts((f) => f.sessionId);
  const activeGoal = useSessionView((v) => v.session?.goal);
  const goalProposal = useSessionView((v) => v.session?.goalProposal);
  const activeVerification = useSessionView((v) => v.session?.verification);
  const canWrite = useStoreSelector(shell.data.settings, (s) => s.data?.capabilities?.goalsWrite !== false);
  if (!sessionId || (!activeGoal && !goalProposal)) return null;
  return (
    <div className="space-y-2">
      {activeGoal && (
        <Notice tone="info" icon={<Target className="text-brand-text" />}>
          <div className="text-meta">
            <p className="font-semibold text-brand-text">
              Goal{typeof activeGoal.status === 'string' ? ` · ${activeGoal.status}` : ''}
            </p>
            <p className="mt-0.5 text-foreground">{activeGoal.text}</p>
            {activeVerification && (
              <p className="mt-1 text-meta text-muted-foreground">
                Verification: {String(activeVerification.status ?? 'recorded')}
              </p>
            )}
            {canWrite && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {activeGoal.status === 'active' && (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void shell.session.setGoal({ action: 'achieved' })}
                    >
                      Mark achieved
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void shell.session.setGoal({ action: 'abandon' })}
                    >
                      Abandon
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => void shell.session.setGoal({ action: 'clear' })}
                >
                  Clear
                </Button>
              </div>
            )}
          </div>
        </Notice>
      )}
      {goalProposal && (
        <div className="flex items-start gap-2.5 rounded-card border border-border bg-muted px-4 py-3 text-meta">
          <Target className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-foreground">Suggested goal</p>
            <p className="mt-0.5 text-muted-foreground">{goalProposal.text}</p>
            {canWrite && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void shell.session.setGoal({ action: 'accept_proposal' })}
                >
                  Accept goal
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The chosen model cannot reply (no connection, unlisted, disabled), or a model must be chosen first. */
export function ModelBlockedCard() {
  const shell = useShell();
  const { ops } = shell;
  const f = useChatFacts(
    (facts) => ({
      modelBlocked: facts.modelBlocked,
      needsModelChoice: facts.needsModelChoice,
      hasAnyConfiguredProvider: facts.hasAnyConfiguredProvider,
      missingCredential: facts.missingCredential,
      pickerWarning: facts.pickerWarning,
    }),
    shallowEqual,
  );
  const { localControlEnabled } = useShellEnv();
  const settingsLoaded = useStoreSelector(shell.data.settings, (s) => Boolean(s.data));
  if (!(f.modelBlocked || (f.needsModelChoice && settingsLoaded))) return null;
  return (
    <Notice tone="warning" className="p-4">
      <h2 className="font-semibold">
        {f.needsModelChoice
          ? f.hasAnyConfiguredProvider
            ? 'Choose a model to send'
            : 'Connect an AI service to send'
          : f.missingCredential
          ? 'Connect an AI service to send'
          : 'This model isn’t ready to reply'}
      </h2>
      <p className="mt-1">{f.pickerWarning} {f.hasAnyConfiguredProvider ? 'Select a model in the message box.' : 'You can keep drafting your message.'}</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        {f.hasAnyConfiguredProvider && (
          <Button type="button" size="sm" onClick={() => shell.composer.current?.openModelPicker()}>Choose model</Button>
        )}
        {localControlEnabled && (
          <Button type="button" onClick={ops.openProviderSetup} variant="outline" size="sm">
            {f.hasAnyConfiguredProvider ? 'Open provider settings' : 'Connect an AI service'}
          </Button>
        )}
      </div>
    </Notice>
  );
}

/** A saved chat with no turns yet; unsent drafts put prompts next to the composer instead. */
export function EmptyChatCard() {
  const sessionId = useChatFacts((f) => f.sessionId);
  const folderName = useChatFacts((f) => f.selectedWorkspaceInfo.displayName);
  const noTurns = useSessionView((v) => v.turns.length === 0);
  const firstSendPending = useChatFacts((f) => f.firstSendPending);
  const assistant = useAssistantDesk();
  if (firstSendPending || !sessionId || !noTurns) return null;
  if (assistant) return <><DraftIntro /><StarterPrompts quiet /></>;
  return (
    <div className="rounded-card border border-border bg-muted p-5">
      <h2 className="text-body font-semibold text-foreground">
        What would you like help with in {folderName || 'this folder'}?
      </h2>
      <p className="mt-1 text-meta text-muted-foreground">
        Click a suggestion to add it to your message, type <code className="font-mono">@</code> to mention
        a file, or paste an image.
      </p>
      <div className="mt-3">
        <StarterPrompts />
      </div>
    </div>
  );
}

const ASSISTANT_PROMPTS = [
  { label: 'Review priorities', prompt: 'Review my open commitments. What needs my attention first?' },
  { label: 'Check on work', prompt: 'Check on delegated work and flag blockers or decisions for me.' },
  { label: 'Plan a project', prompt: 'Help me plan the next steps for ' },
];

export function DraftIntro() {
  if (useAssistantDesk()) return (
    <div className="mx-auto mb-6 max-w-lg text-center">
      <h2 className="text-2xl font-semibold tracking-tight">What should I take care of?</h2>
      <p className="mt-2 text-ui text-muted-foreground">I’ll coordinate the work and bring decisions back to you.</p>
    </div>
  );
  return (
    <div className="mx-auto mb-5 max-w-[46rem] text-center">
      <h2 className="text-title font-semibold">What would you like to work on?</h2>
      <div className="mt-1 text-ui text-muted-foreground">
        <FolderSwitcher />
      </div>
    </div>
  );
}

export function StarterPrompts({ quiet = false }: { quiet?: boolean }) {
  const shell = useShell();
  const composerDisabled = useChatFacts((f) => f.composerDisabled);
  const hasText = useShellState((s) => Boolean(s.composer.input.trim()));
  return (
    <div className={`flex flex-wrap gap-1.5 ${quiet ? 'justify-center' : ''}`}>
      {(useAssistantDesk() ? ASSISTANT_PROMPTS : STARTER_PROMPTS).map(({ label, prompt }) => (
        <Button
          key={prompt}
          type="button"
          disabled={composerDisabled || hasText}
          onClick={() => shell.composer.current?.setText(prompt)}
          variant={quiet ? 'ghost' : 'outline'}
          size="sm"
          className={quiet ? 'text-muted-foreground' : 'rounded-full'}
        >
          {quiet ? label : prompt}
        </Button>
      ))}
    </div>
  );
}
