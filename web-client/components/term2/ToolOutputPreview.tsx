'use client';

import { useMemo, useState } from 'react';
import { CircleAlert, FileCode2, FilePlus2, FileText, Folder, Pencil, Trash2 } from 'lucide-react';
import {
  OUTPUT_PREVIEW_CHARS,
  asNum,
  asStr,
  asStrArray,
  chipEntries,
  clamp,
  highlightCode,
  isMemoryTool,
  languageForPath,
  isSessionTool,
  parseApplyPatchOutput,
  parseCodeContextOutput,
  parseFileEditOutput,
  parseFileListOutput,
  parseGrepOutput,
  parseJsonObject,
  parseOutlineOutput,
  parseReadFileOutput,
  parseWebFetchOutput,
  parseWebSearchOutput,
} from './tool-formats';
import { ChipRow, DiffBlock, ParamChip, SmallCopyButton } from './tool-preview-shared';

function MemoryEntryCard({ scope, memory }: { scope?: string; memory: Record<string, unknown> }) {
  const tags = asStrArray(memory.tags);
  return (
    <div className="rounded-card border border-border bg-card p-3 text-meta space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{asStr(memory.title) ?? asStr(memory.id) ?? 'Memory'}</span>
        {scope && <ParamChip label="scope" value={scope} />}
        {asStr(memory.id) && <ParamChip label="id" value={asStr(memory.id)!} />}
      </div>
      {asStr(memory.summary) && <p className="text-muted-foreground">{asStr(memory.summary)}</p>}
      {tags && <ChipRow chips={tags.map((t) => ({ label: 'tag', value: t }))} />}
      {asStr(memory.updatedAt) && <p className="text-muted-foreground">{asStr(memory.updatedAt)}</p>}
      {asStr(memory.content) && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-1.5 font-mono text-meta text-foreground">
          {asStr(memory.content)}
        </pre>
      )}
    </div>
  );
}

function asRecordArray(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x))
    : [];
}

/**
 * Formatted tool output viewer for the Web UI:
 * - read_file: syntax-highlighted code with line numbers
 * - grep: grouped per-file match cards
 * - glob / find_files: clean file list
 * - shell: terminal output block with runtime chip
 * - web_search / web_fetch / read_code_outline / code_context_search: structured cards
 * - memory_* / session_* / shell jobs / run_code: parsed envelopes instead of raw JSON/text
 * - JSON: pretty-printed syntax-highlighted JSON
 * - plain text: readable preformatted block with copy & show-all controls
 */
