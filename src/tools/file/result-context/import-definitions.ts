import fs from 'node:fs/promises';
import path from 'node:path';
import { getProvider } from '../../languages/index.js';

/**
 * One level of "go to definition" for a file read: the bodies of the functions,
 * classes and constants the shown lines use from the file's local imports.
 *
 * Every model family but one followed an import chain one file per response
 * (docs/research/round-trips-2026-12-16.md), so each hop of a trace cost a full
 * round trip. Inlining the next hop's definitions lets a read answer two hops at
 * once. It is bounded tightly (a few definitions, a few dozen lines each) so a
 * read stays a read.
 */

const SUPPORTED_LANGUAGES = new Set(['typescript', 'javascript', 'python']);
const MAX_DEFINITIONS = 5;
const MAX_LINES_PER_DEFINITION = 25;
const MAX_LINES_PER_CLASS = 15;
const MAX_TOTAL_LINES = 80;
const SKIPPED_KINDS = new Set(['interface', 'type', 'enum']);
const MAX_IMPORTED_FILE_BYTES = 512 * 1024;

/** Lines of a brace-delimited declaration starting at `startIdx` (0-based), skipping strings and comments. */
function braceBlockEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let opened = false;
  let quote: string | null = null;
  let blockComment = false;
  for (let i = startIdx; i < lines.length && i < startIdx + 400; i++) {
    const line = lines[i];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      const next = line[c + 1];
      if (blockComment) {
        if (ch === '*' && next === '/') {
          blockComment = false;
          c++;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') c++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        blockComment = true;
        c++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
        if (opened && depth <= 0) return i;
      }
    }
    // Template literals may span lines; a single-quoted string may not.
    if (quote && quote !== '`') quote = null;
    // A declaration with no body (`export const x = 1;`, a type alias) ends at its first statement end.
    if (!opened && !blockComment && !quote && /[;,]\s*$/.test(line) && i >= startIdx) return i;
  }
  return startIdx;
}

/** Lines of an indentation-delimited (Python) declaration starting at `startIdx`. */
function indentBlockEnd(lines: string[], startIdx: number): number {
  const indent = (s: string) => s.length - s.trimStart().length;
  const base = indent(lines[startIdx]);
  let end = startIdx;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (indent(line) <= base) break;
    end = i;
  }
  return end;
}

interface ImportedName {
  specifier: string;
  imported: string;
  local: string;
}

