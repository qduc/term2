'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import hljs from 'highlight.js/lib/common';
import { Check, Copy, ExternalLink, FileCode2, FileQuestion, Image as ImageIcon, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  formatByteSize,
  languageForFilePath,
  sessionFileRawUrl,
  type ParsedLocalFileLink,
  type SessionFileContent,
} from '../../lib/term2/file-links';
import { useChatFacts, useServerData } from './shell/ShellContext';

export type FilePreviewContextValue = {
  readonly sessionId: string | null;
  openFile(target: ParsedLocalFileLink): void;
};

const FilePreviewContext = createContext<FilePreviewContextValue | null>(null);

type ActivePreview = ParsedLocalFileLink & { readonly sessionId: string };

export function useFilePreview(): FilePreviewContextValue | null {
  return useContext(FilePreviewContext);
}

export function Term2FilePreviewProvider({ children }: { children: ReactNode }) {
  const sessionId = useChatFacts((f) => f.sessionId);
  const [preview, setPreview] = useState<ActivePreview | null>(null);

  const openFile = useCallback(
    (target: ParsedLocalFileLink) => {
      if (!sessionId) return;
      setPreview({ ...target, sessionId });
    },
    [sessionId],
  );

  const close = useCallback(() => setPreview(null), []);

  // Automatically hide any preview that belonged to a previous chat.
  const active = preview && preview.sessionId === sessionId ? preview : null;

  const value = useMemo<FilePreviewContextValue>(() => ({ sessionId, openFile }), [sessionId, openFile]);

  return (
    <FilePreviewContext.Provider value={value}>
      {children}
      {active && <Term2FilePreviewDialog target={active} onClose={close} />}
    </FilePreviewContext.Provider>
  );
}

/**
 * Splits highlight.js HTML by newline while keeping open `<span>` tags balanced on each line,
 * so every line can render in its own row with line numbers and targeted line highlighting.
 */
function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split('\n');
  const result: string[] = [];
  const openTags: string[] = [];
  const tagPattern = /<\/?span(?:\s[^>]*)?>/g;

  for (const rawLine of rawLines) {
    const prefix = openTags.join('');
    let match: RegExpExecArray | null;
    tagPattern.lastIndex = 0;
    while ((match = tagPattern.exec(rawLine)) !== null) {
      const tag = match[0];
      if (tag.startsWith('</')) {
        openTags.pop();
      } else {
        openTags.push(tag);
      }
    }
    const suffix = '</span>'.repeat(openTags.length);
    result.push(prefix + rawLine + suffix);
  }
  return result;
}

function highlightCodeLines(code: string, language: string | undefined): string[] | null {
  if (!language || !hljs.getLanguage(language) || code.length > 250_000) return null;
  try {
    const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    return splitHighlightedHtmlLines(html);
  } catch {
    return null;
  }
}

type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly file: SessionFileContent }
  | { readonly status: 'error'; readonly message: string };

function describeLoadError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Could not load file.';
}

