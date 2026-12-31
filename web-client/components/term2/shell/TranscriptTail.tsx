'use client';

import { useEffect, useState } from 'react';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { Button } from '@/components/ui/button';
import { shellSandboxMachineFact } from '../../../lib/term2/shell-sandbox-notice';
import { currentTag } from '../../../lib/term2/shell-machine';
import { canSubmitSessionMessage } from '../../../lib/term2/shell/open-session';
import { InteractionPanel } from '../InteractionPanel';
import { UserBubble } from '../MessageActions';
import { NativeEvidence } from '../NativeEvidence';
import { SessionConfig } from '../SessionConfig';
import { formatTokensPerSecond } from '../../../../src/shared/utils/streaming/streaming-speed-tracker';
import { useAssistantDesk, useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';
import { useLiveStreamingSpeed } from './useLiveStreamingSpeed';

/** A local receipt for Send, not a turn. The stream renders the actual message as soon as it arrives. */
export function FirstMessagePreview() {
  const message = useShellState((s) => s.firstSend?.message);
  const pending = useChatFacts((f) => f.firstSendPending);
  if (!pending || !message) return null;
  const content = message.attachments
    ? [...message.attachments, ...(message.text ? [{ type: 'text', text: message.text }] : [])]
    : undefined;
  return (
    <div className="flex flex-col items-end">
      <UserBubble text={message.text} content={content} />
    </div>
  );
}

/**
 * The live status line under the last turn, like the TUI's working line: `Thinking… 12s`. While a turn runs it
 * always has text, so status changes swap words in a fixed slot instead of making the line come and go.
 */
export function LiveStatusLine() {
  const assistant = useAssistantDesk();
  const hasStreamingTurn = useChatFacts((f) => f.hasStreamingTurn);
  const liveStatus = useChatFacts((f) => f.liveStatus);
  const firstSendPending = useChatFacts((f) => f.firstSendPending);
  const interactionPending = useChatFacts((f) => f.interactionPending);
  const runningTurnId = useSessionView((v) => v.session?.activeTurnId);
  const runningTurnStartedAt = useChatFacts((f) => f.runningTurnStartedAt);
  const sessionId = useChatFacts((f) => f.sessionId);
  const liveTps = useLiveStreamingSpeed();
  const unconfirmed = useShellState((s) => s.firstSend?.uncertain && !s.sending ? s.firstSend.message : null);
  const remote = useShellState((s) => s.remote);
  const canSubmit = useSessionView((v) => canSubmitSessionMessage(v.status) && !v.pendingInteraction);
  const { dispatch, composer } = useShell();
  const turnEnded = remote && canSubmit && unconfirmed?.delivery === 'steer' && unconfirmed.expectedSteerTurnId !== runningTurnId;
  if (firstSendPending && unconfirmed) return (
    <div className="flex flex-wrap items-center gap-2 text-ui text-muted-foreground">
      <span role="status">{turnEnded ? 'The turn ended. Check the chat before sending again.' : 'Message delivery not confirmed.'}</span>
      {!turnEnded && (
        <Button variant="outline" size="sm" disabled={remote && !canSubmit}
          onClick={() => dispatch({ type: 'RETRY_FIRST_SEND' })}>Retry delivery</Button>
      )}
      {remote && (
        <Button variant="ghost" size="sm" onClick={() => {
          dispatch({ type: 'RETURN_TO_DRAFT' });
          requestAnimationFrame(() => composer.current?.focus());
        }}>Return to draft</Button>
      )}
    </div>
  );
  // A new chat's first send owns the line until its turn streams, so Enter is answered at once.
  // The desk keeps tool names and model details in Work, not in the conversation.
  const status = assistant
    ? hasStreamingTurn ? 'Working…' : firstSendPending ? 'Sending…' : null
    : liveStatus ?? (firstSendPending ? 'Starting chat…' : null);
  // Turn ids are per chat (`turn-1` repeats in every new chat), so the chat id is part of the identity.
  const turnKey = runningTurnId ? `${sessionId ?? ''}:${runningTurnId}` : null;
  const startedAtMs = runningTurnStartedAt ? Date.parse(runningTurnStartedAt) : Number.NaN;
  // While a prompt is pending the card below is the status; a second line would repeat it.
  // The 1-line slot (16px gap + 24px height) matches the reply action bar, so turn completion doesn't bounce the transcript.
  if (!((hasStreamingTurn || status) && !interactionPending)) return null;
  return (
    <p role="status" className={`flex min-w-0 h-6 items-center gap-2.5 text-ui ${status ? '' : 'invisible'}`}>
      {status && (
        <>
          <span
            aria-hidden
            className="t2-heartbeat h-2 w-2 shrink-0 rounded-full bg-brand ring-2 ring-ring"
          />
          <span className="t2-shimmer truncate">{status}</span>
          {!assistant && liveTps != null && liveTps > 0 && (
            <span className="shrink-0 tabular-nums text-muted-foreground">{formatTokensPerSecond(liveTps)}</span>
          )}
          {turnKey && Number.isFinite(startedAtMs) && <TurnElapsed key={turnKey} startedAt={startedAtMs} />}
        </>
      )}
    </p>
  );
}

/** A silent handoff or worker wakeup isn't an unanswered user request. */
export function AssistantNoReply() {
  const shell = useShell();
  const unanswered = useSessionView((v) => {
    const last = v.turns.at(-1);
    return last?.status === 'completed' && !!last.userText && !last.rolloverBrief && !last.text.trim() &&
      !last.backgroundProgress && !v.session?.activeTurnId && !v.pendingInteraction &&
      (!v.agent || (v.agent.activity.turnId === last.turnId && !v.agent.activity.background));
  });
  const pending = useChatFacts((f) => f.firstSendPending);
  const disabled = useChatFacts((f) => f.composerDisabled);
  const hasDraft = useShellState((s) => !!s.composer.input);
  if (!unanswered || pending) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-ui text-muted-foreground">
      <span role="status">The Assistant finished without a reply.</span>
      <Button type="button" variant="outline" size="sm" disabled={disabled || hasDraft}
        onClick={() => shell.composer.current?.setText('Please answer my last message without repeating any work already done.')}>
        Draft a retry
      </Button>
    </div>
  );
}

