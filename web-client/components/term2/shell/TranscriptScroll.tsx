'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useChatFacts, useSessionView, useShell, useShellEnv, useShellState } from './ShellContext';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const NEAR_BOTTOM_PX = 80;
const READER_SCROLL_WINDOW_MS = 500;

export type TranscriptPosition = {
  scrollRef: RefObject<HTMLDivElement | null>;
  lastScrollTopRef: RefObject<number>;
};

type ScrollRefs = TranscriptPosition & {
  holdReadingPositionRef: RefObject<boolean>;
  userScrollAtRef: RefObject<number>;
};

function distanceFromBottom(el: HTMLDivElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function useTranscriptScroll() {
  const { dispatch } = useShell();
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  const holdReadingPositionRef = useRef(false);
  const userScrollAtRef = useRef(-Infinity);
  const noteUserScroll = useCallback(() => {
    userScrollAtRef.current = performance.now();
  }, []);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0) return;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const movedByReader = performance.now() - userScrollAtRef.current < READER_SCROLL_WINDOW_MS;
    const distance = distanceFromBottom(el);
    if (movedByReader && el.scrollTop !== prevTop) {
      // Only reaching the actual bottom resumes following. The larger threshold is for the dock.
      holdReadingPositionRef.current = distance > 1;
    }
    const nearBottom = distance < NEAR_BOTTOM_PX;
    if (holdReadingPositionRef.current || nearBottom) {
      dispatch({ type: 'SCROLLED', pinned: nearBottom });
    }
  }, [dispatch]);
  const scrollToLatest = useCallback(() => {
    holdReadingPositionRef.current = false;
    dispatch({ type: 'SCROLLED', pinned: true });
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [dispatch]);
  return { scrollRef, lastScrollTopRef, holdReadingPositionRef, userScrollAtRef, onScroll, noteUserScroll, scrollToLatest };
}

/** Keep the same turn in view when older history is inserted above it. */
export function usePrependTranscript({ scrollRef, lastScrollTopRef }: TranscriptPosition) {
  const { dispatch } = useShell();
  const pending = useRef<{ anchor: HTMLElement; top: number } | null>(null);
  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    const saved = pending.current;
    pending.current = null;
    if (!el || !saved || !el.contains(saved.anchor)) return;
    el.scrollTop += saved.anchor.getBoundingClientRect().top - saved.top;
    lastScrollTopRef.current = el.scrollTop;
    // The reveal button is gone; resume keyboard navigation at the old boundary.
    saved.anchor.focus({ preventScroll: true });
  });
  return (firstTurnId: string) => {
    const anchor = scrollRef.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(firstTurnId)}"]`);
    if (anchor) pending.current = { anchor, top: anchor.getBoundingClientRect().top };
    dispatch({ type: 'SCROLLED', pinned: false });
  };
}

/** Position a new exchange once; only follow growth when the reader has chosen the bottom. */
export function TranscriptPin({ scrollRef, lastScrollTopRef, holdReadingPositionRef, userScrollAtRef }: ScrollRefs) {
  const { dispatch, store } = useShell();
  const { settingsOpen } = useShellEnv();
  const pinned = useShellState((s) => s.pinned);
  const sessionId = useSessionView((v) => v.sessionId);
  const hasSnapshot = useSessionView((v) => v.session !== undefined);
  const turns = useSessionView((v) => v.turns);
  const pendingInteraction = useSessionView((v) => v.pendingInteraction);
  const liveStatus = useChatFacts((f) => f.liveStatus);
  const previousRef = useRef<{ sessionId: string; turnId: string | null; hasSnapshot: boolean } | null>(null);
  const anchorTurnRef = useRef<string | null>(null);
  const wasHiddenRef = useRef(false);

  const updateSpace = useCallback((el: HTMLDivElement) => {
    const spacer = el.querySelector<HTMLElement>('[data-transcript-spacer]');
    if (!spacer) return;
    const turnId = anchorTurnRef.current;
    const anchor = turnId ? el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(turnId)}"]`) : null;
    let height = 0;
    if (anchor) {
      const style = getComputedStyle(el);
      const available = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const used = spacer.getBoundingClientRect().top - anchor.getBoundingClientRect().top;
      height = Math.max(0, Math.round(available - used));
    }
    if (spacer.style.height === `${height}px`) return;
    spacer.style.height = `${height}px`;
    // A shrinking status row can clamp scrollTop before the spacer replaces its height.
    // Recover the held offset after resizing the spacer, unless the reader is moving it.
    if (
      holdReadingPositionRef.current &&
      performance.now() - userScrollAtRef.current >= READER_SCROLL_WINDOW_MS &&
      el.scrollTop < lastScrollTopRef.current
    ) {
      el.scrollTop = lastScrollTopRef.current;
    }
  }, [holdReadingPositionRef, lastScrollTopRef, userScrollAtRef]);

  const syncAfterGrowth = useCallback((el: HTMLDivElement) => {
    if (holdReadingPositionRef.current) {
      // The dock needs to know whether there is more below, without moving the reader there.
      dispatch({ type: 'SCROLLED', pinned: distanceFromBottom(el) < NEAR_BOTTOM_PX });
    } else if (store.get().pinned) {
      el.scrollTop = el.scrollHeight;
    }
  }, [dispatch, store, holdReadingPositionRef]);

  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    const latest = turns.at(-1);
    const previous = previousRef.current;
    const turnId = latest?.turnId ?? null;
    const turnChanged = previous?.sessionId !== sessionId || previous.turnId !== turnId;
    // The first snapshot may already contain a running turn; that is not a new send in this view.
    const newTurn =
      previous?.sessionId === sessionId &&
      previous.hasSnapshot &&
      turnChanged &&
      latest &&
      // A background wake-up turn has no user message of its own; it is not a send to anchor on (#597).
      latest.userText !== undefined &&
      (latest.status === 'streaming' || latest.status === 'pending');
    // A background wake-up turn has no user message, so it neither starts nor clears an exchange's room.
    if (previous?.sessionId !== sessionId) holdReadingPositionRef.current = false;
    if (newTurn) {
      anchorTurnRef.current = turnId;
      holdReadingPositionRef.current = true;
    } else if (turnChanged && (previous?.sessionId !== sessionId || latest?.userText !== undefined)) {
      anchorTurnRef.current = null;
    }
    previousRef.current = { sessionId, turnId, hasSnapshot };
    const wasHidden = wasHiddenRef.current;
    wasHiddenRef.current = settingsOpen;
    if (!el || settingsOpen || !el.clientHeight) return;
    updateSpace(el);
    if (wasHidden) {
      el.scrollTop = lastScrollTopRef.current;
    } else if (newTurn && latest) {
      const article = el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(latest.turnId)}"]`);
      if (article) {
        el.scrollTop += article.getBoundingClientRect().top - el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).paddingTop);
      }
    }
    // Restore the saved offset on return from Settings before following again.
    if (!wasHidden) syncAfterGrowth(el);
    lastScrollTopRef.current = el.scrollTop;
  }, [turns, pendingInteraction, liveStatus, pinned, sessionId, hasSnapshot, settingsOpen, scrollRef, lastScrollTopRef, holdReadingPositionRef, updateSpace, syncAfterGrowth]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (!el.clientHeight) return;
      updateSpace(el);
      syncAfterGrowth(el);
      lastScrollTopRef.current = el.scrollTop;
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef, updateSpace, lastScrollTopRef, syncAfterGrowth]);
  return null;
}
