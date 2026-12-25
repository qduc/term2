'use client';

import { useMemo, useState, type ReactNode } from 'react';
import hljs from 'highlight.js/lib/common';
import {
  Check,
  CircleAlert,
  Copy,
  ExternalLink,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  Pencil,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { Term2Command } from '../../lib/term2/types';

const EXT_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  go: 'go',
  rb: 'ruby',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  md: 'markdown',
  css: 'css',
  scss: 'scss',
  html: 'xml',
  xml: 'xml',
  sql: 'sql',
  dockerfile: 'dockerfile',
};

function languageForPath(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return undefined;
  return EXT_LANG[base.slice(dot + 1)];
}

function highlightCode(code: string, language?: string): string | null {
  if (!code || code.length > 40_000) return null;
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
  } catch {
    /* fall through */
  }
  return null;
}

export function parseToolArgs(argumentsText?: string): Record<string, unknown> | null {
  if (!argumentsText) return null;
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function extractCleanToolError(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.output) && rec.output[0] && typeof rec.output[0] === 'object') {
        const first = rec.output[0] as Record<string, unknown>;
        if (typeof first.error === 'string') return first.error;
      }
      if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
        const err = rec.error as Record<string, unknown>;
        if (typeof err.message === 'string') return err.message;
      }
      if (typeof rec.error === 'string') return rec.error;
      if (typeof rec.message === 'string') return rec.message;
    }
  } catch {
    /* plain text */
  }
  return raw;
}

interface ParsedReadFile {
  filePath: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  lines: string[];
}

export function parseReadFileOutput(output?: string): ParsedReadFile | null {
  if (!output) return null;
  const rawLines = output.split('\n');
  if (rawLines.length < 3 || !rawLines[0]?.startsWith('File: ') || rawLines[1] !== '===') return null;
  const match = rawLines[0].match(/^File:\s*(.*?)\s*\((\d+)\s*lines?\)\s*\[lines\s*(\d+)-(\d+)\]/);
  if (!match) return null;
  const body = rawLines.slice(2);
  // Drop a single trailing empty line produced by trailing newline
  if (body.length > 1 && body[body.length - 1] === '') body.pop();
  const lines = body.map((line) => line.replace(/^\s*\d+:\s?/, ''));
  return {
    filePath: match[1] ?? '',
    totalLines: Number.parseInt(match[2] ?? '0', 10),
    startLine: Number.parseInt(match[3] ?? '1', 10),
    endLine: Number.parseInt(match[4] ?? String(lines.length), 10),
    lines,
  };
}

interface ParsedGrep {
  files: Array<{ filePath: string; matches: Array<{ lineNum: number; content: string }> }>;
  totalMatches: number;
  note: string | null;
}

export function parseGrepOutput(output?: string): ParsedGrep | null {
  if (!output) return null;
  const rawLines = output.split('\n').filter((line) => !line.trimStart().startsWith('rg:'));
  const byFile = new Map<string, Array<{ lineNum: number; content: string }>>();
  let note: string | null = null;
  let totalMatches = 0;

  for (const line of rawLines) {
    if (!line.trim()) continue;
    if (line.startsWith('Note:')) {
      note = line;
      continue;
    }
    const match = line.match(/^(.*?):(\d+):(.*)$/);
    if (!match) return null;
    const filePath = match[1] ?? '';
    const lineNum = Number.parseInt(match[2] ?? '0', 10);
    const content = match[3] ?? '';
    const list = byFile.get(filePath) ?? [];
    list.push({ lineNum, content });
    byFile.set(filePath, list);
    totalMatches += 1;
  }
  if (totalMatches === 0) return null;
  return {
    files: [...byFile.entries()].map(([filePath, matches]) => ({ filePath, matches })),
    totalMatches,
    note,
  };
}

interface ParsedFileList {
  files: string[];
  note: string | null;
}

export function parseFileListOutput(output?: string): ParsedFileList | null {
  if (!output) return null;
  const files: string[] = [];
  let note: string | null = null;
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('Note:')) {
      note = trimmed;
      continue;
    }
    if (trimmed.startsWith('Error:') || trimmed.startsWith('No files found')) return null;
    files.push(trimmed);
  }
  return files.length > 0 ? { files, note } : null;
}

