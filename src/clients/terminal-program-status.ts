import { writeSync } from 'node:fs';
import { reduceWireEvent } from '../protocol/reducer.js';
import type { WireEvent, WireSnapshot } from '../protocol/wire.js';
import { createProgramStatusReporter } from '../shared/utils/output/program-status.js';

/** A CLI-owned OSC reporter. Feed it the attached session's folded state, including replacement snapshots. */
export function createTerminalProgramStatus(supported: Promise<boolean>, terminalFd: number) {
  const reporter = createProgramStatusReporter(supported, (data) => void writeSync(terminalFd, data), 'term2');
  let previous: 'idle' | 'working' | 'permission' | 'question' | 'error' | undefined;
  return {
    ...reporter,
    observe(snapshot: WireSnapshot): void {
      const turnId = snapshot.activeTurnId;
      const waits = turnId ? snapshot.pendingInteractions.filter((item) => !item.taskId && item.turnId === turnId) : [];
      const state = waits.some((item) => item.kind === 'approval')
        ? 'permission'
        : waits.length || (turnId && snapshot.pendingBudgets?.some((item) => item.turnId === turnId))
        ? 'question'
        : turnId
        ? 'working'
        : snapshot.terminal?.outcome === 'failed'
        ? 'error'
        : 'idle';
      if (state === previous) return;
      previous = state;
      if (state === 'permission' || state === 'question') reporter.report('blocked', state);
      else reporter.report(state);
    },
  };
}

/** For clients without a full fold: publish the attach state, then fold only status-bearing frames. */
export function observeProgramStatusEvents(initial: WireSnapshot, observe: (snapshot: WireSnapshot) => void) {
  let snapshot = initial;
  observe(snapshot);
  return (event: WireEvent): void => {
    switch (event.type) {
      case 'snapshot':
      case 'turn_started':
      case 'turn_ended':
      case 'interaction_opened':
      case 'interaction_resolved':
      case 'budget_opened':
      case 'budget_closed':
      case 'session_rotated':
        snapshot = reduceWireEvent(snapshot, event);
        observe(snapshot);
    }
  };
}
