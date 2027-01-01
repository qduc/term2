'use client';

import { StatusBanner } from '../StatusBanner';
import { ChatDock } from './ChatDock';
import { ChatHeaderRegion } from './ChatHeaderRegion';
import { RunningTasksIndicator } from './RunningTasksIndicator';
import { RemoteConnection } from './RemoteConnection';
import { EmptyChatCard, GoalBanner, ModelBlockedCard, SessionNotices } from './ChatNotices';
import { useAssistantDesk, TranscriptViewProvider, useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';
import { AssistantNoReply, DiagnosticsDetails, FirstMessagePreview, LiveStatusLine, PendingInteraction } from './TranscriptTail';
import { TranscriptPin, useTranscriptScroll } from './TranscriptScroll';
import { TranscriptTurns } from './TranscriptTurns';
import { RemoteActivity } from './RemoteActivity';
import { WelcomeChecklist } from './WelcomeChecklist';

/** The chat column: header, status banner, the scrolling transcript and the dock with the message box. */
export function ChatColumn() {
  const shell = useShell();
  const assistant = useAssistantDesk();
  const { settingsOpen } = useShellEnv();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  const sessionId = useChatFacts((f) => f.sessionId);
  const parent = useChatFacts((f) => f.sessionConfig?.editedFrom);
  const hasConversation = useChatFacts((f) => Boolean(f.sessionId || f.firstSendPending));
  const isEmptyDraft = useChatFacts((f) => f.isDraft && !f.firstSendPending);
  const pageError = useShellState((s) => s.pageError);
  const status = useSessionView((v) => v.status);
  const viewError = useSessionView((v) => v.error);
  const hasSnapshot = useSessionView((v) => v.session !== undefined);
  const reloadRequired = useSessionView((v) => v.reloadRequired);
  const previousView = sessionId && !hasSnapshot && status !== 'closed' && !reloadRequired
    ? shell.session.previousView : null;
  const { scrollRef, lastScrollTopRef, holdReadingPositionRef, userScrollAtRef, onScroll, noteUserScroll, scrollToLatest } =
    useTranscriptScroll();

  return (
    // Hidden, not unmounted, while settings is open so the chat keeps its draft and running stream.
    <div
      className={`flex min-w-0 flex-1 flex-col lg:py-2 lg:pr-2 ${assistant || sidebarOpen === false ? 'lg:pl-2' : ''} ${
        settingsOpen ? 'hidden!' : ''
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card lg:rounded-card lg:border lg:border-border">
        <ChatHeaderRegion />
        <RemoteConnection />
        <section
          aria-label={hasConversation ? 'Conversation' : isEmptyDraft ? 'New chat draft' : 'Chat setup'}
          role={hasConversation ? 'log' : undefined}
          aria-live={hasConversation ? 'polite' : undefined}
          className={`relative flex min-h-0 flex-1 flex-col ${
            isEmptyDraft
              ? 'overflow-y-auto pt-[var(--draft-top-space)] [--composer-popover-room:calc(var(--draft-top-space)+4rem)] [--draft-top-space:clamp(1.5rem,23vh,12rem)]'
              : ''
          }`}
        >
          {(sessionId || pageError) && (
            <StatusBanner
              status={status}
              error={pageError ?? viewError}
              wrap={assistant && isEmptyDraft && !!pageError}
              onRetry={() => {
                if (shell.store.get().pageError) void shell.ops.reloadLists();
                else void shell.session.refresh();
              }}
            />
          )}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            onWheel={noteUserScroll}
            onTouchMove={noteUserScroll}
            onKeyDown={noteUserScroll}
            onPointerDown={noteUserScroll}
            onPointerMove={(event) => {
              if (event.buttons) noteUserScroll();
            }}
            className={
              isEmptyDraft
                ? 'shrink-0 px-3 sm:px-6'
                : `flex-1 overflow-y-auto px-4 pt-6 scrollbar-thin [scrollbar-gutter:stable] sm:px-6 ${
                    hasConversation ? 'pb-2' : 'pb-12'
                  }`
            }
          >
            <div className="mx-auto w-full max-w-[46rem] space-y-6">
              {parent && (
                <p className="text-center text-meta text-muted-foreground">
                  Edited from{' '}
                  <a href={`?term2=1&agentSession=${encodeURIComponent(parent)}`} className="text-brand-text hover:underline"
                    onClick={(event) => {
                      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      shell.ops.selectChat(parent);
                    }}>
                    Original conversation
                  </a>
                </p>
              )}
              {!assistant && <WelcomeChecklist />}
              <GoalBanner />
              <ModelBlockedCard />
              {!previousView && (!sessionId || hasSnapshot) && <EmptyChatCard />}
              {previousView ? (
                <div inert aria-label="Previous conversation while the selected chat loads">
                  <TranscriptViewProvider value={previousView}>
                    <TranscriptTurns scrollRef={scrollRef} lastScrollTopRef={lastScrollTopRef} />
                  </TranscriptViewProvider>
                </div>
              ) : <TranscriptTurns scrollRef={scrollRef} lastScrollTopRef={lastScrollTopRef} />}
              <FirstMessagePreview />
              <SessionNotices />
              <div className="-mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 empty:hidden">
                <LiveStatusLine />
                {assistant && <AssistantNoReply />}
                {!assistant && <><RemoteActivity /><RunningTasksIndicator /></>}
              </div>
              <PendingInteraction />
              <DiagnosticsDetails />
              <div data-transcript-spacer aria-hidden="true" />
            </div>
          </div>
          <TranscriptPin
            scrollRef={scrollRef}
            lastScrollTopRef={lastScrollTopRef}
            holdReadingPositionRef={holdReadingPositionRef}
            userScrollAtRef={userScrollAtRef}
          />
          <ChatDock isEmptyDraft={isEmptyDraft} scrollToLatest={scrollToLatest} />
        </section>
      </div>
    </div>
  );
}
