'use client';

import { useAssistantDesk } from './ShellContext';
import { Check, ChevronRight, Copy, History } from 'lucide-react';
import { Fragment, memo, useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { userRequest } from '../../../../src/shared/types/user-turn';
import { TurnRecovery } from './TurnRecovery';
import { AgentDetailButton } from './RemoteActivity';
import { shallowEqual } from '../../../lib/term2/store';
import type { Term2CompletionNotice, Term2TurnView } from '../../../lib/term2/types';
import { RetryReply, UserMessage } from '../MessageActions';
import { CompletionNoticeCard, TurnTimeline, turnEndsWithToolGroup, turnStartsWithToolGroup } from '../TurnTimeline';
import { useChatFacts, useSessionView, useShell, useShellState } from './ShellContext';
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
  const sessionId = useSessionView((v) => v.sessionId);
  const displayMode = useStoreSelector(shell.prefs, (p) => p.displayMode);
  const assistant = useAssistantDesk();
  const hasSnapshot = useSessionView((v) => v.session !== undefined);
  const turns = useSessionView((v) => v.turns);
  const agent = useSessionView((v) => v.agent);
  const tailCompletions = useSessionView((v) => v.session?.tailCompletionNotices);
  const rolledOver = useSessionView((v) => v.session?.rolledOver === true);
  const deferredPreviousSegmentCount = useSessionView((v) => v.session?.deferredPreviousSegmentCount ?? 0);
  const previousSegments = useSessionView((v) =>
    (v.session?.deferredPreviousSegmentCount ?? 0) > 0 ? undefined : v.session?.previousSegments,
  );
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
      {agent?.earlier && (
        <p className="text-center text-meta text-muted-foreground">Showing recent messages. Full history is on your computer.</p>
      )}
      {rolledOver && (deferredPreviousSegmentCount > 0 || previousSegments?.some((segment) => segment.length > 0)) && (
        <button
          type="button"
          aria-expanded={showEarlier}
          onClick={() => {
            const next = !showEarlier;
            setShowEarlier(next);
            if (next && deferredPreviousSegmentCount > 0) void shell.session.loadHistory();
          }}
          className="-ml-2 flex min-h-7 w-fit items-center gap-2 rounded-control px-2 py-1 text-ui text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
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
                displayMode={displayMode}
                messagesOnly={assistant}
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
        const earlierSteps = agent && agent.activity.turnId !== turn.turnId
          ? agent.messages.find((row) => row.turnId === turn.turnId && row.steps)?.steps
          : undefined;
        return (
          <Fragment key={turn.turnId}>
            {!assistant && aboveTurnCompletions?.map((notice) => (
              <CompletionNoticeCard key={notice.id} notice={notice} />
            ))}
            <TranscriptTurn
              turn={turn}
              displayMode={displayMode}
              messagesOnly={assistant}
              laterTurns={turns.length - 1 - turnIndex}
              readOnly={!!agent}
              isLast={turnIndex === turns.length - 1}
              copiedUser={copiedTurn === `${turn.turnId}:user`}
              copiedReply={copiedTurn === turn.turnId}
              copyTurn={copyTurn}
              leadingCompletions={inlineLeadingCompletions}
              trailingCompletions={trailingCompletions}
              followedByBackgroundWakeup={followedByBackgroundWakeup}
            />
            {agent?.messages.map((row) => row.turnId === turn.turnId && row.more ? (
              <AgentDetailButton key={row.more} sessionId={sessionId} target={row.more}
                label={row.role === 'user' ? 'Read full message' : 'Read full answer'}
                title={row.role === 'user' ? 'Your message' : 'Answer'} />
            ) : null)}
            {earlierSteps && <AgentDetailButton sessionId={sessionId} target={earlierSteps}
              label="View earlier activity" title="Tool activity" />}
          </Fragment>
        );
      })}
      {!assistant && !lastFoldedTail &&
        tailCompletions?.map((notice) => <CompletionNoticeCard key={notice.id} notice={notice} />)}
    </>
  );
}

function RolloverSeparator() {
  return (
    <div
      role="separator"
      aria-label="Continued in a fresh context"
      className="flex items-center gap-3 py-1 text-meta text-muted-foreground"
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
      <summary className="-ml-2 flex min-h-7 w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-control px-2 py-1 text-ui text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&::-webkit-details-marker]:hidden">
        <History aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.75} />
        <span>Handoff from the previous context</span>
        <ChevronRight
          aria-hidden
          className="h-3.5 w-3.5 shrink-0 transition-transform duration-200 group-open/brief:rotate-90"
        />
      </summary>
      <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words pl-6 text-meta text-muted-foreground">
        {text}
      </pre>
    </details>
  );
}

