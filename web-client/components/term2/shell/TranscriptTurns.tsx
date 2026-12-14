'use client';

import { Check, ChevronRight, CircleAlert, Copy, History, RotateCcw } from 'lucide-react';
import { Fragment, memo, useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { userRequest } from '../../../../src/shared/types/user-turn';
import { openSettings } from '../../../lib/term2/navigation';
import { shallowEqual } from '../../../lib/term2/store';
import type { Term2CompletionNotice, Term2TurnView } from '../../../lib/term2/types';
import { RetryReply, UserMessage } from '../MessageActions';
import { CompletionNoticeCard, TurnTimeline, turnEndsWithToolGroup, turnStartsWithToolGroup } from '../TurnTimeline';
import { useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';
import { usePrependTranscript, type TranscriptPosition } from './TranscriptScroll';
import { currentTag } from '../../../lib/term2/shell-machine';

const RECENT_TURNS_ON_OPEN = 16;

function isBackgroundWakeupTurn(turn: Term2TurnView | undefined): boolean {
  return turn !== undefined && turn.userText === undefined && (turn.completionNoticesBefore?.length ?? 0) > 0;
}

/** Keep the visible range for this open chat, including across in-place refreshes. */
export function TranscriptTurns(position: TranscriptPosition) {
  const sessionId = useSessionView((v) => v.sessionId);
  return sessionId ? <OpenedTranscript key={sessionId} {...position} /> : null;
}

function OpenedTranscript(position: TranscriptPosition) {
  const shell = useShell();
  const displayMode = useStoreSelector(shell.prefs, (p) => p.displayMode);
  const hasSnapshot = useSessionView((v) => v.session !== undefined);
  const turns = useSessionView((v) => v.turns);
  const tailCompletions = useSessionView((v) => v.session?.tailCompletionNotices);
  const rolledOver = useSessionView((v) => v.session?.rolledOver === true);
  const previousSegments = useSessionView((v) => v.session?.previousSegments);
  // undefined: no snapshot yet; null: show everything. Capture the boundary only on the first snapshot.
  const [boundary, setBoundary] = useState<string | null | undefined>();
  if (hasSnapshot && boundary === undefined) setBoundary(turns.at(-RECENT_TURNS_ON_OPEN)?.turnId ?? null);
  const start = boundary ? Math.max(0, turns.findIndex((turn) => turn.turnId === boundary)) : 0;
  const preparePrepend = usePrependTranscript(position);
  const [showEarlier, setShowEarlier] = useState(false);
  const [copiedTurn, setCopiedTurn] = useState<string | null>(null);
  const copyTurn = useCallback((turnId: string, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedTurn(turnId);
        window.setTimeout(() => setCopiedTurn((id) => (id === turnId ? null : id)), 1500);
      })
      .catch(() => undefined);
  }, []);
  if (!hasSnapshot) return null;
  const lastTurn = turns.at(-1);
  const lastFoldedTail = Boolean(
    lastTurn && tailCompletions?.length && turnEndsWithToolGroup(lastTurn, displayMode),
  );
  return (
    <>
      {rolledOver && previousSegments?.some((segment) => segment.length > 0) && (
        <button
          type="button"
          aria-expanded={showEarlier}
          onClick={() => setShowEarlier((open) => !open)}
          className="-ml-2 flex min-h-7 w-fit items-center gap-2 rounded-lg px-2 py-1 text-sm leading-5 text-muted-foreground transition-colors hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.04]"
        >
          <History aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.75} />
          <span>{showEarlier ? 'Hide earlier context' : 'Show earlier context'}</span>
          <ChevronRight
            aria-hidden
            className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${showEarlier ? 'rotate-90' : ''}`}
          />
        </button>
      )}
      {showEarlier &&
        previousSegments?.map((segment, segmentIndex) => (
          <Fragment key={segmentIndex}>
            {segment.map((turn) => (
              <TranscriptTurn
                key={turn.turnId}
                turn={turn}
                laterTurns={0}
                isLast={false}
                readOnly
                copiedUser={copiedTurn === `${turn.turnId}:user`}
                copiedReply={copiedTurn === turn.turnId}
                copyTurn={copyTurn}
                followedByBackgroundWakeup={false}
              />
            ))}
            <RolloverSeparator />
          </Fragment>
        ))}
      {rolledOver && !showEarlier && <RolloverSeparator />}
      {start > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => {
            preparePrepend(turns[start]!.turnId);
            setBoundary(null);
          }}
        >
          Show earlier turns
        </Button>
      )}
      {turns.slice(start).map((turn, index) => {
        const turnIndex = start + index;
        // A completion grouped under a hidden preceding turn still belongs in the visible timeline.
        const prevTurn = turnIndex > start ? turns[turnIndex - 1] : undefined;
        const nextTurn = turnIndex < turns.length - 1 ? turns[turnIndex + 1] : undefined;
        const prevFoldedCompletions =
          prevTurn !== undefined &&
          Boolean(turn.completionNoticesBefore?.length) &&
          turnEndsWithToolGroup(prevTurn, displayMode);
        const leadingCompletions = !prevFoldedCompletions ? turn.completionNoticesBefore : undefined;
        const followingCompletions = nextTurn ? nextTurn.completionNoticesBefore : tailCompletions;
        const trailingCompletions =
          followingCompletions?.length && turnEndsWithToolGroup(turn, displayMode)
            ? followingCompletions
            : undefined;
        const followedByBackgroundWakeup =
          isBackgroundWakeupTurn(nextTurn) || (!nextTurn && Boolean(tailCompletions?.length) && !trailingCompletions);
        const inlineLeadingCompletions = turn.userText === undefined ? leadingCompletions : undefined;
        const aboveTurnCompletions = turn.userText !== undefined ? leadingCompletions : undefined;
        return (
          <Fragment key={turn.turnId}>
            {aboveTurnCompletions?.map((notice) => (
              <CompletionNoticeCard key={notice.id} notice={notice} />
            ))}
            <TranscriptTurn
              turn={turn}
              laterTurns={turns.length - 1 - turnIndex}
              isLast={turnIndex === turns.length - 1}
              copiedUser={copiedTurn === `${turn.turnId}:user`}
              copiedReply={copiedTurn === turn.turnId}
              copyTurn={copyTurn}
              leadingCompletions={inlineLeadingCompletions}
              trailingCompletions={trailingCompletions}
              followedByBackgroundWakeup={followedByBackgroundWakeup}
            />
          </Fragment>
        );
      })}
      {!lastFoldedTail &&
        tailCompletions?.map((notice) => <CompletionNoticeCard key={notice.id} notice={notice} />)}
    </>
  );
}

function RolloverSeparator() {
  return (
    <div
      role="separator"
      aria-label="Continued in a fresh context"
      className="flex items-center gap-3 py-1 text-xs text-muted-foreground"
    >
      <span className="h-px flex-1 bg-border" />
      <span>Continued in a fresh context</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** The handoff the harness wrote for the fresh context: one quiet row, opened only by the reader. */
function RolloverBriefCard({ text }: { text: string }) {
  return (
    <details className="group/brief" aria-label="Rollover handoff">
      <summary className="-ml-2 flex min-h-7 w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-lg px-2 py-1 text-sm leading-5 text-muted-foreground transition-colors hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.04] [&::-webkit-details-marker]:hidden">
        <History aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.75} />
        <span>Handoff from the previous context</span>
        <ChevronRight
          aria-hidden
          className="h-3.5 w-3.5 shrink-0 transition-transform duration-200 group-open/brief:rotate-90"
        />
      </summary>
      <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words pl-6 text-xs text-muted-foreground">
        {text}
      </pre>
    </details>
  );
}

const TranscriptTurn = memo(function TranscriptTurn({
  turn,
  laterTurns,
  isLast,
  readOnly = false,
  copiedUser,
  copiedReply,
  copyTurn,
  leadingCompletions,
  trailingCompletions,
  followedByBackgroundWakeup,
}: {
  turn: Term2TurnView;
  laterTurns: number;
  isLast: boolean;
  /** A turn of an earlier context: it can be read and copied, never retried or resent. */
  readOnly?: boolean;
  copiedUser: boolean;
  copiedReply: boolean;
  copyTurn: (turnId: string, text: string) => void;
  leadingCompletions?: readonly Term2CompletionNotice[];
  trailingCompletions?: readonly Term2CompletionNotice[];
  followedByBackgroundWakeup: boolean;
}) {
  const shell = useShell();
  const { ops } = shell;
  const { localControlEnabled } = useShellEnv();
  const f = useChatFacts(
    (facts) => ({
      sessionId: facts.sessionId,
      commandDisabled: facts.commandDisabled,
      sendBlocked: facts.sendBlocked,
      suggestedModel: facts.suggestedModel,
      modelBlocked: facts.modelBlocked,
      providerId: facts.providerId,
    }),
    shallowEqual,
  );
  // What this turn reads of the chat's own intent; it goes when the page shows something else.
  const local = useShellState(
    (s) => ({
      configBusy: s.configApply !== null,
      retryError: s.retryError?.turnId === turn.turnId ? s.retryError.message : null,
      retryDraft: s.retryDraft?.turnId === turn.turnId ? s.retryDraft : null,
    }),
    shallowEqual,
  );
  const displayMode = useStoreSelector(shell.prefs, (p) => p.displayMode);
  const commandDisabled = f.commandDisabled || readOnly;
  const { sendBlocked, suggestedModel, modelBlocked } = f;
  const { configBusy, retryDraft } = local;
  const foldLeadingCompletions = Boolean(leadingCompletions?.length && turnStartsWithToolGroup(turn, displayMode));

  const serviceFailure = turn.error === 'provider_error' || turn.error === 'runtime_error';
  const canRetry = isLast && !commandDisabled && !sendBlocked;
  const failureText = turn.errorMessage || (serviceFailure
    ? canRetry ? 'The AI service could not reply. Check your provider settings or click Retry to try again.'
      : 'The AI service could not reply.'
    : turn.error);

  const floatingReplyActions = turn.backgroundProgress || followedByBackgroundWakeup;
  const replyActions =
    turn.text && turn.status !== 'streaming' ? (
      <div
        className={
          turn.backgroundProgress
            ? 'pointer-events-none absolute right-0 top-full z-10 mt-0.5 rounded-md bg-background opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:hidden'
            : followedByBackgroundWakeup
            ? 'pointer-events-none absolute left-0 top-full z-10 -ml-1.5 mt-0.5 flex items-center gap-1 rounded-md bg-white/90 px-0.5 text-zinc-400 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 dark:bg-zinc-900/90'
            : '-ml-1.5 flex items-center gap-1 text-zinc-400 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'
        }
      >
        <Button
          type="button"
          aria-label="Copy reply"
          title="Copy reply"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          onClick={() => copyTurn(turn.turnId, turn.text)}
        >
          {copiedReply ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
        {!readOnly && !turn.backgroundProgress && turn.userText ? (
          <RetryReply
            turnId={turn.turnId}
            userText={turn.userText}
            disabled={commandDisabled}
            laterTurns={laterTurns}
            onResend={ops.retryReply}
          />
        ) : null}
        {!turn.backgroundProgress && turn.usage?.totalTokens ? (
          <span className="text-xs tabular-nums">{turn.usage.totalTokens.toLocaleString()} tokens</span>
        ) : null}
      </div>
    ) : null;

  return (
    <article
      data-turn-id={turn.turnId}
      data-user-turn={turn.userText !== undefined ? '' : undefined}
      tabIndex={-1}
      className={`t2-enter group space-y-5 ${followedByBackgroundWakeup ? 'mb-4!' : ''}`}
    >
      {turn.rolloverBrief && turn.userText !== undefined && <RolloverBriefCard text={turn.userText} />}
      {turn.userText !== undefined && !turn.rolloverBrief && (
        <UserMessage
          turnId={turn.turnId}
          text={turn.userText}
          content={turn.userContent}
          copied={copiedUser}
          onCopy={() => copyTurn(`${turn.turnId}:user`, userRequest(turn.userText ?? ''))}
          disabled={commandDisabled}
          laterTurns={laterTurns}
          onResend={ops.resendFromTurn}
        />
      )}
      <div className="relative min-w-0">
        <div className="min-w-0 space-y-4">
          {!foldLeadingCompletions && leadingCompletions?.map((notice) => (
            <CompletionNoticeCard key={notice.id} notice={notice} />
          ))}
          <TurnTimeline
            turn={turn}
            displayMode={displayMode}
            leadingCompletions={foldLeadingCompletions ? leadingCompletions : undefined}
            trailingCompletions={trailingCompletions}
          />
          {turn.status !== 'completed' && turn.status !== 'streaming' && turn.status !== 'pending' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.04] px-2.5 py-0.5 text-xs text-zinc-500 dark:bg-white/[0.06] dark:text-zinc-400">
                {turn.interruptedByFault
                  ? 'Interrupted by an error (reload to check saved state)'
                  : turn.status === 'aborted'
                  ? 'Stopped'
                  : `Turn ${turn.status}`}
              </span>
              {isLast &&
                (turn.status === 'failed' || turn.status === 'aborted') &&
                !turn.error &&
                !commandDisabled &&
                !sendBlocked && (
                  <Button
                    type="button"
                    onClick={() => void ops.retryLastTurn()}
                    variant="outline"
                    size="xs"
                    className="rounded-full"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Retry turn
                  </Button>
                )}
              {isLast &&
                turn.status === 'failed' &&
                !turn.error &&
                suggestedModel &&
                !modelBlocked &&
                !commandDisabled &&
                !configBusy &&
                retryDraft?.turnId !== turn.turnId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void ops.retryLastTurn(suggestedModel)}
                  >
                    Switch and retry with {suggestedModel.name ?? suggestedModel.id}
                  </Button>
                )}
            </div>
          )}
          {failureText && !isLast && (
            <p className="flex items-start gap-2 text-xs text-muted-foreground">
              <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{failureText}</span>
            </p>
          )}
          {failureText && isLast && (
            <div className="flex flex-col items-start gap-3 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
              <p className="flex min-w-0 max-w-full items-start gap-2">
                <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 break-words">{failureText}</span>
              </p>
              <div className="flex max-w-full flex-wrap items-center gap-1.5 text-foreground">
                {canRetry && (
                  <Button
                    type="button"
                    onClick={() => void ops.retryLastTurn()}
                    variant="default"
                    size="xs"
                  >
                    Retry
                  </Button>
                )}
                {turn.status === 'failed' &&
                  suggestedModel &&
                  !modelBlocked &&
                  retryDraft?.turnId !== turn.turnId &&
                  !commandDisabled &&
                  !configBusy &&
                  serviceFailure && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-6 max-w-full whitespace-normal break-words"
                      size="xs"
                      onClick={() => void ops.retryLastTurn(suggestedModel)}
                    >
                      Retry with {suggestedModel.name ?? suggestedModel.id}
                    </Button>
                  )}
                {localControlEnabled && (
                  <Button
                    type="button"
                    onClick={() => openSettings('providers', f.providerId || null)}
                    variant="ghost"
                    size="xs"
                  >
                    Settings
                  </Button>
                )}
              </div>
            </div>
          )}
          {!floatingReplyActions && replyActions}
          {local.retryError !== null && (
            <p role="alert" className="text-xs text-destructive">
              {local.retryError}
            </p>
          )}
          {retryDraft && turn.userText && (
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>
                This chat couldn’t switch models. You can copy the last prompt into a new draft without
                changing this chat.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const { provider, id: model } = retryDraft.model;
                  void ops.createNewChat();
                  shell.dispatch({ type: 'DRAFT_CONFIG_PICKED', selection: { modelSelection: { provider, model } } });
                  shell.dispatch({ type: 'COMPOSER_EDITED', patch: { input: turn.userText ?? '' } });
                  shell.dispatch({ type: 'RETRY_DRAFT', tag: currentTag(shell.store.get()), draft: null });
                }}
              >
                Open a new draft with {retryDraft.model.name ?? retryDraft.model.id}
              </Button>
            </div>
          )}
        </div>
        {floatingReplyActions && replyActions}
      </div>
    </article>
  );
});
