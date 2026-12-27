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
  const previousReasoning = useRef('');
  const previousText = useRef('');
  const turn = useRef<string | null>(null);
  const liveRate = useRef<number | null>(null);
  const toolRunning = lastTurn?.commands.some((command) => command.status === 'running' || command.status === 'pending') ?? false;
  // Reasoning can be inserted after reply text has already arrived. Track each channel separately so
  // that projection order does not look like a new stream and clear the measured rate.
  const reasoning = lastTurn ? lastTurn.reasoning : '';
  const text = lastTurn ? lastTurn.text : '';
  if (
    turn.current !== activeTurnId ||
    toolRunning ||
    !reasoning.startsWith(previousReasoning.current) ||
    !text.startsWith(previousText.current)
  ) {
    turn.current = activeTurnId;
    tracker.current.reset();
    previousReasoning.current = '';
    previousText.current = '';
    liveRate.current = null;
  }
  if (activeTurnId && !toolRunning) {
    const reasoningDelta = reasoning.slice(previousReasoning.current.length);
    const textDelta = text.slice(previousText.current.length);
    if (reasoningDelta || textDelta) {
      tracker.current.recordDelta(reasoningDelta);
      tracker.current.recordDelta(textDelta);
      liveRate.current = tracker.current.getLiveTps() ?? liveRate.current;
      previousReasoning.current = reasoning;
      previousText.current = text;
    }
  }
  return activeTurnId && !toolRunning ? liveRate.current : null;
}
