'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ListChecks } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { readAgentDetail } from '@/lib/api/agent-events';
import type { AgentDetail, AgentStep } from '../../../../src/shared/contracts/remote-agent';
import { useSessionView } from './ShellContext';

type Page = { ref: string; offset: number; title: string };
const stepStatus: Record<AgentStep['status'], string> = {
  called: 'Queued', started: 'Running', waiting: 'Waiting', completed: 'Finished', failed: 'Failed', unknown: 'Unconfirmed',
};

function DetailPage({ sessionId, page, go, back }: {
  sessionId: string;
  page: Page;
  go: (next: Page) => void;
  back?: () => void;
}) {
  const [data, setData] = useState<AgentDetail | 'failed' | null>(null);
  const [attempt, retry] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    const request = new AbortController();
    void readAgentDetail(sessionId, page.ref, page.offset, request.signal).then(
      (result) => { if (!request.signal.aborted) setData(result); },
      () => { if (!request.signal.aborted) setData('failed'); },
    );
    return () => request.abort();
  }, [sessionId, page, attempt]);
  return (
    <>
      <div className="flex items-center gap-2 pr-7">
        {back && <Button variant="ghost" size="icon-sm" aria-label="Back" onClick={back}><ChevronLeft /></Button>}
        <DialogTitle tabIndex={-1} ref={heading} className="truncate outline-none">{page.title}</DialogTitle>
        <DialogDescription className="sr-only">Selected activity on your computer</DialogDescription>
      </div>
      <div className="min-h-0 min-w-0 overflow-y-auto scrollbar-thin">
        {!data ? <p role="status" className="text-muted-foreground">Loading…</p> : data === 'failed' ? (
          <div className="space-y-3">
            <p role="alert">Couldn’t load this activity. It may have changed on your computer.</p>
            <Button variant="outline" size="sm" onClick={() => { setData(null); retry((n) => n + 1); }}>Try again</Button>
          </div>
        ) : data.kind === 'text' ? (
          <pre tabIndex={0} className="whitespace-pre-wrap break-words rounded-control bg-muted p-3 font-mono text-code">{data.text}</pre>
        ) : (
          <ol className="divide-y divide-border">
            {data.steps.map((step, index) => (
              <li key={step.ref}>
                <button type="button"
                  onClick={() => go({ ref: step.ref, offset: 0, title: `${page.offset + index + 1}. ${step.name}` })}
                  className="flex w-full items-center gap-3 rounded-control px-2 py-3 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="w-5 shrink-0 text-right text-meta tabular-nums text-muted-foreground">{page.offset + index + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{step.description || step.name}</span>
                    {step.description && <span className="block truncate text-meta text-muted-foreground">{step.name}</span>}
                  </span>
                  <span className={step.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>{stepStatus[step.status]}</span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
      {data && data !== 'failed' && data.next !== undefined && (
        <Button variant="outline" size="sm" className="justify-self-end" onClick={() => go({ ...page, offset: data.next! })}>
          Next page <ChevronRight aria-hidden />
        </Button>
      )}
    </>
  );
}

/** Mount the reader only after an explicit click. Escape returns focus to the same disclosure. */
export function AgentDetailButton({ sessionId, target, label, title }: {
  sessionId: string;
  target: string;
  label: string;
  title: string;
}) {
  const [pages, setPages] = useState<Page[]>([]);
  const page = pages.at(-1);
  return (
    <Dialog open={!!page} onOpenChange={(open) => setPages(open ? [{ ref: target, offset: 0, title }] : [])}>
      <DialogTrigger asChild>
        <button type="button" className="inline-flex min-h-8 items-center gap-1.5 rounded-control text-ui font-medium text-brand-text hover:underline focus-visible:ring-2 focus-visible:ring-ring">
          {label}
        </button>
      </DialogTrigger>
      {page && (
        <DialogContent className="max-h-[80dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
          <DetailPage key={pages.length} sessionId={sessionId} page={page}
            go={(next) => setPages((stack) => [...stack, next])}
            back={pages.length > 1 ? () => setPages((stack) => stack.slice(0, -1)) : undefined} />
        </DialogContent>
      )}
    </Dialog>
  );
}

export function RemoteActivity({ emptyText }: { emptyText?: string }) {
  const activity = useSessionView((v) => v.agent?.activity);
  const sessionId = useSessionView((v) => v.sessionId);
  if (!activity) return null;
  const { steps, completed, failed, running, background, pending } = activity;
  const facts = [
    completed ? `${completed} ${completed === 1 ? 'tool' : 'tools'} finished` : null,
    failed ? `${failed} failed` : null,
    running ? `${running} running` : null,
    background ? `${background} in background` : null,
    pending > 1 ? `${pending} decisions waiting` : null,
  ].filter(Boolean);
  if (!facts.length && !steps) return emptyText ?? null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-ui text-muted-foreground">
      {facts.length > 0 && <span className="inline-flex items-center gap-1.5"><ListChecks className="h-4 w-4 shrink-0" aria-hidden />{facts.join(' · ')}</span>}
      {steps && <AgentDetailButton key={steps} sessionId={sessionId} target={steps} label="View activity" title="Tool activity" />}
    </div>
  );
}
