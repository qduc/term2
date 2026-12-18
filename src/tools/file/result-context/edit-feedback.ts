import { spawn } from 'node:child_process';
import nodeModule from 'node:module';
import path from 'node:path';

/**
 * What an edit tool tells the model about the file it just wrote, so the next
 * response does not have to fetch it: the changed lines as they now read (with
 * line numbers, in read_file's `N: text` form) and a syntax error the edit
 * introduced. Each piece saves a dependent round trip that rival harnesses also
 * avoid: a read-back to check the edit, and a check run that only reports a
 * broken brace (docs/research/round-trips-2026-12-16.md, follow-up).
 */

/** A changed span in the new file, 1-indexed and inclusive. `end < start` marks a pure deletion before `start`. */
export interface ChangedSpan {
  start: number;
  end: number;
}

/** Past this many differing lines the change is reported as one span instead of diffed line by line. */
const MAX_EDIT_DISTANCE = 400;

/**
 * Line spans of `after` that differ from `before`. The common prefix and suffix are
 * trimmed, then the middle is aligned with Myers' O((N+M)D) diff, which stays fast
 * for the few-line changes an edit makes even in a long file. A rewrite past
 * MAX_EDIT_DISTANCE is reported as one span.
 */
export function changedSpans(before: string, after: string): ChangedSpan[] {
  if (before === after) return [];
  const a = before.split('\n');
  const b = after.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const whole: ChangedSpan[] = [{ start: prefix + 1, end: prefix + midB.length }];
  if (midA.length === 0 || midB.length === 0) return whole;

  const n = midA.length;
  const m = midB.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  let v: Int32Array = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return whole;

  // Backtrack to the edit script, marking inserted lines of B and deletion points.
  const inserted = new Uint8Array(m);
  const deletedBefore = new Uint8Array(m + 1);
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    v = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    if (x === prevX) inserted[prevY] = 1;
    else deletedBefore[prevY] = 1;
    x = prevX;
    y = prevY;
  }

  // An inserted line extends the open span; a deletion with no insertion is a zero-width span before the line.
  const spans: ChangedSpan[] = [];
  let open: ChangedSpan | undefined;
  for (let j = 0; j <= m; j++) {
    const line = prefix + j + 1;
    if (j < m && inserted[j]) {
      if (open) open.end = line;
      else open = { start: line, end: line };
      continue;
    }
    if (deletedBefore[j] && !open) open = { start: line, end: line - 1 };
    if (open) spans.push(open);
    open = undefined;
  }
  if (open) spans.push(open);
  return spans;
}

/**
 * The changed lines of `after` with `contextLines` around each change, as `N: text`
 * lines under a header naming the file. Empty when nothing changed. Spans past
 * `maxLines` are left out and counted.
 */
export function renderChangedLines(
  filePath: string,
  before: string,
  after: string,
  options: { contextLines?: number; maxLines?: number } = {},
): string {
  const { contextLines = 2, maxLines = 40 } = options;
  const spans = changedSpans(before, after);
  if (spans.length === 0) return '';
  const lines = after.split('\n');
  // A file ending in a newline has an empty last element that is not a line.
  const lineCount = after.endsWith('\n') ? lines.length - 1 : lines.length;
  if (lineCount === 0) return `${filePath} is now empty.`;

  const windows: Array<[number, number]> = [];
  for (const span of spans) {
    const from = Math.max(1, Math.min(span.start, span.end + 1) - contextLines);
    const to = Math.min(lineCount, Math.max(span.end, span.start - 1) + contextLines);
    const last = windows[windows.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else windows.push([from, to]);
  }

  const out: string[] = [];
  let shown = 0;
  let omittedWindows = 0;
  for (const [from, to] of windows) {
    if (shown + (to - from + 1) > maxLines && shown > 0) {
      omittedWindows++;
      continue;
    }
    if (out.length > 0) out.push('…');
    const end = Math.min(to, from + maxLines - 1);
    for (let n = from; n <= end; n++) out.push(`${n}: ${lines[n - 1]}`);
    if (end < to) out.push(`… (${to - end} more lines in this change)`);
    shown += end - from + 1;
  }
  const omitted =
    omittedWindows > 0 ? `\n… ${omittedWindows} more changed region${omittedWindows > 1 ? 's' : ''} not shown` : '';
  return `${filePath} now reads (changed lines with context):\n${out.join('\n')}${omitted}`;
}

const TS_LIKE = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const JS_ONLY = new Set(['.js', '.mjs', '.cjs']);
/** JSX in a .js file is common (React), and Node's parser rejects it; such files are not checked. */
const LOOKS_LIKE_JSX = /<\/[A-Za-z][\w.]*>|<[A-Za-z][\w.]*(?:\s[^<>]*)?\/>/;

type StripTypes = (code: string, options: { mode: 'transform' }) => string;
let warningMuted = false;

function stripTypes(): StripTypes | undefined {
  const fn = (nodeModule as unknown as { stripTypeScriptTypes?: StripTypes }).stripTypeScriptTypes;
  if (typeof fn !== 'function') return undefined;
  if (!warningMuted) {
    warningMuted = true;
    // Node prints a one-time ExperimentalWarning for this API; it must not reach the terminal UI.
    const original = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      const text = typeof warning === 'string' ? warning : warning?.message;
      if (typeof text === 'string' && text.includes('stripTypeScriptTypes')) return;
      return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      fn('', { mode: 'transform' });
    } catch {
      // The empty program parses; this call only triggers the warning while it is muted.
    } finally {
      process.emitWarning = original;
    }
  }
  return fn;
}

