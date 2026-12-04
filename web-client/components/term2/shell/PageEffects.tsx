'use client';

import { useEffect, useRef } from 'react';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { startAnimationHeartbeat } from '../../../lib/term2/animationHeartbeat';
import type { Term2TurnView } from '../../../lib/term2/types';
import { useChatFacts, useSessionView, useShell, useShellEnv } from './ShellContext';

const MAX_REPLY_PREVIEW = 180;

function replyPreview(turn: Term2TurnView): string {
  const finalText = turn.items?.findLast((item) => item.kind === 'text' && !item.draft && item.text.trim());
  const text = (finalText?.kind === 'text' ? finalText.text : turn.text).replace(/\s+/gu, ' ').trim();
  if (!text) return 'Open Term2 to see the result.';
  const characters = Array.from(text);
  return characters.length <= MAX_REPLY_PREVIEW
    ? text
    : `${characters.slice(0, MAX_REPLY_PREVIEW - 1).join('').trimEnd()}…`;
}

/** Renders nothing. What the page does to the browser around it: tab title, notifications, animation, shortcuts. */
export function PageEffects() {
  const shell = useShell();
  const { settingsOpen } = useShellEnv();
  const interactionPending = useChatFacts((f) => f.interactionPending);
  const hasStreamingTurn = useChatFacts((f) => f.hasStreamingTurn);
  const hasLiveAnimation = useChatFacts((f) => f.hasLiveAnimation);
  const sessionId = useSessionView((v) => v.sessionId);
  const status = useSessionView((v) => v.status);
  const lastTurnId = useSessionView((v) => v.turns.at(-1)?.turnId);
  const lastTurnStatus = useSessionView((v) => v.turns.at(-1)?.status);
  const notificationsEnabled = useStoreSelector(shell.prefs, (p) => p.notificationsEnabled);

  // Browser tab title badge & optional background notifications.
  const previous = useRef({ sessionId, status, lastTurnId, lastTurnStatus });
  useEffect(() => {
    if (interactionPending) {
      document.title = 'Approval needed · term2';
    } else if (hasStreamingTurn) {
      document.title = 'Working… · term2';
    } else {
      document.title = 'term2';
    }
    const prev = previous.current;
    previous.current = { sessionId, status, lastTurnId, lastTurnStatus };
    if (
      notificationsEnabled &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      document.hidden
    ) {
      if (interactionPending && (prev.sessionId !== sessionId || prev.status !== 'awaiting_interaction')) {
        new Notification('Term2 needs your approval', { body: 'A tool action is waiting for your decision.' });
      } else if (
        prev.sessionId === sessionId &&
        prev.lastTurnId === lastTurnId &&
        (prev.lastTurnStatus === 'streaming' || prev.lastTurnStatus === 'pending') &&
        lastTurnStatus === 'completed'
      ) {
        const turn = shell.session.view.get().turns.at(-1);
        if (turn?.turnId === lastTurnId && turn?.status === 'completed') {
          new Notification('Term2 finished replying', { body: replyPreview(turn) });
        }
      }
    }
  }, [interactionPending, hasStreamingTurn, status, sessionId, lastTurnId, lastTurnStatus, notificationsEnabled, shell]);

  // Pause CSS animations when the tab is hidden or the window loses focus so
  // backgrounded and unfocused visible windows avoid compositor/GPU wakeups.
  useEffect(() => {
    const syncVisibilityAndFocus = () => {
      document.documentElement.dataset.pageHidden = document.hidden ? 'true' : 'false';
      document.documentElement.dataset.windowBlurred = document.hasFocus() ? 'false' : 'true';
    };
    const onBlur = () => {
      document.documentElement.dataset.windowBlurred = 'true';
    };
    const onFocus = () => {
      document.documentElement.dataset.windowBlurred = 'false';
    };
    syncVisibilityAndFocus();
    document.addEventListener('visibilitychange', syncVisibilityAndFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibilityAndFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      delete document.documentElement.dataset.pageHidden;
      delete document.documentElement.dataset.windowBlurred;
    };
  }, []);

  // Drive duty-cycled smooth WAAPI breathing only while live indicators exist.
  useEffect(() => {
    if (!hasLiveAnimation) return;
    return startAnimationHeartbeat();
  }, [hasLiveAnimation]);

  // Global Cmd/Ctrl+K quick palette shortcut. The settings page uses it for its search box. It sits above the
  // composer because it calls preventDefault on the welcome screen too, where no composer is mounted.
  useEffect(() => {
    if (settingsOpen) return;
    const onGlobalKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"]'))
      ) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (!event.repeat) shell.composer.current?.togglePalette();
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [settingsOpen, shell]);

  return null;
}
