'use client';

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
      className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
        needsYouCount > 0
          ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200'
          : 'border-black/[0.08] text-zinc-700 hover:bg-black/[0.04] dark:border-white/10 dark:text-zinc-200 dark:hover:bg-white/[0.06]'
      }`}
    >
      <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${needsYouCount ? 'bg-amber-500' : 'bg-teal-500'}`} />
      {needsYouCount ? `${needsYouCount} needs you` : `${runningCount} running`}
    </button>
  );
}