export function computeDiffLines(
  toolName: string,
  args: Record<string, unknown> | null,
): Array<{ kind: '+' | '-' | 'hunk' | ' '; text: string }> | null {
  if (!args) return null;
  const rawPatch =
    toolName === 'apply_patch'
      ? typeof args.patch === 'string'
        ? args.patch
        : typeof args.diff === 'string'
        ? args.diff
        : null
      : null;
  if (rawPatch) {
    return rawPatch.split('\n').map((line) => {
      if (line.startsWith('@@') || line.startsWith('*** ')) return { kind: 'hunk', text: line };
      if (line.startsWith('+') && !line.startsWith('+++')) return { kind: '+', text: line.slice(1) };
      if (line.startsWith('-') && !line.startsWith('---')) return { kind: '-', text: line.slice(1) };
      return { kind: ' ', text: line };
    });
  }
  if (toolName === 'search_replace') {
    if (Array.isArray(args.replacements)) {
      const out: Array<{ kind: '+' | '-' | 'hunk' | ' '; text: string }> = [];
      args.replacements.forEach((entry, idx) => {
        if (!entry || typeof entry !== 'object') return;
        const rep = entry as Record<string, unknown>;
        if (idx > 0) out.push({ kind: 'hunk', text: `Replacement ${idx + 1}` });
        if (typeof rep.search_content === 'string') {
          out.push(...rep.search_content.split('\n').map((text) => ({ kind: '-' as const, text })));
        }
        if (typeof rep.replace_content === 'string') {
          out.push(...rep.replace_content.split('\n').map((text) => ({ kind: '+' as const, text })));
        }
      });
      return out.length > 0 ? out : null;
    }
    if (typeof args.search_content === 'string' && typeof args.replace_content === 'string') {
      return [
        ...args.search_content.split('\n').map((text) => ({ kind: '-' as const, text })),
        ...args.replace_content.split('\n').map((text) => ({ kind: '+' as const, text })),
      ];
    }
  }
  if (toolName === 'create_file' && typeof args.content === 'string') {
    return args.content
      .split('\n')
      .slice(0, 200)
      .map((text) => ({ kind: '+' as const, text }));
  }
  return null;
}

export interface ApplyPatchSection {
  kind: 'created' | 'updated' | 'deleted';
  path: string;
  moveTo?: string;
  lines: Array<{ kind: '+' | '-' | 'hunk' | ' '; text: string }>;
}

export function parseApplyPatchInput(patch?: string): ApplyPatchSection[] | null {
  if (!patch || !patch.includes('*** ')) return null;
  const sections: ApplyPatchSection[] = [];
  let current: ApplyPatchSection | null = null;
  for (const line of patch.split('\n')) {
    const header = line.match(/^\*\*\* (Add File|Update File|Delete File): (.+)$/);
    if (header) {
      current = {
        kind: header[1] === 'Add File' ? 'created' : header[1] === 'Delete File' ? 'deleted' : 'updated',
        path: header[2] ?? '',
        lines: [],
      };
      sections.push(current);
      continue;
    }
    const move = line.match(/^\*\*\* Move to: (.+)$/);
    if (move && current) {
      current.moveTo = move[1];
      continue;
    }
    if (line === '*** Begin Patch' || line === '*** End Patch' || !current) continue;
    if (line.startsWith('@@')) current.lines.push({ kind: 'hunk', text: line });
    else if (line.startsWith('+') && !line.startsWith('+++')) current.lines.push({ kind: '+', text: line.slice(1) });
    else if (line.startsWith('-') && !line.startsWith('---')) current.lines.push({ kind: '-', text: line.slice(1) });
    else current.lines.push({ kind: ' ', text: line });
  }
  return sections.length > 0 ? sections : null;
}

export function parseApplyPatchOutput(output?: string): Array<{
  status: 'created' | 'updated' | 'deleted' | 'error';
  path?: string;
  moveTo?: string;
  message?: string;
}> | null {
  if (!output) return null;
  const results: ReturnType<typeof parseApplyPatchOutput> = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(Created|Updated|Deleted) (.+?)(?: and moved to (.+))?$/);
    if (m) {
      results.push({
        status: m[1].toLowerCase() as 'created' | 'updated' | 'deleted',
        path: m[2],
        ...(m[3] ? { moveTo: m[3] } : {}),
      });
      continue;
    }
    if (trimmed.startsWith('Error:')) {
      results.push({ status: 'error', message: trimmed.slice('Error:'.length).trim() });
      continue;
    }
    return null;
  }
  return results.length > 0 ? results : null;
}

