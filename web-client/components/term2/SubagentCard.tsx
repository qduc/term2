'use client';
import { Bot, ChevronRight } from 'lucide-react';
import type { SubagentCard as Term2SubagentCardModel } from '../../lib/term2/types';
import { Markdown } from './Markdown';
import { ToolGroup } from './ToolGroup';

export function SubagentCard({ card }: { card: Term2SubagentCardModel }) {
  return (
    <article
      className="rounded-card border border-border bg-card p-3 text-ui"
      aria-label={`Subagent ${card.role} ${card.status}`}
    >
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-control bg-brand-subtle text-brand-text">
          <Bot
            aria-hidden
            className={`h-3.5 w-3.5 ${card.status === 'running' ? 't2-heartbeat' : ''}`}
          />
        </span>
        <strong className="min-w-0 flex-1 truncate font-medium">{card.name || card.role}</strong>
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-meta text-muted-foreground">
          {card.status}
          {card.async ? ' · async' : ''}
        </span>
      </div>
      {card.task && (
        <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-ui text-muted-foreground">{card.task}</p>
      )}
      {card.progressText && card.status === 'running' && (
        <p className="mt-1 whitespace-pre-wrap text-meta text-muted-foreground">{card.progressText}</p>
      )}
      {card.commands.length > 0 && (
        <div className="mt-2">
          <ToolGroup commands={card.commands} />
        </div>
      )}
      {card.toolsUsed && card.toolsUsed.length > 0 && (
        <p className="mt-1 text-meta text-muted-foreground">
          {card.toolsUsed.map((tool) => `${tool.toolName} ×${tool.count}`).join(', ')}
        </p>
      )}
      {card.finalText && (
        <details className="group/result mt-2 text-meta">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden className="h-3 w-3 transition-transform group-open/result:rotate-90" />
            Result
          </summary>
          <Markdown text={card.finalText} className="mt-1 !text-meta" />
        </details>
      )}
      {card.error && <p className="mt-1 text-meta text-destructive">{card.error}</p>}
    </article>
  );
}
