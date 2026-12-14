'use client';

import { X } from 'lucide-react';
import { useState } from 'react';
import { Notice } from '@/components/ui/notice';

export function VersionWarning({ uiVersion, daemonVersion }: { uiVersion: string; daemonVersion: string }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <Notice
      tone="warning"
      action={
        <button
          type="button"
          aria-label="Dismiss version warning"
          onClick={() => setDismissed(true)}
          className="grid size-7 shrink-0 place-items-center rounded-control hover:bg-accent"
        >
          <X aria-hidden className="size-4" />
        </button>
      }
    >
      <div role="status">
        <strong>Version mismatch:</strong> Web UI {uiVersion}, daemon {daemonVersion}. You can keep working. When you’re
        ready, run <code>term2 daemon stop</code> and relaunch <code>term2-web</code>.
      </div>
    </Notice>
  );
}