function importedNames(imports: Array<{ specifier: string; names: string[] }>): ImportedName[] {
  const out: ImportedName[] = [];
  for (const entry of imports) {
    for (const raw of entry.names) {
      const name = raw.replace(/^type\s+/, '').trim();
      if (!name || name.startsWith('*')) continue;
      const [imported, local] = name.split(/\s+as\s+/).map((part) => part.trim());
      if (!/^[A-Za-z_$][\w$]*$/.test(imported)) continue;
      out.push({
        specifier: entry.specifier,
        imported,
        local: local && /^[A-Za-z_$][\w$]*$/.test(local) ? local : imported,
      });
    }
  }
  return out;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/** `.mod`, `..pkg.mod` and `pkg.mod` to a workspace-relative file; the shared provider only handles the simplest forms. */
async function resolvePythonModule(specifier: string, fromRelative: string, root: string): Promise<string | null> {
  const dots = /^\.*/.exec(specifier)![0].length;
  const rest = specifier.slice(dots).split('.').filter(Boolean);
  if (rest.length === 0) return null;
  const fromDir = path.dirname(path.join(root, fromRelative));
  const bases: string[] = [];
  if (dots > 0) {
    let dir = fromDir;
    for (let i = 1; i < dots; i++) dir = path.dirname(dir);
    bases.push(dir);
  } else {
    bases.push(root, path.join(root, 'src'), fromDir);
  }
  for (const base of bases) {
    const modulePath = path.join(base, ...rest);
    for (const candidate of [`${modulePath}.py`, path.join(modulePath, '__init__.py')]) {
      const relative = path.relative(root, candidate);
      if (!relative.startsWith('..') && (await isFile(candidate))) return relative;
    }
  }
  return null;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isReferenced = (text: string, name: string) =>
  new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(text);

/**
 * The definitions block for a read of `absolutePath` whose shown lines are
 * `shownText`, or '' when the language is unsupported or nothing qualifies.
 * `mayRead` must say yes before any imported file's lines are included, so the
 * block never reveals a file a direct read would have needed approval for.
 */
export async function localImportDefinitions(options: {
  absolutePath: string;
  root: string;
  source: string;
  shownText: string;
  mayRead: (absolutePath: string) => Promise<boolean>;
}): Promise<string> {
  const { absolutePath, root, source, shownText, mayRead } = options;
  const relative = path.relative(root, absolutePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return '';
  const provider = getProvider(absolutePath);
  if (!provider || !SUPPORTED_LANGUAGES.has(provider.language) || !provider.extractOutline || !provider.resolveImport) {
    return '';
  }

  const outline = provider.extractOutline(source);
  const importLines = new Set(outline.imports.map((entry) => entry.line));
  // Usage is judged on the shown lines minus import statements, so an unused import pulls nothing in.
  const usedText = shownText
    .split('\n')
    .filter((line) => !importLines.has(Number(/^(\d+): /.exec(line)?.[1])))
    .join('\n');
  const sourceLines = source.split('\n');
  // `import type { … }` names only appear in annotations; their bodies would be noise.
  const valueImports = outline.imports.filter(
    (entry) => !/^\s*import\s+type\b/.test(sourceLines[entry.line - 1] ?? ''),
  );
  const candidates = importedNames(valueImports).filter((name) => isReferenced(usedText, name.local));
  if (candidates.length === 0) return '';

  const blocks: string[] = [];
  let totalLines = 0;
  const fileCache = new Map<
    string,
    { lines: string[]; decls: Array<{ name: string; line: number; kind: string }>; imports: ImportedName[] } | null
  >();
  const seen = new Set<string>();

  for (const name of candidates) {
    if (blocks.length >= MAX_DEFINITIONS || totalLines >= MAX_TOTAL_LINES) break;
    let resolved: string | null;
    try {
      resolved =
        provider.language === 'python'
          ? await resolvePythonModule(name.specifier, relative, root)
          : await provider.resolveImport(name.specifier, relative, root);
    } catch {
      resolved = null;
    }
    if (!resolved || resolved.startsWith('..')) continue;
    const target = path.join(root, resolved);
    if (target === absolutePath) continue;

    if (!fileCache.has(target)) {
      let entry: {
        lines: string[];
        decls: Array<{ name: string; line: number; kind: string }>;
        imports: ImportedName[];
      } | null = null;
      try {
        if (await mayRead(target)) {
          const stat = await fs.stat(target);
          if (stat.isFile() && stat.size <= MAX_IMPORTED_FILE_BYTES) {
            const text = await fs.readFile(target, 'utf8');
            const targetProvider = getProvider(target);
            const targetOutline = targetProvider?.extractOutline?.(text);
            if (targetOutline) {
              entry = {
                lines: text.split('\n'),
                decls: targetOutline.decls,
                imports: importedNames(targetOutline.imports),
              };
            }
          }
        }
      } catch {
        entry = null;
      }
      fileCache.set(target, entry);
    }
    const file = fileCache.get(target);
    if (!file) continue;

    const decl = file.decls.find((d) => d.name === name.imported);
    // Type declarations rarely answer "what does this call do"; a type checker reports misuse anyway.
    if (!decl || SKIPPED_KINDS.has(decl.kind)) continue;
    const key = `${resolved}:${decl.line}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const startIdx = decl.line - 1;
    if (startIdx < 0 || startIdx >= file.lines.length) continue;
    const endIdx =
      provider.language === 'python' ? indentBlockEnd(file.lines, startIdx) : braceBlockEnd(file.lines, startIdx);
    const perDefinition = decl.kind === 'class' ? MAX_LINES_PER_CLASS : MAX_LINES_PER_DEFINITION;
    const budget = Math.min(perDefinition, MAX_TOTAL_LINES - totalLines);
    const lastShown = Math.min(endIdx, startIdx + budget - 1);
    const body: string[] = [];
    for (let i = startIdx; i <= lastShown; i++) body.push(`${i + 1}: ${file.lines[i]}`);
    if (lastShown < endIdx) body.push(`… (continues to line ${endIdx + 1})`);
    totalLines += lastShown - startIdx + 1;
    // Name where the body's own imported names come from, so the next hop needs no read of this file's header.
    const bodyText = body.join('\n');
    const sources = file.imports
      .filter((imported) => isReferenced(bodyText, imported.local))
      .map((imported) => `${imported.local} from '${imported.specifier}'`);
    const uses = sources.length > 0 ? `; uses ${sources.join(', ')}` : '';
    blocks.push(`--- ${resolved.split(path.sep).join('/')} (${decl.kind} ${decl.name}${uses})\n${bodyText}`);
  }

  if (blocks.length === 0) return '';
  return `Definitions these lines use from local imports (read the file for more):\n${blocks.join('\n')}`;
}