/** First syntax error in TypeScript or JavaScript source, as `line N: message`, or undefined. */
function tsSyntaxError(source: string): string | undefined {
  const strip = stripTypes();
  if (!strip) return undefined;
  try {
    strip(source, { mode: 'transform' });
    return undefined;
  } catch (error) {
    const err = error as { code?: string; message?: string; stack?: string };
    if (err?.code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') return undefined;
    // Node puts the location as the stack's first line (":3") above the source excerpt.
    const line = /^[^\n]*:(\d+)\s*$/m.exec(err.stack ?? '')?.[1];
    return line ? `line ${line}: ${err.message}` : err.message;
  }
}

function jsonSyntaxError(source: string): string | undefined {
  try {
    JSON.parse(source);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

let pythonAvailable: Promise<boolean> | undefined;

/** First Python syntax error via the host's `python3 -c ast.parse` (parses only; runs none of the file). */
function pythonSyntaxError(source: string): Promise<string | undefined> {
  const run = () =>
    new Promise<{ ok: boolean; out: string }>((resolve) => {
      let out = '';
      const child = spawn(
        'python3',
        [
          '-I',
          '-c',
          'import ast,sys\ntry:\n ast.parse(sys.stdin.read())\nexcept SyntaxError as e:\n print(f"line {e.lineno}: {e.msg}")',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
      );
      const timer = setTimeout(() => child.kill(), 3000);
      child.stdout.on('data', (chunk) => (out += String(chunk)));
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ ok: false, out: '' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, out: out.trim() });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(source);
    });
  pythonAvailable ??= run().then((result) => result.ok);
  return pythonAvailable.then(async (available) => {
    if (!available) return undefined;
    const result = await run();
    return result.ok && result.out ? result.out : undefined;
  });
}

async function syntaxError(filePath: string, source: string, local: boolean): Promise<string | undefined> {
  const ext = path.extname(filePath).toLowerCase();
  if (TS_LIKE.has(ext)) {
    if (JS_ONLY.has(ext) && LOOKS_LIKE_JSX.test(source)) return undefined;
    return tsSyntaxError(source);
  }
  if (ext === '.json') return jsonSyntaxError(source);
  if (ext === '.py' && local) return pythonSyntaxError(source);
  return undefined;
}

/**
 * A syntax error the edit introduced, as one line for the tool result, or ''.
 * An error the file already had before the edit (or a file the parser cannot
 * judge, such as JSON with comments) is not reported, so the check only speaks
 * when this edit is the likely cause.
 */
export async function introducedSyntaxError(
  filePath: string,
  before: string | undefined,
  after: string,
  options: { local: boolean },
): Promise<string> {
  try {
    const now = await syntaxError(filePath, after, options.local);
    if (!now) return '';
    if (before !== undefined && (await syntaxError(filePath, before, options.local))) return '';
    return `Syntax check: ${filePath} no longer parses (${now}). Fix it before running checks.`;
  } catch {
    return '';
  }
}

/** The feedback block appended to an edit tool's result for one written file. */
export async function editFeedback(
  filePath: string,
  before: string | undefined,
  after: string,
  options: { local: boolean; showLines?: boolean },
): Promise<string> {
  const parts: string[] = [];
  if (options.showLines !== false && before !== undefined) {
    const shown = renderChangedLines(filePath, before, after);
    if (shown) parts.push(shown);
  }
  const syntax = await introducedSyntaxError(filePath, before, after, options);
  if (syntax) parts.push(syntax);
  return parts.join('\n');
}

/**
 * Collects feedback for every file one tool call writes and appends it to the
 * call's result. A scripted call gets nothing: its script reads fields, not prose.
 */
export function createEditFeedbackCollector(options: { scripted: boolean; local: boolean }) {
  const notes: string[] = [];
  return {
    async note(filePath: string, before: string | undefined, after: string): Promise<void> {
      if (options.scripted) return;
      const note = await editFeedback(filePath, before, after, { local: options.local });
      if (note) notes.push(note);
    },
    appendTo(result: string): string {
      return notes.length > 0 ? `${result}\n\n${notes.join('\n\n')}` : result;
    },
  };
}
