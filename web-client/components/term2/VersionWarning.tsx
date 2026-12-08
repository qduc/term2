'use client';

import { X } from 'lucide-react';
import { useState } from 'react';

export function VersionWarning({ uiVersion, daemonVersion }: { uiVersion: string; daemonVersion: string }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <div className="flex items-center justify-between gap-3 bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <div role="status">
        <strong>Version mismatch:</strong> Web UI {uiVersion}, daemon {daemonVersion}. You can keep working. When you’re
        ready, run <code>term2 daemon stop</code> and relaunch <code>term2-web</code>.
      </div>
      <button
        type="button"
        aria-label="Dismiss version warning"
        onClick={() => setDismissed(true)}
        className="grid size-7 shrink-0 place-items-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
      >
        <X aria-hidden className="size-4" />
      </button>
    </div>
  );
}
