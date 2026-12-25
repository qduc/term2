import hljs from 'highlight.js/lib/common';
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

export function languageForPath(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return undefined;
  return EXT_LANG[base.slice(dot + 1)];
}

export function highlightCode(code: string, language?: string): string | null {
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

export function parseFileEditOutput(output?: string): Array<{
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

export const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
export const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const asStrArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
export const clamp = (text: string, max = 1200): string => (text.length > max ? `${text.slice(0, max)}…` : text);

export function chipEntries(
  entries: Array<[string, string | number | undefined]>,
): Array<{ label: string; value: string }> {
  return entries
    .filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '')
    .map(([label, value]) => ({
      label,
      value: String(value),
    }));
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

export function parseJsonObject(output?: string): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed: unknown = JSON.parse(output.trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const isMemoryTool = (toolName: string): boolean => toolName.startsWith('memory_');
export const isSessionTool = (toolName: string): boolean => toolName.startsWith('session_');

export const OUTPUT_PREVIEW_CHARS = 5000;
