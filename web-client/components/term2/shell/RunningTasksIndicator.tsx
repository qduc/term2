'use client';

import { StatusDot } from '@/components/ui/status-dot';
import { useRunningTaskCounts } from './RunningTasksContext';
import { useChatFacts, useShell } from './ShellContext';

/** A task summary at the end of the transcript, with a shortcut to its details. */
export function RunningTasksIndicator() {
  const { runningCount, needsYouCount } = useRunningTaskCounts();
  const panelOpen = useChatFacts((f) => f.tasksPanelVisible);
  const shell = useShell();
  if (!runningCount) return null;
  return (
    <button
      type="button"
      onClick={() => shell.dispatch({ type: 'TASKS_PANEL_TOGGLED' })}
      aria-expanded={panelOpen}
      title={panelOpen ? 'Hide running tasks' : 'Show running tasks'}
      className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-meta font-medium transition-colors ${
        needsYouCount > 0
          ? 'border-warning-border bg-warning-subtle text-warning hover:bg-warning-subtle'
          : 'border-border text-foreground hover:bg-accent'
      }`}
    >
      {needsYouCount > 0 && <StatusDot aria-hidden tone="warning" />}
      {needsYouCount ? `${needsYouCount} needs you` : `${runningCount} running`}
    </button>
  );
}
