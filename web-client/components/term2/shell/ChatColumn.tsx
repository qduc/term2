'use client';

import { StatusBanner } from '../StatusBanner';
import { ChatDock } from './ChatDock';
import { ChatHeaderRegion } from './ChatHeaderRegion';
import { RunningTasksIndicator } from './RunningTasksIndicator';
import { EmptyChatCard, GoalBanner, ModelBlockedCard, SessionNotices } from './ChatNotices';
import { TranscriptViewProvider, useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';
import { DiagnosticsDetails, FirstMessagePreview, LiveStatusLine, PendingInteraction } from './TranscriptTail';
import { TranscriptPin, useTranscriptScroll } from './TranscriptScroll';
import { TranscriptTurns } from './TranscriptTurns';
import { WelcomeChecklist } from './WelcomeChecklist';

/** The chat column: header, status banner, the scrolling transcript and the dock with the message box. */
export function ChatColumn() {
  const shell = useShell();
  const { settingsOpen } = useShellEnv();
  const sidebarOpen = useShellState((s) => s.panels.sidebar);
  const sessionId = useChatFacts((f) => f.sessionId);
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
      className={`flex min-w-0 flex-1 flex-col lg:py-2 lg:pr-2 ${sidebarOpen === false ? 'lg:pl-2' : ''} ${
        settingsOpen ? 'hidden!' : ''
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white dark:bg-zinc-900 lg:rounded-2xl lg:border lg:border-black/[0.06] lg:shadow-[0_1px_3px_rgba(0,0,0,0.04)] lg:dark:border-white/[0.06]">
        <ChatHeaderRegion />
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
              <WelcomeChecklist />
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
                <RunningTasksIndicator />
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