export function ToolOutputPreview({ toolName, output }: { toolName: string; output: string }) {
  const [showAll, setShowAll] = useState(false);

  // All hooks must run unconditionally on every render (Rules of Hooks).
  const readFile = useMemo(
    () => (toolName === 'read_file' || toolName === 'view_file' ? parseReadFileOutput(output) : null),
    [toolName, output],
  );
  const readFileCode = useMemo(() => (readFile ? readFile.lines.join('\n') : ''), [readFile]);
  const readFileLang = useMemo(() => (readFile ? languageForPath(readFile.filePath) : undefined), [readFile]);
  const readFileHtmlLines = useMemo(() => {
    if (!readFile) return null;
    const html = highlightCode(readFileCode, readFileLang);
    return html ? html.split('\n') : null;
  }, [readFile, readFileCode, readFileLang]);

  const grep = useMemo(() => (toolName === 'grep' ? parseGrepOutput(output) : null), [toolName, output]);
  const fileList = useMemo(
    () => (toolName === 'glob' || toolName === 'find_files' ? parseFileListOutput(output) : null),
    [toolName, output],
  );
  const prettyJson = useMemo(() => {
    if (readFile || grep || fileList || toolName === 'shell') return null;
    const trimmed = output.trim();
    if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const pretty = JSON.stringify(parsed, null, 2);
        return { pretty, html: highlightCode(pretty, 'json') };
      }
    } catch {
      /* plain text */
    }
    return null;
  }, [output, readFile, grep, fileList, toolName]);

  const webSearch = useMemo(
    () => (toolName === 'web_search' ? parseWebSearchOutput(output) : null),
    [toolName, output],
  );
  const webFetch = useMemo(() => (toolName === 'web_fetch' ? parseWebFetchOutput(output) : null), [toolName, output]);
  const outline = useMemo(
    () => (toolName === 'read_code_outline' ? parseOutlineOutput(output) : null),
    [toolName, output],
  );
  const codeContext = useMemo(
    () => (toolName === 'code_context_search' ? parseCodeContextOutput(output) : null),
    [toolName, output],
  );
  const jsonEnvelope = useMemo(
    () =>
      isMemoryTool(toolName) ||
      isSessionTool(toolName) ||
      toolName === 'get_shell_job' ||
      toolName === 'cancel_shell_job'
        ? parseJsonObject(output)
        : null,
    [toolName, output],
  );
  const runCodeSections = useMemo(() => {
    if (toolName !== 'run_code') return null;
    const resultIdx = output.indexOf('Result:\n');
    if (resultIdx < 0) return null;
    const rest = output.slice(resultIdx + 'Result:\n'.length);
    const splitAt = rest.search(/\n\n(?:Console trace|Action outcomes|Refused|Unavailable|\[)/);
    const resultText = (splitAt >= 0 ? rest.slice(0, splitAt) : rest).trim();
    const tail = splitAt >= 0 ? rest.slice(splitAt).trim() : '';
    return { resultText, tail };
  }, [toolName, output]);

  // 1. read_file / view_file structured code block
  if (readFile) {
    const maxRows = showAll ? readFile.lines.length : 60;
    const visible = readFile.lines.slice(0, maxRows);
    const hiddenCount = readFile.lines.length - visible.length;
    return (
      <div className="overflow-hidden rounded-card border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted px-3 py-1.5 text-meta text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1.5 font-mono">
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-foreground">{readFile.filePath}</span>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <span className="tabular-nums text-meta text-muted-foreground">
              lines {readFile.startLine}–{readFile.endLine} of {readFile.totalLines}
            </span>
            <SmallCopyButton text={readFileCode} />
          </div>
        </div>
        <div className="max-h-80 overflow-auto py-1.5 font-mono text-meta">
          {visible.map((line, idx) => (
            <div key={idx} className="flex px-2 hover:bg-accent">
              <span className="w-10 shrink-0 select-none pr-3 text-right tabular-nums text-muted-foreground">
                {readFile.startLine + idx}
              </span>
              {readFileHtmlLines && readFileHtmlLines[idx] !== undefined ? (
                <span
                  className="hljs min-w-0 flex-1 whitespace-pre"
                  dangerouslySetInnerHTML={{ __html: readFileHtmlLines[idx] || '&nbsp;' }}
                />
              ) : (
                <span className="min-w-0 flex-1 whitespace-pre text-foreground">{line || ' '}</span>
              )}
            </div>
          ))}
        </div>
        {hiddenCount > 0 && (
          <div className="border-t border-border px-3 py-1.5">
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="text-meta font-medium text-brand-text hover:underline"
            >
              Show {hiddenCount} more lines
            </button>
          </div>
        )}
      </div>
    );
  }

  // 2. grep structured matches by file
  if (grep) {
    const visibleFiles = showAll ? grep.files : grep.files.slice(0, 10);
    return (
      <div className="space-y-2">
        <div className="max-h-80 space-y-2 overflow-y-auto scrollbar-thin">
          {visibleFiles.map((file) => (
            <div key={file.filePath} className="overflow-hidden rounded-card border border-border bg-card">
              <div className="flex items-center justify-between gap-2 border-b border-border bg-muted px-3 py-1 text-meta">
                <span className="truncate font-mono font-medium text-foreground">{file.filePath}</span>
                <span className="shrink-0 text-meta tabular-nums text-muted-foreground">
                  {file.matches.length} {file.matches.length === 1 ? 'match' : 'matches'}
                </span>
              </div>
              <div className="py-1 font-mono text-meta">
                {file.matches.slice(0, showAll ? undefined : 15).map((m, i) => (
                  <div key={i} className="flex px-2 hover:bg-accent">
                    <span className="w-10 shrink-0 select-none pr-3 text-right tabular-nums text-muted-foreground">
                      {m.lineNum}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">{m.content}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        {!showAll && grep.files.length > visibleFiles.length && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="text-meta font-medium text-brand-text hover:underline"
          >
            Show {grep.files.length - visibleFiles.length} more files
          </button>
        )}
        {grep.note && <p className="text-meta text-warning">{grep.note}</p>}
      </div>
    );
  }

  // 3. glob / find_files structured file list
  if (fileList) {
    const visible = showAll ? fileList.files : fileList.files.slice(0, 40);
    return (
      <div className="overflow-hidden rounded-card border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border bg-muted px-3 py-1.5 text-meta text-muted-foreground">
          <span>
            {fileList.files.length} {fileList.files.length === 1 ? 'file' : 'files'}
          </span>
          <SmallCopyButton text={fileList.files.join('\n')} />
        </div>
        <ul className="max-h-64 divide-y divide-border overflow-y-auto font-mono text-meta">
          {visible.map((file) => (
            <li key={file} className="flex items-center gap-2 px-3 py-1 text-foreground">
              {file.endsWith('/') ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{file}</span>
            </li>
          ))}
        </ul>
        {!showAll && fileList.files.length > visible.length && (
          <div className="border-t border-border px-3 py-1.5">
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="text-meta font-medium text-brand-text hover:underline"
            >
              Show all {fileList.files.length} files
            </button>
          </div>
        )}
        {fileList.note && <p className="border-t border-border px-3 py-1.5 text-meta text-warning">{fileList.note}</p>}
      </div>
    );
  }

  // 4. Shell output (extract Runtime chip + terminal style)
  if (toolName === 'shell') {
    const runtimeMatch = output.match(/(?:^|\r?\n)Runtime:\s*(\d+ms)(?:\r?\n|$)/);
    const cleaned = runtimeMatch
      ? output.replace(/(?:^|\r?\n)Runtime:\s*\d+ms(?:\r?\n|$)/, '\n').trim()
      : output.trimEnd();
    const clipped = !showAll && cleaned.length > OUTPUT_PREVIEW_CHARS;
    return (
      <div className="overflow-hidden rounded-card border border-border bg-muted text-foreground">
        <div className="flex items-center justify-between border-b border-border px-3 py-1 text-meta text-muted-foreground">
          <span>Output{runtimeMatch ? ` · ${runtimeMatch[1]}` : ''}</span>
          <SmallCopyButton text={cleaned} />
        </div>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-meta">
          {cleaned ? (clipped ? cleaned.slice(0, OUTPUT_PREVIEW_CHARS) : cleaned) : '(no output)'}
        </pre>
        {clipped && (
          <div className="border-t border-border px-3 py-1.5">
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="text-meta font-medium text-brand hover:underline"
            >
              Show all {cleaned.length.toLocaleString()} characters
            </button>
          </div>
        )}
      </div>
    );
  }

  // 4.5. apply_patch: one status card per operation
  if (toolName === 'apply_patch') {
    const results = parseApplyPatchOutput(output);
    if (results) {
      return (
        <ul className="space-y-1 font-mono text-meta">
          {results.map((r, i) => (
            <li
              key={i}
              className="flex items-center gap-2 rounded-card border border-border bg-card px-3 py-1.5 text-foreground"
            >
              {r.status === 'created' ? (
                <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-success" />
              ) : r.status === 'deleted' ? (
                <Trash2 className="h-3.5 w-3.5 shrink-0 text-destructive" />
              ) : r.status === 'error' ? (
                <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
              ) : (
                <Pencil className="h-3.5 w-3.5 shrink-0 text-brand-text" />
              )}
              <span className="capitalize">{r.status}</span>
              {r.path && <span className="truncate">{r.path}</span>}
              {r.moveTo && <span className="truncate text-muted-foreground">→ {r.moveTo}</span>}
              {r.message && <span className="truncate text-destructive">{r.message}</span>}
            </li>
          ))}
        </ul>
      );
    }
  }

  // 4.6. create_file / search_replace: status cards, same shape as apply_patch
  if (toolName === 'create_file' || toolName === 'search_replace') {
    const results = parseFileEditOutput(output);
    if (results) {
      return (
        <ul className="space-y-1 font-mono text-meta">
          {results.map((r, i) => (
            <li
              key={i}
              className="flex items-center gap-2 rounded-card border border-border bg-card px-3 py-1.5 text-foreground"
            >
              {r.status === 'error' ? (
                <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
              ) : r.status === 'updated' ? (
                <Pencil className="h-3.5 w-3.5 shrink-0 text-brand-text" />
              ) : (
                <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-success" />
              )}
              <span className="capitalize">{r.status}</span>
              {r.path && <span className="truncate">{r.path}</span>}
              {r.detail && <span className="text-muted-foreground">({r.detail})</span>}
              {r.message && <span className="truncate text-destructive">{r.message}</span>}
            </li>
          ))}
        </ul>
      );
    }
  }

  // 5. web_search: answer box + result cards with links
  if (webSearch) {
    return (
      <div className="space-y-2">
        {webSearch.answer && (
          <div className="rounded-card border border-border bg-card p-3 text-meta">
            <p className="mb-1 font-medium text-foreground">Answer</p>
            <p className="whitespace-pre-wrap text-muted-foreground">{webSearch.answer}</p>
          </div>
        )}
        {webSearch.results.map((r, i) => (
          <div key={i} className="rounded-card border border-border bg-card p-3 text-meta space-y-1">
            <p className="font-medium text-foreground">
              {i + 1}. {r.title}
            </p>
            {r.url && (
              <a
                href={/^https?:\/\//i.test(r.url) ? r.url : undefined}
                target="_blank"
                rel="noopener noreferrer"
                className="break-all font-mono text-brand-text hover:underline"
              >
                {r.url}
              </a>
            )}
            {r.published && <p className="text-muted-foreground">{r.published}</p>}
            {r.content && <p className="whitespace-pre-wrap text-muted-foreground">{r.content}</p>}
          </div>
        ))}
      </div>
    );
  }

  // 6. web_fetch: title + URL header, then the page body
  if (webFetch) {
    const clipped = !showAll && webFetch.body.length > OUTPUT_PREVIEW_CHARS;
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-border bg-card px-3 py-2 text-meta">
          <span className="font-medium text-foreground">{webFetch.title}</span>
          <a
            href={/^https?:\/\//i.test(webFetch.url) ? webFetch.url : undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all font-mono text-brand-text hover:underline"
          >
            {webFetch.url}
          </a>
        </div>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta text-foreground">
          {clipped ? webFetch.body.slice(0, OUTPUT_PREVIEW_CHARS) : webFetch.body}
        </pre>
        {clipped && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="text-meta font-medium text-brand-text hover:underline"
          >
            Show all {webFetch.body.length.toLocaleString()} characters
          </button>
        )}
      </div>
    );
  }

  // 7. read_code_outline: header + IMPORTS / EXPORTS / DECLARATIONS sections
  if (outline) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 rounded-card border border-border bg-card px-3 py-2 text-meta">
          <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="font-mono font-medium text-foreground">{outline.filePath}</span>
          <ParamChip label="language" value={outline.language} />
        </div>
        {outline.sections.map((section) => (
          <div key={section.title} className="rounded-card border border-border bg-card">
            <div className="border-b border-border bg-muted px-3 py-1 text-meta font-medium text-muted-foreground">
              {section.title}
            </div>
            <ul className="max-h-48 overflow-auto py-1 font-mono text-meta">
              {section.lines.map((line, i) => (
                <li key={i} className="px-3 py-0.5 text-foreground">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );
  }

  // 8. code_context_search: symbol matches or related files
  if (codeContext) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ParamChip label={codeContext.kind === 'symbol' ? 'symbol' : 'target'} value={codeContext.subject} />
          <ParamChip label="mode" value={codeContext.kind} />
        </div>
        <ul className="max-h-80 space-y-1 overflow-auto font-mono text-meta">
          {codeContext.rows.map((row, i) => (
            <li key={i} className="rounded-card border border-border bg-card px-3 py-1.5 text-foreground">
              <span className="font-medium">{row.filePath}</span>
              {row.line !== null && <span className="text-muted-foreground">:{row.line}</span>}
              {row.kind && row.kind !== 'related' && (
                <span className="text-muted-foreground">
                  {' '}
                  · {row.kind} {row.name}
                  {row.exported ? ' · exported' : ''}
                </span>
              )}
              {row.tokens.length > 0 && <span className="text-muted-foreground"> · {row.tokens.join(' ')}</span>}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  // 9. run_code: Result (pretty JSON when the script returned an object) + trailing sections
  if (runCodeSections) {
    const trimmed = runCodeSections.resultText;
    let pretty: { pretty: string; html: string | null } | null = null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          const p = JSON.stringify(parsed, null, 2);
          pretty = { pretty: p, html: highlightCode(p, 'json') };
        }
      } catch {
        /* plain result text */
      }
    }
    return (
      <div className="space-y-2">
        <div className="overflow-hidden rounded-card border border-border bg-muted">
          <div className="flex items-center justify-between border-b border-border px-3 py-1 text-meta text-muted-foreground">
            <span>Result</span>
            <SmallCopyButton text={pretty ? pretty.pretty : trimmed} />
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-meta">
            {pretty?.html ? (
              <code className="hljs" dangerouslySetInnerHTML={{ __html: pretty.html }} />
            ) : (
              <code className="text-foreground">{trimmed}</code>
            )}
          </pre>
        </div>
        {runCodeSections.tail && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta text-muted-foreground">
            {runCodeSections.tail}
          </pre>
        )}
      </div>
    );
  }

  // 10. Memory envelopes: cards instead of a raw JSON blob
  if (jsonEnvelope && isMemoryTool(toolName) && !('error' in jsonEnvelope)) {
    const cards: Array<{ scope?: string; memory: Record<string, unknown> }> = [];
    if (toolName === 'memory_list') {
      for (const scope of ['global', 'project']) {
        for (const m of asRecordArray(jsonEnvelope[scope])) cards.push({ scope, memory: m });
      }
    } else if (toolName === 'memory_search') {
      for (const r of asRecordArray(jsonEnvelope.results)) {
        if (r.memory && typeof r.memory === 'object')
          cards.push({ scope: asStr(r.scope), memory: r.memory as Record<string, unknown> });
      }
    } else if (toolName === 'memory_retrieve') {
      for (const r of asRecordArray(jsonEnvelope.memories)) {
        if (r.memory && typeof r.memory === 'object')
          cards.push({ scope: asStr(r.scope), memory: r.memory as Record<string, unknown> });
      }
    } else if (jsonEnvelope.memory && typeof jsonEnvelope.memory === 'object') {
      cards.push({ scope: asStr(jsonEnvelope.scope), memory: jsonEnvelope.memory as Record<string, unknown> });
    }
    if (toolName === 'memory_delete') {
      return (
        <div className="flex flex-wrap items-center gap-1.5 rounded-card border border-border bg-card px-3 py-2 text-meta">
          <ChipRow
            chips={chipEntries([
              ['scope', asStr(jsonEnvelope.scope)],
              ['deleted', jsonEnvelope.deleted === true ? 'yes' : jsonEnvelope.deleted === false ? 'no' : undefined],
            ])}
          />
        </div>
      );
    }
    if (cards.length > 0) {
      return (
        <div className="space-y-2">
          {cards.map((c, i) => (
            <MemoryEntryCard key={i} scope={c.scope} memory={c.memory} />
          ))}
        </div>
      );
    }
  }

  // 11. Session browser envelopes
  if (jsonEnvelope && isSessionTool(toolName) && !('error' in jsonEnvelope)) {
    if (toolName === 'session_list' && asRecordArray(jsonEnvelope.sessions).length > 0) {
      return (
        <ul className="max-h-80 space-y-1 overflow-auto font-mono text-meta">
          {asRecordArray(jsonEnvelope.sessions).map((s, i) => (
            <li key={i} className="rounded-card border border-border bg-card px-3 py-1.5 text-foreground">
              <span className="font-medium">{asStr(s.shortRef) ?? asStr(s.id) ?? 'session'}</span>
              {asStr(s.firstUserMessage) && (
                <span className="text-muted-foreground"> · {clamp(asStr(s.firstUserMessage)!, 140)}</span>
              )}
              {(asStr(s.provider) || asStr(s.model)) && (
                <span className="text-muted-foreground">
                  {' '}
                  · {asStr(s.provider)}
                  {asStr(s.provider) && asStr(s.model) ? '/' : ''}
                  {asStr(s.model)}
                </span>
              )}
              {asNum(s.messageCount) !== undefined && (
                <span className="text-muted-foreground"> · {asNum(s.messageCount)} messages</span>
              )}
            </li>
          ))}
        </ul>
      );
    }
    if (toolName === 'session_search' && asRecordArray(jsonEnvelope.results).length > 0) {
      return (
        <ul className="max-h-80 space-y-1 overflow-auto font-mono text-meta">
          {asRecordArray(jsonEnvelope.results).map((r, i) => {
            const snippet = r.snippet && typeof r.snippet === 'object' ? (r.snippet as Record<string, unknown>) : {};
            return (
              <li key={i} className="rounded-card border border-border bg-card px-3 py-1.5 text-foreground">
                <span className="font-medium">{asStr(r.shortRef) ?? 'session'}</span>
                <span className="text-muted-foreground">
                  {' '}
                  · {asStr(r.kind)}
                  {asNum(r.messageIndex) !== undefined ? ` #${asNum(r.messageIndex)}` : ''}
                </span>
                {asStr(snippet.text) && (
                  <span className="text-muted-foreground"> · {clamp(asStr(snippet.text)!, 160)}</span>
                )}
              </li>
            );
          })}
        </ul>
      );
    }
    if (toolName === 'session_read' && asRecordArray(jsonEnvelope.items).length > 0) {
      const session =
        jsonEnvelope.session && typeof jsonEnvelope.session === 'object'
          ? (jsonEnvelope.session as Record<string, unknown>)
          : {};
      return (
        <div className="space-y-2">
          {(asStr(session.shortRef) || asStr(session.id)) && (
            <div className="flex flex-wrap items-center gap-2 rounded-card border border-border bg-card px-3 py-2 text-meta">
              <span className="font-mono font-medium text-foreground">
                {asStr(session.shortRef) ?? asStr(session.id)}
              </span>
              {(asStr(session.provider) || asStr(session.model)) && (
                <span className="text-muted-foreground">
                  {asStr(session.provider)}
                  {asStr(session.provider) && asStr(session.model) ? '/' : ''}
                  {asStr(session.model)}
                </span>
              )}
            </div>
          )}
          <ul className="max-h-80 space-y-1 overflow-auto font-mono text-meta">
            {asRecordArray(jsonEnvelope.items).map((item, i) => (
              <li key={i} className="rounded-card border border-border bg-card px-3 py-1.5 text-foreground">
                <span className="text-muted-foreground">
                  #{asNum(item.index) ?? i} {asStr(item.kind)}
                </span>
                {asStr(item.toolName) && <span className="text-muted-foreground"> · {asStr(item.toolName)}</span>}
                {asStr(item.text) && <span> {clamp(asStr(item.text)!, 220)}</span>}
              </li>
            ))}
          </ul>
        </div>
      );
    }
  }

  // 12. Background shell job envelopes: status + command + output/tail, not escaped JSON
  if (jsonEnvelope && (toolName === 'get_shell_job' || toolName === 'cancel_shell_job')) {
    const body = asStr(jsonEnvelope.output) ?? asStr(jsonEnvelope.tail);
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5 rounded-card border border-border bg-card px-3 py-2 text-meta">
          <ChipRow
            chips={chipEntries([
              ['job', asStr(jsonEnvelope.jobId)],
              ['status', asStr(jsonEnvelope.status)],
            ])}
          />
        </div>
        {asStr(jsonEnvelope.command) && (
          <pre className="overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            <span className="select-none text-brand">$ </span>
            {asStr(jsonEnvelope.command)}
          </pre>
        )}
        {body && (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta text-foreground">
            {body}
          </pre>
        )}
        {(asStr(jsonEnvelope.error) || asStr(jsonEnvelope.message)) && (
          <p className="text-meta text-warning">{asStr(jsonEnvelope.error) ?? asStr(jsonEnvelope.message)}</p>
        )}
      </div>
    );
  }

  // 5. Structured JSON output -> pretty print with syntax highlighting
  if (prettyJson) {
    const clipped = !showAll && prettyJson.pretty.length > OUTPUT_PREVIEW_CHARS;
    return (
      <div className="overflow-hidden rounded-card border border-border bg-muted">
        <div className="flex items-center justify-between border-b border-border px-3 py-1 text-meta text-muted-foreground">
          <span>Result (JSON)</span>
          <SmallCopyButton text={prettyJson.pretty} />
        </div>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-meta">
          {!clipped && prettyJson.html ? (
            <code className="hljs" dangerouslySetInnerHTML={{ __html: prettyJson.html }} />
          ) : (
            <code className="text-foreground">
              {clipped ? prettyJson.pretty.slice(0, OUTPUT_PREVIEW_CHARS) : prettyJson.pretty}
            </code>
          )}
        </pre>
        {clipped && (
          <div className="border-t border-border px-3 py-1.5">
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="text-meta font-medium text-brand-text hover:underline"
            >
              Show all {prettyJson.pretty.length.toLocaleString()} characters
            </button>
          </div>
        )}
      </div>
    );
  }

  // 6. Plain text output
  const clipped = !showAll && output.length > OUTPUT_PREVIEW_CHARS;
  return (
    <div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta text-foreground">
        {clipped ? output.slice(0, OUTPUT_PREVIEW_CHARS) : output}
      </pre>
      {clipped && (
        <button
          type="button"
          className="mt-1.5 text-meta font-medium text-brand-text hover:underline"
          onClick={() => setShowAll(true)}
        >
          Show all {output.length.toLocaleString()} characters
        </button>
      )}
    </div>
  );
}