export function parseFileEditOutput(
  output?: string,
): Array<{
  status: 'created' | 'updated' | 'overwrote' | 'error';
  path?: string;
  detail?: string;
  message?: string;
}> | null {
  if (!output) return null;
  const results: ReturnType<typeof parseFileEditOutput> = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(Created|Overwrote|Updated) (.+?)(?: \(([^)]+)\))?$/);
    if (m) {
      results.push({
        status: m[1].toLowerCase() as 'created' | 'updated' | 'overwrote',
        path: m[2],
        ...(m[3] ? { detail: m[3] } : {}),
      });
      continue;
    }
    if (trimmed.startsWith('Error:')) {
      results.push({ status: 'error', message: trimmed.slice('Error:'.length).trim() });
      continue;
    }
    return null;
  }
  return results.length > 0 ? results : null;
}

export function summarizeCommandMeta(command: Term2Command): string | null {
  const args = parseToolArgs(command.argumentsText);
  if (command.toolName === 'read_file' || command.toolName === 'view_file') {
    const parsed = parseReadFileOutput(command.output);
    if (parsed) return `${parsed.lines.length} ${parsed.lines.length === 1 ? 'line' : 'lines'}`;
  }
  if (command.toolName === 'grep') {
    const parsed = parseGrepOutput(command.output);
    if (parsed) return `${parsed.totalMatches} ${parsed.totalMatches === 1 ? 'match' : 'matches'}`;
  }
  if (command.toolName === 'web_search') {
    const parsed = parseWebSearchOutput(command.output);
    if (parsed) return `${parsed.results.length} ${parsed.results.length === 1 ? 'result' : 'results'}`;
  }
  if (command.toolName === 'read_code_outline') return command.output ? 'outline' : null;
  if (command.toolName === 'code_context_search') {
    const parsed = parseCodeContextOutput(command.output);
    if (parsed) return `${parsed.rows.length} ${parsed.rows.length === 1 ? 'row' : 'rows'}`;
  }
  if (command.toolName === 'glob' || command.toolName === 'find_files') {
    const parsed = parseFileListOutput(command.output);
    if (parsed) return `${parsed.files.length} ${parsed.files.length === 1 ? 'file' : 'files'}`;
  }
  if (command.toolName === 'shell' && command.output) {
    const m = command.output.match(/(?:^|\r?\n)Runtime:\s*(\d+ms)(?:\r?\n|$)/);
    if (m) return m[1];
  }
  const diffLines = computeDiffLines(command.toolName, args);
  if (diffLines) {
    const added = diffLines.filter((l) => l.kind === '+').length;
    const removed = diffLines.filter((l) => l.kind === '-').length;
    if (added > 0 || removed > 0) {
      return [added > 0 ? `+${added}` : '', removed > 0 ? `-${removed}` : ''].filter(Boolean).join(' ');
    }
  }
  return null;
}

function SmallCopyButton({ text }: { text: string }) {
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

function ParamChip({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-control border border-border bg-card px-2 py-0.5 text-meta">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono text-foreground">{value}</span>
    </span>
  );
}

const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const asStrArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
const clamp = (text: string, max = 1200): string => (text.length > max ? `${text.slice(0, max)}…` : text);

function chipEntries(entries: Array<[string, string | number | undefined]>): Array<{ label: string; value: string }> {
  return entries
    .filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '')
    .map(([label, value]) => ({
      label,
      value: String(value),
    }));
}

function ChipRow({ chips }: { chips: Array<{ label: string; value: string }> }) {
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((chip) => (
        <ParamChip key={chip.label} label={chip.label} value={chip.value} />
      ))}
    </div>
  );
}

