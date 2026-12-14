'use client';

import { memo, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/common';
import { Check, Copy } from 'lucide-react';
import { parseLocalFileLink, sessionFileRawUrl } from '../../lib/term2/file-links';
import { useFilePreview, type FilePreviewContextValue } from './FilePreview';
import type { RevealFade } from './useSmoothText';

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : label}
      className="inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-meta text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => undefined);
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? 'Copied' : label}
    </button>
  );
}

function highlight(code: string, language: string | undefined): string | null {
  try {
    if (language && hljs.getLanguage(language)) return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    // Without a fence language, guess only for blocks big enough to be worth it.
    if (code.length > 40) return hljs.highlightAuto(code).value;
  } catch {
    // Fall through to plain text.
  }
  return null;
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
  const html = useMemo(() => highlight(code, language), [code, language]);
  return (
    <div className="my-4 overflow-hidden rounded-card border border-border bg-muted">
      <div className="flex items-center justify-between py-1 pl-4 pr-1.5">
        <span className="font-mono text-meta text-muted-foreground">{language || 'text'}</span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <pre className="overflow-x-auto px-4 pb-3.5 pt-0.5 text-ui">
        {html ? (
          <code className="hljs md-code block" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code className="md-code block">{code}</code>
        )}
      </pre>
    </div>
  );
}

function urlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  return defaultUrlTransform(url);
}

const baseComponents: Components = {
  // Block code arrives as <pre><code class="language-x">; the pre is replaced
  // wholesale so highlighting and the header live in one component.
  pre({ children }) {
    const child = Array.isArray(children) ? children[0] : children;
    const props = (child as { props?: { className?: string; children?: ReactNode } } | undefined)?.props;
    const language = /language-([\w+-]+)/.exec(props?.className ?? '')?.[1];
    const code = String(props?.children ?? '').replace(/\n$/, '');
    return <CodeBlock code={code} language={language} />;
  },
  code({ className, children }) {
    return (
      <code
        className={`rounded-control border border-border bg-muted px-1 py-px font-mono text-code ${className ?? ''}`}
      >
        {children}
      </code>
    );
  },
  table({ children }) {
    return (
      <div className="my-4 overflow-x-auto rounded-card border border-border">
        <table className="w-full border-collapse text-ui">{children}</table>
      </div>
    );
  },
  th({ children }) {
    return (
      <th className="border-b border-border bg-muted px-3 py-2 text-left font-medium text-muted-foreground">
        {children}
      </th>
    );
  },
  td({ children }) {
    return <td className="border-t border-border px-3 py-2">{children}</td>;
  },
  h1: ({ children }) => <h1 className="md-h1 mb-3 mt-6 text-title font-semibold first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="md-h2 mb-2 mt-6 text-body font-semibold first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="md-h3 mb-1.5 mt-5 text-body font-semibold first:mt-0">{children}</h3>,
  p: ({ children }) => <p className="md-p my-3 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-3 list-disc space-y-1.5 pl-6 marker:text-muted-foreground">{children}</ul>,
  ol: ({ children }) => <ol className="my-3 list-decimal space-y-1.5 pl-6 marker:text-muted-foreground">{children}</ol>,
  blockquote: ({ children }) => (
    <blockquote className="my-4 border-l-2 border-brand-border pl-4 text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-6 border-border" />,
};

const LINK_CLASS =
  'md-link font-medium text-brand-text underline decoration-brand-text underline-offset-4 hover:decoration-brand-text';

function buildComponents(filePreview: FilePreviewContextValue | null): Components {
  return {
    ...baseComponents,
    a({ href, children }) {
      const local = filePreview?.sessionId ? parseLocalFileLink(href) : null;
      if (local && filePreview?.sessionId) {
        const rawHref = sessionFileRawUrl(filePreview.sessionId, local.path);
        return (
          <a
            href={rawHref}
            target="_blank"
            rel="noopener noreferrer"
            className={LINK_CLASS}
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
                event.preventDefault();
                filePreview.openFile(local);
              }
            }}
          >
            {children}
          </a>
        );
      }
      const isHash = typeof href === 'string' && href.trim().startsWith('#');
      return (
        <a
          href={href}
          target={isHash ? undefined : '_blank'}
          rel={isHash ? undefined : 'noopener noreferrer'}
          className={LINK_CLASS}
        >
          {children}
        </a>
      );
    },
    img({ src, alt }) {
      const srcString = typeof src === 'string' ? src : undefined;
      const local = filePreview?.sessionId ? parseLocalFileLink(srcString) : null;
      if (local && filePreview?.sessionId) {
        const rawSrc = sessionFileRawUrl(filePreview.sessionId, local.path);
        return (
          <img
            src={rawSrc}
            alt={alt ?? ''}
            onClick={() => filePreview.openFile(local)}
            className="my-3 max-h-96 max-w-full cursor-zoom-in rounded-card border border-border object-contain"
          />
        );
      }
      return <img src={srcString} alt={alt ?? ''} className="my-3 max-h-96 max-w-full rounded-card object-contain" />;
    },
  };
}