function CodePreview({
  content,
  filePath,
  lineStart,
  lineEnd,
  truncated,
  size,
}: {
  content: string;
  filePath: string;
  lineStart?: number;
  lineEnd?: number;
  truncated: boolean;
  size: number;
}) {
  const language = useMemo(() => languageForFilePath(filePath), [filePath]);
  const highlightedLines = useMemo(() => highlightCodeLines(content, language), [content, language]);
  const plainLines = useMemo(() => content.split('\n'), [content]);
  const targetRowRef = useRef<HTMLTableRowElement | null>(null);

  useEffect(() => {
    targetRowRef.current?.scrollIntoView({ block: 'center' });
  }, [lineStart, filePath]);

  const count = highlightedLines ? highlightedLines.length : plainLines.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {truncated && (
        <div className="border-b border-border bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground">
          Showing the first 1 MB of a {formatByteSize(size)} file.
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto bg-zinc-50 dark:bg-zinc-950/70">
        <table className="w-full border-collapse font-mono text-[13px] leading-[1.6]">
          <tbody>
            {Array.from({ length: count }, (_, index) => {
              const lineNumber = index + 1;
              const isHighlighted =
                lineStart !== undefined && lineNumber >= lineStart && lineNumber <= (lineEnd ?? lineStart);
              const isFirstTarget = lineStart !== undefined && lineNumber === lineStart;
              return (
                <tr
                  key={lineNumber}
                  ref={isFirstTarget ? targetRowRef : undefined}
                  className={isHighlighted ? 'bg-teal-500/15 dark:bg-teal-400/15' : undefined}
                >
                  <td
                    className={`w-[1%] select-none whitespace-nowrap border-r border-black/[0.06] px-3 text-right align-top text-xs text-zinc-400 dark:border-white/[0.06] dark:text-zinc-500 ${
                      isHighlighted ? 'font-medium text-teal-700 dark:text-teal-300' : ''
                    }`}
                  >
                    {lineNumber}
                  </td>
                  <td className="whitespace-pre px-4 align-top">
                    {highlightedLines ? (
                      <span
                        className="hljs md-code"
                        dangerouslySetInnerHTML={{ __html: highlightedLines[index] || ' ' }}
                      />
                    ) : (
                      <span className="md-code">{plainLines[index] || ' '}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function FilePreviewBody({ target }: { target: ActivePreview }) {
  const data = useServerData();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void data
      .readSessionFile(target.sessionId, target.path, controller.signal)
      .then((file) => {
        if (!controller.signal.aborted) setState({ status: 'ready', file });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error', message: describeLoadError(error) });
      });
    return () => controller.abort();
  }, [data, target.sessionId, target.path]);

  const rawUrl = sessionFileRawUrl(target.sessionId, target.path);
  const file = state.status === 'ready' ? state.file : null;
  const displayName = file?.name ?? (target.path.split(/[\\/]/).pop() || target.path);
  const displayPath = file?.path ?? target.path;
  const lineBadge =
    target.lineStart !== undefined
      ? target.lineEnd && target.lineEnd > target.lineStart
        ? `L${target.lineStart}–L${target.lineEnd}`
        : `L${target.lineStart}`
      : null;

  return (
    <>
      <DialogHeader className="flex-row items-center justify-between gap-3 border-b border-border px-4 py-3 pr-11">
        <div className="flex min-w-0 items-center gap-2.5">
          {file?.kind === 'image' ? (
            <ImageIcon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <FileCode2 aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <DialogTitle className="truncate text-sm font-medium">{displayName}</DialogTitle>
              {lineBadge && (
                <span className="shrink-0 rounded bg-teal-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-teal-700 dark:text-teal-300">
                  {lineBadge}
                </span>
              )}
            </div>
            <DialogDescription className="mt-0.5 truncate font-mono text-xs">{displayPath}</DialogDescription>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {file?.kind === 'text' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(file.content)
                  .then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  })
                  .catch(() => undefined);
              }}
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          )}
          {(file?.kind === 'text' || file?.kind === 'image') && (
            <Button variant="ghost" size="sm" asChild>
              <a href={rawUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="h-3.5 w-3.5" />
                Open raw
              </a>
            </Button>
          )}
        </div>
      </DialogHeader>

      {state.status === 'loading' && (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading file…
        </div>
      )}

      {state.status === 'error' && (
        <div className="p-6">
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
          >
            {state.message}
          </p>
        </div>
      )}

      {file?.kind === 'image' && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-zinc-50 p-6 dark:bg-zinc-950/70">
          <img
            src={`data:${file.mimeType};base64,${file.content}`}
            alt={file.name}
            className="max-h-[70vh] max-w-full rounded-md object-contain"
          />
          <p className="mt-3 text-xs text-muted-foreground">
            {file.mimeType} · {formatByteSize(file.size)}
          </p>
        </div>
      )}

      {file?.kind === 'text' && (
        <CodePreview
          content={file.content}
          filePath={file.path}
          lineStart={target.lineStart}
          lineEnd={target.lineEnd}
          truncated={file.truncated}
          size={file.size}
        />
      )}

      {(file?.kind === 'binary' || file?.kind === 'too_large') && (
        <div className="flex flex-col items-center justify-center gap-2 px-6 py-16 text-center text-sm text-muted-foreground">
          <FileQuestion aria-hidden className="h-8 w-8 opacity-60" />
          <p className="font-medium text-foreground">
            {file.kind === 'too_large' ? 'File is too large to preview' : 'Binary file cannot be previewed'}
          </p>
          <p className="text-xs">
            {file.name} ({formatByteSize(file.size)})
          </p>
        </div>
      )}
    </>
  );
}

function Term2FilePreviewDialog({ target, onClose }: { target: ActivePreview; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <FilePreviewBody key={`${target.sessionId}:${target.path}`} target={target} />
      </DialogContent>
    </Dialog>
  );
}
