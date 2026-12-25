'use client';

import { useState } from 'react';
import { Archive } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { formatTokensPerSecond } from '../../../src/shared/utils/streaming/streaming-speed-tracker';
import { summarizeReceiptCosts } from '../../lib/term2/receipt-cost';
import type {
  ModelSummary,
  SessionConfigRecord,
  SessionQuota,
  SubscriptionQuotaWindow,
  Term2SessionView,
} from '../../lib/term2/types';

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** "3:40 PM" today, else "Thu 3:40 PM". */
function formatReset(resetAt: number): string {
  const date = new Date(resetAt * 1000);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

const QUOTA_WINDOWS = [
  { key: 'fiveHour', label: '5-hour limit' },
  { key: 'weekly', label: 'Weekly limit' },
] as const;
const WARN_AT_PERCENT = 80;

function liveWindows(quota: SessionQuota | null) {
  const now = Date.now() / 1000;
  return QUOTA_WINDOWS.flatMap(({ key, label }) => {
    const window: SubscriptionQuotaWindow | null = quota?.windows[key] ?? null;
    return window && window.resetAt > now ? [{ key, label, ...window }] : [];
  });
}

type GaugeMetric = { key: string; label: string; ratio: number };

function percentLabel(metric: GaugeMetric): string {
  return `${metric.label} ${Math.round(metric.ratio * 100)}%`;
}

function isWarning(metric: GaugeMetric): boolean {
  return metric.ratio * 100 >= WARN_AT_PERCENT;
}

function UsageRing({ ratio }: { ratio: number }) {
  const fill = Math.max(0, Math.min(1, ratio));
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray={`${fill * 37.7} 37.7`} />
    </svg>
  );
}