const remarkPlugins = [remarkGfm];

/** The slice of the HTML syntax tree the fade plugin touches. */
type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/**
 * Wraps the newest characters of a streaming reply in fading spans. Each run of characters that
 * appeared together gets one span whose animation is backdated to when it appeared, so a re-render,
 * or markdown closing around it (`**bold**`), continues the fade instead of restarting it. Source
 * offsets map to text offsets one to one except inside escapes, where a fade may start a character
 * early or late. Code is left alone: fading tokens inside highlighted code reads as noise.
 */
function rehypeRevealFade(fade: RevealFade) {
  const split = (node: HastNode): HastNode[] | null => {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined || to <= fade.start) return null;
    const out: HastNode[] = [];
    const value = node.value ?? '';
    const at = (offset: number) => Math.max(0, Math.min(value.length, offset - from));
    let cursor = at(fade.start);
    if (cursor > 0) out.push({ type: 'text', value: value.slice(0, cursor) });
    for (const batch of fade.batches) {
      const end = at(batch.end);
      if (end <= cursor) continue;
      out.push({
        type: 'element',
        tagName: 'span',
        properties: { className: ['t2-fade'], style: `animation-delay:-${Math.round(fade.now - batch.at)}ms` },
        children: [{ type: 'text', value: value.slice(cursor, end) }],
      });
      cursor = end;
    }
    if (cursor < value.length) out.push({ type: 'text', value: value.slice(cursor) });
    return out;
  };
  const walk = (node: HastNode) => {
    if (!node.children) return;
    if (node.tagName === 'code' || node.tagName === 'pre') return;
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text') return split(child) ?? [child];
      walk(child);
      return [child];
    });
  };
  return () => (tree: HastNode) => walk(tree);
}

/**
 * Renders agent text as GitHub-flavoured markdown. Raw HTML is not enabled
 * (react-markdown ignores it by default), so model output cannot inject markup.
 * Memoised on the text so earlier turns do not re-parse while the latest streams.
 * `fade`, given only while a reply streams, fades in its newest characters.
 */
export const Markdown = memo(function Markdown({
  text,
  className,
  fade,
  replyStart,
}: {
  text: string;
  className?: string;
  fade?: RevealFade | null;
  replyStart?: boolean;
}) {
  const filePreview = useFilePreview();
  const components = useMemo(() => buildComponents(filePreview), [filePreview]);
  const rehypePlugins = useMemo(() => (fade ? [rehypeRevealFade(fade)] : []), [fade]);
  return (
    <div
      data-reply-start={replyStart || undefined}
      className={`md-content text-body text-foreground ${className ?? ''}`}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export { CopyButton as Term2CopyButton };