const TranscriptTurn = memo(function TranscriptTurn({
  turn,
  displayMode,
  messagesOnly,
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
  displayMode: 'concise' | 'standard';
  messagesOnly: boolean;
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
  const historyCut = () => {
    const view = shell.session.view.get();
    return `${view.sessionId}:through:${view.lastAppliedSequence}`;
  };
  const commandDisabled = useChatFacts((facts) => facts.commandDisabled) || readOnly;
  // What this turn reads of the chat's own intent; it goes when the page shows something else.
  const local = useShellState(
    (s) => ({
      retryError: s.retryError?.turnId === turn.turnId ? s.retryError.message : null,
      retryDraft: s.retryDraft?.turnId === turn.turnId ? s.retryDraft : null,
    }),
    shallowEqual,
  );
  const { retryDraft } = local;
  const foldLeadingCompletions = Boolean(leadingCompletions?.length && turnStartsWithToolGroup(turn, displayMode));

  const interrupted = turn.status === 'failed' || turn.status === 'aborted';
  // Only the host transcript confirms delivery. The optimistic send preview and queue do not.
  const receivedId = messagesOnly && isLast && turn.status !== 'rejected' && turn.status !== 'pending'
    ? turn.items?.findLast(item => item.kind === 'user')?.id ?? turn.userMessageId
    : undefined;
  const floatingReplyActions = turn.backgroundProgress || followedByBackgroundWakeup;
  const replyActions =
    turn.text && turn.status !== 'streaming' ? (
      <div
        className={
          turn.backgroundProgress
            ? 'pointer-events-none absolute right-0 top-full z-10 mt-0.5 rounded-control bg-background opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:hidden'
            : followedByBackgroundWakeup
            ? 'pointer-events-none absolute left-0 top-full z-10 -ml-1.5 mt-0.5 flex items-center gap-1 rounded-control bg-card px-0.5 text-muted-foreground opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
            : '-ml-1.5 flex items-center gap-1 text-muted-foreground opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'
        }
      >
        <Button
          type="button"
          aria-label="Copy reply"
          title="Copy reply"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          onClick={() => {
            const messages = messagesOnly && turn.items?.flatMap(item => item.kind === 'text' ? [item.text] : []);
            copyTurn(turn.turnId, messages && messages.length ? messages.join('\n\n') : turn.text);
          }}
        >
          {copiedReply ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
        {!readOnly && !(isLast && interrupted) && !turn.backgroundProgress && turn.userText ? (
          <RetryReply
            turnId={turn.turnId}
            userText={turn.userText}
            disabled={commandDisabled}
            laterTurns={laterTurns}
            onResend={ops.retryReply}
            historyCut={historyCut}
          />
        ) : null}
        {!messagesOnly && !turn.backgroundProgress && turn.usage?.totalTokens ? (
          <span className="text-meta tabular-nums">{turn.usage.totalTokens.toLocaleString()} tokens</span>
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
          readOnly={readOnly}
          received={!!receivedId && receivedId === turn.userMessageId}
          laterTurns={laterTurns}
          onResend={ops.resendFromTurn}
          historyCut={historyCut}
        />
      )}
      <div className="relative min-w-0">
        <div className="min-w-0 space-y-4">
          {!messagesOnly && !foldLeadingCompletions && leadingCompletions?.map((notice) => (
            <CompletionNoticeCard key={notice.id} notice={notice} />
          ))}
          <TurnTimeline
            messagesOnly={messagesOnly}
            receivedId={receivedId}
            turn={turn}
            displayMode={displayMode}
            leadingCompletions={foldLeadingCompletions ? leadingCompletions : undefined}
            trailingCompletions={trailingCompletions}
          />
          {(interrupted || turn.status === 'rejected' || turn.status === 'unknown') && (
            <TurnRecovery turn={turn} current={isLast && !readOnly} />
          )}
          {!floatingReplyActions && replyActions}
          {local.retryError !== null && (
            <p role="alert" className="text-meta text-destructive">
              {local.retryError}
            </p>
          )}
          {retryDraft && turn.userText && (
            <div className="space-y-2 text-ui text-muted-foreground">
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
