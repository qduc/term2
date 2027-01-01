'use client';
import { CircleAlert, RotateCw } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import type { Term2ConnectionStatus } from '../../lib/term2/types';

/** Healthy states stay announced to assistive tech but are not drawn. */
const QUIET: ReadonlySet<Term2ConnectionStatus> = new Set(['idle', 'connected', 'running', 'awaiting_interaction', 'closed']);
const BUSY: ReadonlySet<Term2ConnectionStatus> = new Set(['hydrating', 'connecting', 'reconnecting', 'aborting']);

export function StatusBanner({
  status,
  error,
  onRetry,
  wrap = false,
}: {
  status: Term2ConnectionStatus;
  error: string | null;
  onRetry?: () => void;
  wrap?: boolean;
}) {
  const label =
    error ||
    ({
      idle: 'Choose a workspace and session',
      hydrating: 'Loading session…',
      connecting: 'Connecting…',
      connected: 'Connected',
      running: 'Running',
      awaiting_interaction: 'Waiting for your response',
      aborting: 'Stopping turn…',
      interrupted: 'Session interrupted',
      closed: 'Session closed',
      reconnecting: 'Reconnecting…',
      error: 'Unable to load session',
    }[status] ??
      'Ready');
  const attention = ['error', 'interrupted'].includes(status) || !!error;
  const quiet = !attention && QUIET.has(status);
  const showRetry = onRetry && (attention || status === 'reconnecting');
  return (
    <div className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center px-3">
      <div
        role="status"
        className={
          quiet
            ? 'sr-only'
            : `t2-enter pointer-events-auto ${attention ? '' : '[animation-delay:700ms]'} flex max-w-full items-center gap-2 border pl-3 text-ui ${wrap ? 'rounded-control py-2' : 'rounded-full py-1'} ${
                showRetry ? 'pr-1' : 'pr-3'
              } ${
                attention
                  ? 'border-destructive-border bg-destructive-subtle text-destructive'
                  : 'border-border bg-card text-muted-foreground'
              }`
        }
      >
        {!quiet &&
          (attention ? (
            <CircleAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />
          ) : BUSY.has(status) ? (
            <Spinner className="h-3.5 w-3.5 shrink-0" />
          ) : null)}
        <span className={wrap ? 'min-w-0 break-words' : 'truncate'}>{label}</span>
        {showRetry && (
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-meta font-medium hover:bg-accent"
            onClick={onRetry}
          >
            <RotateCw aria-hidden className="h-3 w-3" />
            Reload
          </button>
        )}
      </div>
    </div>
  );
}
