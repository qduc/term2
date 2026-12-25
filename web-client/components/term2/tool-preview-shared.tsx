'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { highlightCode } from './tool-formats';

export function SmallCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : 'Copy'}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
          })
          .catch(() => undefined);
      }}
      className="inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-meta text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {copied ? <Check className="h-3 w-3 text-brand" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

export function DiffBlock({ lines }: { lines: Array<{ kind: '+' | '-' | 'hunk' | ' '; text: string }> }) {
  return (
    <pre className="max-h-72 overflow-auto rounded-card border border-border bg-card py-1.5 font-mono text-meta">
      {lines.map((line, index) => (
        <div
          key={index}
          className={`flex ${
            line.kind === '+'
              ? 'bg-success-subtle text-success'
              : line.kind === '-'
              ? 'bg-destructive-subtle text-destructive'
              : line.kind === 'hunk'
              ? 'bg-muted text-muted-foreground'
              : 'text-muted-foreground'
          }`}
        >
          <span aria-hidden className="w-7 shrink-0 select-none text-center opacity-60">
            {line.kind === ' ' || line.kind === 'hunk' ? '' : line.kind}
          </span>
          <span className="whitespace-pre pr-3">{line.text}</span>
        </div>
      ))}
    </pre>
  );
}

export function ParamChip({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-control border border-border bg-card px-2 py-0.5 text-meta">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono text-foreground">{value}</span>
    </span>
  );
}

export function ChipRow({ chips }: { chips: Array<{ label: string; value: string }> }) {
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((chip) => (
        <ParamChip key={chip.label} label={chip.label} value={chip.value} />
      ))}
    </div>
  );
}

export function HeroText({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
  const html = useMemo(() => highlightCode(code, language), [code, language]);
  return (
    <div className="overflow-hidden rounded-card border border-border bg-muted">
      <div className="flex items-center justify-end border-b border-border px-3 py-1">
        <SmallCopyButton text={code} />
      </div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-meta text-foreground">
        {html ? <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}
      </pre>
    </div>
  );
}

export function formatKeyLabel(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Clean, human-readable Web UI view of tool input arguments.
 * Used both inside expanded tool cards and in tool approval prompts.
 */