/** Seconds since the server-reported start of the running turn, ticked locally. */
function TurnElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return (
    <span className="shrink-0 tabular-nums text-muted-foreground">
      {Math.max(0, Math.floor((now - startedAt) / 1000))}s
    </span>
  );
}

/** An approval or question waiting for the user, a live AI safety review, or a budget pause. */
export function PendingInteraction() {
  const shell = useShell();
  const pendingInteraction = useSessionView((v) => v.pendingInteraction);
  const agent = useSessionView((v) => v.agent);
  const reviewing = useSessionView((v) => v.session?.reviewingApprovals);
  const pendingBudgets = useSessionView((v) => v.session?.pendingBudgets);
  const aborting = useChatFacts((f) => f.aborting);
  const sandboxNotice = useStoreSelector(shell.data.settings, (s) => s.data?.shellSandboxNotice);
  const canTakeOver = useStoreSelector(
    shell.data.settings,
    (s) => s.data?.capabilities?.approvalReviewTakeover !== false,
  );
  if (pendingInteraction?.state === 'pending')
    return (
      <div id="term2-pending-interaction" className="scroll-mt-4">
        <InteractionPanel
          key={`${pendingInteraction.interaction.interactionId}:${
            pendingInteraction.interaction.revision
          }:${pendingInteraction.interaction.askUser?.currentQuestionIndex ?? 0}`}
          interaction={pendingInteraction.interaction}
          subagent={pendingInteraction.subagent}
          shellSandboxNotice={shellSandboxMachineFact(sandboxNotice) ?? undefined}
          onResolve={shell.session.resolveInteraction}
          disabled={aborting}
        />
      </div>
    );
  if (pendingInteraction?.state === 'recovered')
    return (
      <InteractionPanel
        key={`${pendingInteraction.interaction.interactionId}:${pendingInteraction.interaction.revision}:recovered`}
        interaction={pendingInteraction.interaction}
        recovered
        onResolve={shell.session.resolveInteraction}
      />
    );
  if (pendingInteraction?.state === 'unavailable') {
    if (agent) return (
      <div id="term2-pending-interaction" role="alert" className="rounded-card border border-warning-border bg-warning-subtle p-4 text-ui">
        <p className="font-medium">Review this request on your computer</p>
        <p className="mt-1">Term2 is waiting. The full request can’t be shown safely here.</p>
      </div>
    );
    const budget = pendingBudgets?.find((entry) => entry.requestId === pendingInteraction.requestId);
    if (budget) {
      return (
        <div
          id="term2-pending-interaction"
          role="region"
          aria-label="Run budget paused"
          className="scroll-mt-4 rounded-card border border-warning-border bg-warning-subtle p-4 text-ui"
        >
          <p className="font-medium text-foreground">Run budget paused</p>
          <p className="mt-1 text-meta text-foreground">
            {budget.evidence.type === 'tool_stall'
              ? `Repeated tool calls detected (${budget.evidence.toolName}).`
              : `Run budget limit reached (${budget.evidence.stage}).`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={aborting}
              onClick={() =>
                void shell.session.resolveInteraction({ interactionId: budget.requestId, revision: 1, answer: 'approve' })
              }
              className="rounded-control bg-foreground px-3 py-1.5 text-meta font-medium text-background hover:opacity-90 disabled:opacity-50"
            >
              Extend budget
            </button>
            <button
              type="button"
              disabled={aborting}
              onClick={() =>
                void shell.session.resolveInteraction({ interactionId: budget.requestId, revision: 1, answer: 'reject' })
              }
              className="rounded-control border px-3 py-1.5 text-meta font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              Stop
            </button>
          </div>
        </div>
      );
    }
  }
  const activeReview = reviewing?.[0];
  if (activeReview) {
    return (
      <div
        role="status"
        aria-label="Safety review in progress"
        className="flex items-center justify-between gap-3 rounded-card border bg-muted px-3.5 py-2.5 text-meta text-muted-foreground"
      >
        <span className="min-w-0 truncate">
          AI reviewer is checking <span className="font-medium text-foreground">{activeReview.toolName}</span>…
        </span>
        {canTakeOver && (
          <button
            type="button"
            disabled={aborting}
            onClick={() =>
              void shell.session.resolveInteraction({
                interactionId: activeReview.requestId,
                revision: 1,
                answer: 'take_over_review',
              })
            }
            className="shrink-0 rounded-control border bg-background px-2.5 py-1 text-meta font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            Decide myself
          </button>
        )}
      </div>
    );
  }
  return null;
}

/** With diagnostics on: the open chat's config and the raw session state. */
export function DiagnosticsDetails() {
  const shell = useShell();
  const { localControlEnabled } = useShellEnv();
  const showDiagnostics = useStoreSelector(shell.prefs, (p) => p.showDiagnostics);
  const sessionId = useChatFacts((f) => f.sessionId);
  const sessionConfig = useChatFacts((f) => f.sessionConfig);
  const settings = useStoreSelector(shell.data.settings, (s) => s.data);
  const view = useSessionView((v) => v);
  if (!(showDiagnostics && sessionId && (view.turns.length > 0 || Boolean(view.error)))) return null;
  return (
    <details className="pt-2 text-meta text-muted-foreground">
      <summary className="cursor-pointer hover:text-foreground">
        Diagnostics &amp; raw session state
      </summary>
      <div className="mt-2 space-y-2 text-muted-foreground">
        {localControlEnabled && (
          <SessionConfig
            key={sessionId}
            config={sessionConfig}
            onDiscovered={(config) =>
              shell.dispatch({ type: 'CONFIG_LOADED', tag: currentTag(shell.store.get()), config })
            }
            settings={settings}
            sessionId={sessionId}
            onCreateNewSession={() => void shell.ops.createNewChat()}
          />
        )}
        <NativeEvidence view={view} frames={shell.session.frames()} />
      </div>
    </details>
  );
}
