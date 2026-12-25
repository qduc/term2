'use client';

import { useRef } from 'react';
import { StreamingSpeedTracker } from '../../../../src/shared/utils/streaming/streaming-speed-tracker';
import { useChatFacts, useSessionView } from './ShellContext';

/**
 * The web twin of the TUI's `useLiveStreamingSpeed` (src/clients/tui/views.tsx): the decode rate measured
 * from the deltas currently on screen, while a request streams. It resets when a tool runs or the stream
 * restarts, and is gone when the turn ends, so tool latency never dilutes a request's speed.
 */
export function useLiveStreamingSpeed(): number | null {
  const activeTurnId = useSessionView((v) => v.session?.activeTurnId ?? null);
  const lastTurn = useChatFacts((f) => f.lastTurn);
  const tracker = useRef(new StreamingSpeedTracker());
  const previous = useRef('');
  const turn = useRef<string | null>(null);
  const liveRate = useRef<number | null>(null);
  const toolRunning = lastTurn?.commands.some((command) => command.status === 'running' || command.status === 'pending') ?? false;
  const text = lastTurn ? lastTurn.reasoning + lastTurn.text : '';
  if (turn.current !== activeTurnId || toolRunning || !text.startsWith(previous.current)) {
    turn.current = activeTurnId;
    tracker.current.reset();
    previous.current = '';
    liveRate.current = null;
  }
  if (activeTurnId && !toolRunning && text.length > previous.current.length) {
    tracker.current.recordDelta(text.slice(previous.current.length));
    liveRate.current = tracker.current.getLiveTps() ?? liveRate.current;
    previous.current = text;
  }
  return activeTurnId && !toolRunning ? liveRate.current : null;
}