export function UsagePopover({
  view,
  config,
  models,
  canCompact,
  onCompact,
}: {
  view: Term2SessionView;
  config: SessionConfigRecord | null;
  models: ModelSummary[];
  canCompact: boolean;
  onCompact: () => void;
}) {
  const [open, setOpen] = useState(false);

  // The session's own totals and the latest request's input (context fill), not sums of per-reply counts.
  const sessionUsage = view.session?.usage;
  const lastTurnInput = view.session?.lastUsage?.inputTokens ?? 0;
  // The last completed request's measured decode speed, as the TUI status bar shows it.
  const lastSpeed = view.session?.lastUsage ? view.session.lastSpeed : null;
  const totalInput = sessionUsage?.inputTokens ?? 0;
  const totalOutput = sessionUsage?.outputTokens ?? 0;
  const totalCached = sessionUsage?.cachedInputTokens ?? 0;
  const totalTokens = totalInput + totalOutput;

  const modelMeta = config ? models.find((m) => m.provider === config.providerId && m.id === config.modelId) : undefined;
  const contextWindow = modelMeta?.contextWindow;
  const contextRatio = contextWindow && lastTurnInput > 0 ? Math.min(1, lastTurnInput / contextWindow) : null;
  const receiptSummary = summarizeReceiptCosts(view.session?.requestCosts);
  const hasCost = Boolean(receiptSummary && receiptSummary.pricedRequests > 0);
  const knownUsd = hasCost && receiptSummary ? receiptSummary.knownUsdMicros / 1_000_000 : null;

  // Subscription allowance arrives on the direct-wire-v2 stream (snapshot + live codex_quota frames).
  const quota = view.session?.quota ?? null;
  const windows = liveWindows(quota);
  const subscription = quota?.subscription === true;
  const contextNearLimit = contextRatio !== null && contextRatio * 100 >= WARN_AT_PERCENT;
  const fiveHour = windows.find((window) => window.key === 'fiveHour');
  const weekly = windows.find((window) => window.key === 'weekly');

  // The trigger shows one gauge: whichever known metric is fullest, so a limit near its end is never hidden.
  // The others slide out to its left on hover or keyboard focus.
  const metrics: GaugeMetric[] = [
    ...(contextRatio !== null ? [{ key: 'context', label: 'Context', ratio: contextRatio }] : []),
    ...(fiveHour ? [{ key: 'fiveHour', label: '5h', ratio: fiveHour.usedPercent / 100 }] : []),
    ...(weekly ? [{ key: 'weekly', label: '7d', ratio: weekly.usedPercent / 100 }] : []),  ];
  const primary = metrics.reduce<GaugeMetric | null>((top, metric) => (top && top.ratio >= metric.ratio ? top : metric), null);
  const others = metrics.filter((metric) => metric !== primary);
  const triggerSummary = metrics.length > 0 ? metrics.map(percentLabel).join(', ') : `${formatCompact(totalTokens)} tokens`;

  if (totalTokens === 0 && !hasCost && !contextWindow && windows.length === 0) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Usage and context details: ${triggerSummary}`}
          title="View context, plan limits, token usage, and cost"
          className="group/usage h-auto gap-0 rounded-full text-muted-foreground tabular-nums"
        >
          {others.length > 0 && (
            <span
              aria-hidden="true"
              className="grid grid-cols-[0fr] opacity-0 transition-[grid-template-columns,opacity] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-hover/usage:grid-cols-[1fr] group-hover/usage:opacity-100 group-focus-visible/usage:grid-cols-[1fr] group-focus-visible/usage:opacity-100 motion-reduce:transition-none"
            >
              <span className="flex min-w-0 items-center gap-2.5 overflow-hidden whitespace-nowrap pr-2.5">
                {others.map((metric) => (
                  <span key={metric.key} className={cn(isWarning(metric) && 'text-warning')}>
                    {percentLabel(metric)}
                  </span>
                ))}
              </span>
            </span>
          )}
          <span className={cn('flex items-center gap-1 whitespace-nowrap', primary && isWarning(primary) && 'text-warning')}>
            {primary ? (
              <>
                <UsageRing ratio={primary.ratio} />
                {percentLabel(primary)}
              </>
            ) : (
              `${formatCompact(totalTokens)} tokens`
            )}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" aria-label="Usage and context details" className="block w-72 text-meta">
          <div className="flex items-center justify-between gap-2">
            <h3 className="shrink-0 font-semibold text-foreground">Session usage</h3>
            {config && <span className="min-w-0 truncate font-mono text-meta text-muted-foreground">{config.modelId}</span>}
          </div>

          {contextWindow && (
            <div className="mt-3">
              <div className="flex justify-between text-meta text-muted-foreground">
                <span>Context window</span>
                <span className="tabular-nums">
                  {lastTurnInput > 0 ? `${formatCompact(lastTurnInput)} / ` : ''}
                  {formatCompact(contextWindow)}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-selected">
                <div
                  className={`h-full rounded-full transition-all ${
                    contextNearLimit
                      ? 'bg-warning'
                      : 'bg-brand'
                  }`}
                  style={{ width: `${Math.max(contextRatio ? 3 : 0, Math.round((contextRatio ?? 0) * 100))}%` }}
                />
              </div>
            </div>
          )}

          <dl className="mt-3 grid grid-cols-2 gap-y-1.5 text-meta">
            <dt className="text-muted-foreground">Total tokens</dt>
            <dd className="text-right font-medium tabular-nums text-foreground">
              {totalTokens.toLocaleString()}
            </dd>
            <dt className="text-muted-foreground">Input tokens</dt>
            <dd className="text-right font-medium tabular-nums text-foreground">
              {totalInput.toLocaleString()}
            </dd>
            {totalCached > 0 && (
              <>
                <dt className="text-muted-foreground">Cached input</dt>
                <dd className="text-right font-medium tabular-nums text-success">
                  {totalCached.toLocaleString()} ({totalInput > 0 ? Math.round((totalCached / totalInput) * 100) : 0}%)
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Output tokens</dt>
            <dd className="text-right font-medium tabular-nums text-foreground">
              {totalOutput.toLocaleString()}
            </dd>
            {lastSpeed && lastSpeed.tps > 0 && (
              <>
                <dt className="text-muted-foreground">Last request speed</dt>
                <dd className="text-right font-medium tabular-nums text-foreground">
                  {formatTokensPerSecond(lastSpeed.tps, lastSpeed.approximate)}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">Observed cost</dt>
            <dd className="text-right font-medium tabular-nums text-foreground">
              {knownUsd !== null ? `$${knownUsd.toFixed(4)} USD` : subscription ? 'Included in plan' : 'Unavailable'}
            </dd>
          </dl>

          {(windows.length > 0 || subscription) && (
            <div className="mt-3 border-t border-border pt-3">
              <h4 className="font-medium text-foreground">Plan usage</h4>
              {windows.length === 0 && (
                <p className="mt-1 text-muted-foreground">
                  {quota?.provider === 'codex'
                    ? 'Codex reports its limits with each response; they appear after the next one.'
                    : 'This provider does not report its plan limits to term2.'}
                </p>
              )}
              {windows.map((window) => (
                <div key={window.key} className="mt-2">
                  <div className="flex justify-between text-muted-foreground">
                    <span>{window.label}</span>
                    <span className="tabular-nums">
                      {Math.round(window.usedPercent)}% · resets {formatReset(window.resetAt)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-selected">
                    <div
                      className={`h-full rounded-full ${window.usedPercent >= WARN_AT_PERCENT ? 'bg-warning' : 'bg-brand'}`}
                      style={{ width: `${Math.max(window.usedPercent > 0 ? 3 : 0, Math.round(window.usedPercent))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {canCompact && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setOpen(false);
                onCompact();
              }}
              className="mt-3 w-full"
            >
              <Archive />
              Compact context to free space
            </Button>
          )}
      </PopoverContent>
    </Popover>
  );
}