function HeroText({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

function CodeBlock({ code, language }: { code: string; language?: string }) {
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

function formatKeyLabel(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Clean, human-readable Web UI view of tool input arguments.
 * Used both inside expanded tool cards and in tool approval prompts.
 */
export function ToolInputPreview({
  toolName,
  argumentsText,
  compact = false,
}: {
  toolName: string;
  argumentsText?: string;
  compact?: boolean;
}) {
  const args = useMemo(() => parseToolArgs(argumentsText), [argumentsText]);
  const diffLines = useMemo(() => computeDiffLines(toolName, args), [toolName, args]);

  if (!argumentsText) return null;

  if (!args) {
    return (
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
        {argumentsText}
      </pre>
    );
  }

  // Shell command preview (bash is the same tool under an alias)
  if ((toolName === 'shell' || toolName === 'bash') && typeof args.command === 'string') {
    const metaChips: Array<{ label: string; value: string }> = [];
    if (typeof args.cwd === 'string' && args.cwd) metaChips.push({ label: 'cwd', value: args.cwd });
    if (typeof args.sandbox === 'string' && args.sandbox !== 'default') {
      metaChips.push({ label: 'sandbox', value: args.sandbox });
    }
    if (args.background === true) metaChips.push({ label: 'mode', value: 'background' });
    if (typeof args.timeout === 'number') metaChips.push({ label: 'timeout', value: `${args.timeout}ms` });
    return (
      <div className="space-y-1.5">
        <div className="overflow-hidden rounded-card border border-border bg-muted text-foreground">
          <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-meta text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Terminal className="h-3 w-3 text-brand" />
              Shell command
            </span>
            <SmallCopyButton text={args.command} />
          </div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-meta">
            <span className="select-none text-brand">$ </span>
            {args.command}
          </pre>
        </div>
        {metaChips.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {metaChips.map((chip) => (
              <ParamChip key={chip.label} label={chip.label} value={chip.value} />
            ))}
          </div>
        )}
      </div>
    );
  }

  // Code outline preview
  if (toolName === 'read_code_outline' && typeof args.path === 'string') {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>{args.path}</HeroText>
        <ParamChip label="view" value="outline" />
      </div>
    );
  }

  // File read preview
  if (
    (toolName === 'read_file' || toolName === 'view_file') &&
    (typeof args.path === 'string' || typeof args.file_path === 'string')
  ) {
    const filePath = String(args.path ?? args.file_path);
    const start =
      typeof args.start_line === 'number' ? args.start_line : typeof args.offset === 'number' ? args.offset : null;
    const end =
      typeof args.end_line === 'number'
        ? args.end_line
        : typeof args.limit === 'number' && start !== null
        ? start + args.limit - 1
        : null;
    if (compact && start === null && end === null) return null;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
          <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
          {filePath}
        </span>
        {start !== null && <ParamChip label="lines" value={end !== null ? `${start}–${end}` : `from ${start}`} />}
      </div>
    );
  }

  // apply_patch: one card per file, split on *** Add/Update/Delete File headers
  if (toolName === 'apply_patch' && typeof args.patch === 'string') {
    const sections = parseApplyPatchInput(args.patch);
    if (sections) {
      return (
        <div className="space-y-2">
          {sections.map((section, i) => (
            <div key={i} className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
                {section.kind === 'created' ? (
                  <FilePlus2 className="h-3.5 w-3.5 text-success" />
                ) : section.kind === 'deleted' ? (
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                ) : (
                  <Pencil className="h-3.5 w-3.5 text-brand-text" />
                )}
                <span className="font-mono text-foreground">{section.path}</span>
                <ParamChip label="action" value={section.kind} />
                {section.moveTo && <ParamChip label="move to" value={section.moveTo} />}
              </div>
              {section.lines.length > 0 && <DiffBlock lines={section.lines} />}
            </div>
          ))}
        </div>
      );
    }
  }

  // Edit / create diff preview
  if (diffLines) {
    const filePath =
      typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : null;
    return (
      <div className="space-y-1.5">
        {filePath && !compact && (
          <div className="flex items-center gap-1.5 text-meta text-muted-foreground">
            <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="font-mono">{filePath}</span>
          </div>
        )}
        <DiffBlock lines={diffLines} />
      </div>
    );
  }

  // Grep / search preview
  if (
    (toolName === 'grep' || toolName === 'glob' || toolName === 'find_files' || toolName === 'code_context_search') &&
    typeof args.pattern === 'string'
  ) {
    const chips: Array<{ label: string; value: string }> = [];
    if (typeof args.path === 'string' && args.path) chips.push({ label: 'in', value: args.path });
    if (typeof args.glob === 'string' && args.glob) chips.push({ label: 'files', value: args.glob });
    if (typeof args.file_type === 'string' && args.file_type) chips.push({ label: 'type', value: args.file_type });
    if (args.case_insensitive === true) chips.push({ label: 'case', value: 'insensitive' });
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
          <Search className="h-3.5 w-3.5 text-brand-text" />
          {args.pattern}
        </span>
        {chips.map((c) => (
          <ParamChip key={c.label} label={c.label} value={c.value} />
        ))}
      </div>
    );
  }

  // Web search / fetch
  if (toolName === 'web_fetch' && typeof args.url === 'string') {
    const safeHttpUrl = /^https?:\/\//i.test(args.url.trim()) ? args.url.trim() : null;
    return (
      <div className="flex flex-wrap items-center gap-2 text-meta">
        {safeHttpUrl ? (
          <a
            href={safeHttpUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-brand-text hover:underline"
          >
            <span className="max-w-md truncate">{safeHttpUrl}</span>
            <ExternalLink className="h-3 w-3 shrink-0" />
          </a>
        ) : (
          <span className="inline-flex max-w-md truncate rounded-control border border-border bg-card px-2.5 py-1 font-mono text-foreground">
            {args.url}
          </span>
        )}
      </div>
    );
  }

  // Web search preview
  if (toolName === 'web_search' && typeof args.query === 'string') {
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{asStr(args.query)}</HeroText>
          <ChipRow
            chips={chipEntries([
              ['site', asStr(args.site)],
              ['topic', asStr(args.topic)],
              ['days', asNum(args.days)],
              ['max results', asNum(args.maxResults)],
              ['range', asStr(args.timeRange)],
              ['language', asStr(args.language)],
              ['engines', asStr(args.engines)],
            ])}
          />
        </div>
        {asStrArray(args.includeDomains) && (
          <p className="text-meta text-muted-foreground">Include: {asStrArray(args.includeDomains)!.join(', ')}</p>
        )}
        {asStrArray(args.excludeDomains) && (
          <p className="text-meta text-muted-foreground">Exclude: {asStrArray(args.excludeDomains)!.join(', ')}</p>
        )}
      </div>
    );
  }

  // Code-context search preview (args are query_type/symbol/path, not pattern)
  if (toolName === 'code_context_search' && typeof args.query_type === 'string') {
    const hero = args.query_type === 'symbol' ? asStr(args.symbol) : asStr(args.path);
    if (hero) {
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{hero}</HeroText>
          <ParamChip label="mode" value={args.query_type} />
          <ChipRow chips={chipEntries([['max results', asNum(args.max_results)]])} />
        </div>
      );
    }
  }

  // Script preview (run_code / run_agent_workflow): highlighted code + limits
  if ((toolName === 'run_code' || toolName === 'run_agent_workflow') && typeof args.code === 'string') {
    return (
      <div className="space-y-1.5">
        {asStr(args.description) && <p className="text-meta text-foreground">{asStr(args.description)}</p>}
        <CodeBlock code={args.code} language="javascript" />
        <ChipRow
          chips={chipEntries([
            ['timeout', asNum(args.timeout_ms) !== undefined ? `${asNum(args.timeout_ms)}ms` : undefined],
            [
              'inputs',
              args.inputs && typeof args.inputs === 'object'
                ? Object.keys(args.inputs as Record<string, unknown>).length
                : undefined,
            ],
            ['console', args.include_console === true ? 'included' : undefined],
          ])}
        />
      </div>
    );
  }

  // ask_user: questions with their options
  if (toolName === 'ask_user' && Array.isArray(args.questions)) {
    return (
      <div className="space-y-2">
        {args.questions.map((q, i) => {
          const question = q && typeof q === 'object' ? (q as Record<string, unknown>) : {};
          const options = Array.isArray(question.options) ? (question.options as Array<Record<string, unknown>>) : [];
          return (
            <div key={i} className="rounded-card border border-border bg-card p-3 text-meta">
              <p className="font-medium text-foreground">{asStr(question.question) ?? 'Question'}</p>
              {options.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {options.map((opt, j) =>
                    asStr(opt.description) ? (
                      <ParamChip key={j} label={asStr(opt.label) ?? 'option'} value={asStr(opt.description)!} />
                    ) : (
                      <span
                        key={j}
                        className="inline-flex items-center rounded-control border border-border bg-card px-2 py-0.5 font-mono text-meta text-foreground"
                      >
                        {asStr(opt.label) ?? 'option'}
                      </span>
                    ),
                  )}
                </div>
              )}
              {question.is_multi_select === true && <p className="mt-1.5 text-muted-foreground">Multi-select</p>}
            </div>
          );
        })}
      </div>
    );
  }

  // Delegation preview: subagent launches and mentor/orchestrator questions
  if (['run_subagent', 'run_subagent_async', 'run_explorer', 'ask_mentor', 'ask_orchestrator'].includes(toolName)) {
    const spec =
      args.agent_spec && typeof args.agent_spec === 'object' ? (args.agent_spec as Record<string, unknown>) : null;
    const body = asStr(args.task) ?? asStr(args.question) ?? asStr(spec?.goal);
    const hero = asStr(args.role) ?? (spec ? 'custom agent' : null);
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {hero && <ParamChip label="role" value={hero} />}
          <ChipRow
            chips={chipEntries([
              ['provider', asStr(args.provider)],
              ['model', asStr(args.model)],
              ['name', asStr(args.name) ?? asStr(spec?.name)],
            ])}
          />
        </div>
        {body && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(body)}
          </pre>
        )}
      </div>
    );
  }

  // Background shell-job control tools: job/watch id + monitor options
  if (['get_shell_job', 'cancel_shell_job', 'monitor_shell_job', 'cancel_shell_monitor'].includes(toolName)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <ChipRow
          chips={chipEntries([
            ['job', asStr(args.job_id)],
            ['watch', asStr(args.watch_id)],
            ['pattern', asStr(args.pattern)],
            ['stream', asStr(args.stream)],
            ['idle', asNum(args.idle_ms) !== undefined ? `${asNum(args.idle_ms)}ms` : undefined],
            ['notify limit', asNum(args.notify_limit)],
            ['once', args.once === true ? 'yes' : undefined],
          ])}
        />
      </div>
    );
  }

  // Persistent memory tools: id/query/scope hero, then title/summary/tags/content
  if (typeof toolName === 'string' && toolName.startsWith('memory_')) {
    const hero = asStr(args.id) ?? asStr(args.query);
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {hero && (
            <HeroText icon={<FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>{hero}</HeroText>
          )}
          <ChipRow
            chips={chipEntries([
              ['scope', asStr(args.scope)],
              ['version', asNum(args.version)],
              ['max chars', asNum(args.maxChars)],
            ])}
          />
        </div>
        {(asStr(args.title) || asStr(args.summary) || asStrArray(args.tags)) && (
          <div className="rounded-card border border-border bg-card p-3 text-meta space-y-1">
            {asStr(args.title) && <p className="font-medium text-foreground">{asStr(args.title)}</p>}
            {asStr(args.summary) && <p className="text-muted-foreground">{asStr(args.summary)}</p>}
            {asStrArray(args.tags) && (
              <ChipRow chips={asStrArray(args.tags)!.map((t) => ({ label: 'tag', value: t }))} />
            )}
          </div>
        )}
        {asStr(args.content) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.content as string)}
          </pre>
        )}
      </div>
    );
  }

  // Session browser tools: id/query hero + kind/limit chips
  if (['session_list', 'session_search', 'session_read'].includes(toolName)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {(asStr(args.id) ?? asStr(args.query)) && (
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>
            {asStr(args.id) ?? asStr(args.query)}
          </HeroText>
        )}
        <ChipRow
          chips={chipEntries([
            ['limit', asNum(args.limit)],
            ['index', asNum(args.index)],
            ['from', asStr(args.from)],
            ['kinds', asStrArray(args.kinds)?.join(', ')],
          ])}
        />
      </div>
    );
  }

  // Goal tools
  if (toolName === 'propose_goal') {
    return (
      <div className="space-y-1.5 rounded-card border border-border bg-card p-3 text-meta">
        {asStr(args.outcome) && <p className="text-foreground">{asStr(args.outcome)}</p>}
        {asStr(args.successCriteria) && (
          <p className="text-muted-foreground">Criteria: {asStr(args.successCriteria)}</p>
        )}
      </div>
    );
  }
  if (toolName === 'goal_check') {
    return (
      <div className="space-y-1.5">
        {asStr(args.status) && <ParamChip label="status" value={args.status as string} />}
        {asStr(args.evidence) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.evidence as string)}
          </pre>
        )}
        {asStr(args.criteriaEvidence) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.criteriaEvidence as string)}
          </pre>
        )}
      </div>
    );
  }

  // Single-identifier tools: one hero chip instead of a KV table
  if (
    (toolName === 'activate_skill' || toolName === 'enter_worktree' || toolName === 'search_skills') &&
    asStr(args.name) !== undefined
  ) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>
          {asStr(args.name)}
        </HeroText>
      </div>
    );
  }
  if (toolName === 'search_skills' && asStr(args.query)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{asStr(args.query)}</HeroText>
      </div>
    );
  }
  if (toolName === 'exit_worktree') {
    return (
      <p className="text-meta text-muted-foreground">Exit the current worktree and return to the home workspace.</p>
    );
  }
  if (toolName === 'session_rollover') {
    return (
      <div className="space-y-1.5">
        {asStr(args.reason) && <ParamChip label="reason" value={args.reason as string} />}
        {asStr(args.brief) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.brief as string)}
          </pre>
        )}
      </div>
    );
  }
  if (toolName === 'discord_send') {
    return (
      <div className="space-y-1.5">
        <ChipRow
          chips={chipEntries([
            ['action', asStr(args.action)],
            ['request', asStr(args.requestId)],
            ['message', asStr(args.messageId)],
            ['emoji', asStr(args.emoji)],
          ])}
        />
        {asStr(args.text) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.text as string)}
          </pre>
        )}
      </div>
    );
  }
  if (toolName === 'list_models') {
    return (
      <ChipRow
        chips={chipEntries([
          ['view', asStr(args.view)],
          ['provider', asStr(args.provider)],
          ['query', asStr(args.query)],
          ['sort', asStr(args.sort)],
          ['limit', asNum(args.limit)],
          ['offset', asNum(args.offset)],
        ])}
      />
    );
  }
  if (toolName === 'configure_task_check_in') {
    return (
      <ChipRow
        chips={chipEntries([
          ['target', asStr(args.target)],
          ['enabled', args.enabled === true ? 'yes' : args.enabled === false ? 'no' : undefined],
          ['interval', asNum(args.interval_seconds) !== undefined ? `${asNum(args.interval_seconds)}s` : undefined],
          [
            'next check-in',
            asNum(args.next_check_in_seconds) !== undefined ? `${asNum(args.next_check_in_seconds)}s` : undefined,
          ],
        ])}
      />
    );
  }

  // Generic structured key-value view (no raw 1-line JSON blobs!)
  const entries = Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (entries.length === 0) return null;

  return (
    <dl className="grid grid-cols-1 gap-2 rounded-card border border-border bg-card p-3 text-meta sm:grid-cols-[auto_1fr] sm:gap-x-4">
      {entries.map(([key, value]) => {
        const isMultiline = typeof value === 'string' && (value.includes('\n') || value.length > 100);
        const isComplex = typeof value === 'object';
        return (
          <div key={key} className="contents">
            <dt className="font-medium text-muted-foreground">{formatKeyLabel(key)}</dt>
            <dd className="min-w-0 text-foreground">
              {isComplex ? (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-1.5 font-mono text-meta">
                  {JSON.stringify(value, null, 2)}
                </pre>
              ) : isMultiline ? (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-1.5 font-mono text-meta">
                  {String(value)}
                </pre>
              ) : (
                <span className="break-words font-mono text-meta">{String(value)}</span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function parseWebSearchOutput(output?: string): {
  answer: string | null;
  results: Array<{ title: string; url: string; published: string | null; content: string }>;
} | null {
  if (!output || (!output.includes('## Search Results') && !output.startsWith('## Answer'))) return null;
  const answerMatch = output.match(/^## Answer\n\n?([\s\S]*?)(?=\n## Search Results|$)/);
  const results: Array<{ title: string; url: string; published: string | null; content: string }> = [];
  let current: { title: string; url: string; published: string | null; content: string } | null = null;
  for (const line of output.split('\n')) {
    const heading = line.match(/^###\s+\d+\.\s+(.+)$/);
    if (heading) {
      current = { title: heading[1] ?? '', url: '', published: null, content: '' };
      results.push(current);
      continue;
    }
    if (!current) continue;
    if (line.trim() === '---') continue;
    const url = line.match(/^\*\*URL:\*\*\s*(.+)$/);
    if (url) {
      current.url = url[1] ?? '';
      continue;
    }
    const published = line.match(/^\*\*Published:\*\*\s*(.+)$/);
    if (published) {
      current.published = published[1] ?? null;
      continue;
    }
    if (line.startsWith('## ')) {
      current = null;
      continue;
    }
    current.content += `${line}\n`;
  }
  const cleaned = results.map((r) => ({ ...r, content: r.content.trim() }));
  if (cleaned.length === 0 && !answerMatch) return null;
  return { answer: answerMatch ? answerMatch[1]?.trim() || null : null, results: cleaned };
}

export function parseWebFetchOutput(output?: string): { title: string; url: string; body: string } | null {
  if (!output) return null;
  const lines = output.split('\n');
  if (!lines[0]?.startsWith('Title: ') || !lines[1]?.startsWith('URL: ')) return null;
  return {
    title: lines[0].slice('Title: '.length),
    url: lines[1].slice('URL: '.length),
    body: lines.slice(2).join('\n').trimStart(),
  };
}

export function parseOutlineOutput(
  output?: string,
): { filePath: string; language: string; sections: Array<{ title: string; lines: string[] }> } | null {
  if (!output) return null;
  const lines = output.split('\n');
  if (!lines[0]?.startsWith('FILE ') || !lines[1]?.startsWith('LANG ')) return null;
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current: { title: string; lines: string[] } | null = null;
  for (const line of lines.slice(2)) {
    if (/^(IMPORTS|EXPORTS|DECLARATIONS)$/.test(line)) {
      current = { title: line, lines: [] };
      sections.push(current);
      continue;
    }
    if (current && line.trim()) current.lines.push(line);
  }
  return { filePath: lines[0].slice('FILE '.length), language: lines[1].slice('LANG '.length), sections };
}

export function parseCodeContextOutput(output?: string): {
  kind: 'symbol' | 'related';
  subject: string;
  rows: Array<{
    filePath: string;
    line: number | null;
    kind: string;
    name: string;
    exported: boolean;
    tokens: string[];
  }>;
} | null {
  if (!output) return null;
  const lines = output.split('\n');
  const queryLine = lines[0];
  const subjectLine = lines[1];
  if (!queryLine?.startsWith('QUERY ') || !subjectLine) return null;
  const kind = queryLine.slice('QUERY '.length);
  const subject = subjectLine.replace(/^(TARGET|SYMBOL)\s+/, '');
  if (kind === 'symbol') {
    const rows: Array<{
      filePath: string;
      line: number | null;
      kind: string;
      name: string;
      exported: boolean;
      tokens: string[];
    }> = [];
    for (const line of lines.slice(2)) {
      if (!line.trim() || line === 'NO_RESULTS') continue;
      const m = line.match(/^(.*):(\d+) (\S+) (.+?)( exported)?$/);
      if (m)
        rows.push({
          filePath: m[1] ?? '',
          line: Number.parseInt(m[2] ?? '0', 10),
          kind: m[3] ?? '',
          name: m[4] ?? '',
          exported: Boolean(m[5]),
          tokens: [],
        });
    }
    return rows.length > 0 ? { kind: 'symbol', subject, rows } : null;
  }
  if (kind === 'related') {
    const rows: Array<{
      filePath: string;
      line: number | null;
      kind: string;
      name: string;
      exported: boolean;
      tokens: string[];
    }> = [];
    let pendingPath: string | null = null;
    for (const line of lines.slice(2)) {
      if (!line.trim() || line === 'NO_RESULTS') continue;
      if (line.startsWith('REL ')) {
        if (pendingPath)
          rows.push({
            filePath: pendingPath,
            line: null,
            kind: 'related',
            name: '',
            exported: false,
            tokens: line.slice(4).split(/\s+/).filter(Boolean),
          });
        pendingPath = null;
      } else {
        pendingPath = line;
      }
    }
    return rows.length > 0 ? { kind: 'related', subject, rows } : null;
  }
  return null;
}

function parseJsonObject(output?: string): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed: unknown = JSON.parse(output.trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isMemoryTool = (toolName: string): boolean => toolName.startsWith('memory_');
const isSessionTool = (toolName: string): boolean => toolName.startsWith('session_');

const OUTPUT_PREVIEW_CHARS = 5000;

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
