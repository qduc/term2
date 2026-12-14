// The web UI token guard (docs/plans/web-client/web-ui-token-system.md, sections 3 and 4.5).
// Parse-only: reads the class strings in JSX className attributes and in cn(), clsx() and cva()
// arguments (string literals and template literal parts) of every .tsx under web-client/components
// and web-client/app, and checks each class token against the closed vocabulary of section 2.3.
// Each finding names file:line, the category, the class, and the section 5 replacement when one
// exists. A `dark:` class is its own finding (the plan counts dark: separately, so a dark: raw
// colour counts twice).
// Exceptions live in scripts/rule-baseline.json under webUiTokens, the same shape as
// webShellEffects: { "file", "count", "reason" }. The count is a per-file ceiling that only goes
// down; Phase 2-3 PRs lower it, and Phase 4 empties it.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { exceptionKeys } from './rules.mjs';
import { splitToken, classifyBase, suggestForToken } from '../web-ui-translation.mjs';

const SCAN_FOLDERS = ['components', 'app'];
const CLASS_CALLS = new Set(['cn', 'clsx', 'cva']);

export function scannedFiles(repo) {
  const files = [];
  const walk = (folder) => {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', '.next', 'generated'].includes(entry.name)) walk(full);
      } else if (/\.tsx$/u.test(entry.name)) files.push(full);
    }
  };
  for (const folder of SCAN_FOLDERS) walk(path.join(repo, 'web-client', folder));
  return files;
}

export const parse = (full) =>
  ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const isClassCall = (node) =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CLASS_CALLS.has(node.expression.text);

// A token that looks like a Tailwind utility, so a string holding one is a class list even when
// it sits in a plain object or array literal (tone maps, variant maps) rather than a className or
// a cn()/clsx()/cva() call. The plan's section 4.5 names the three positions; the inventory this
// guard replaces (appendix A) read every string literal, and the class lists in object literals
// are real class strings the migration must not skip.
const UTILITY_TOKEN =
  /^(?:(?:[a-z*][a-z0-9-]*|\[[^\]]*\]|&[a-z-]*):)*(?:bg|text|border|ring|shadow|rounded|fill|stroke|outline|decoration|font|leading|tracking|opacity|flex|grid|inline|block|hidden|absolute|relative|fixed|sticky|static|overflow|truncate|uppercase|lowercase|capitalize|italic|underline|cursor|select|sr-only|pointer-events|appearance|antialiased|isolate|transition|transform|translate|rotate|scale|animate|blur|backdrop|object|aspect|columns|divide|space|place|items|justify|self|content|order|grow|shrink|basis|w|h|size|min|max|p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|z|inset|top|right|bottom|left|start|end|line-clamp|list|placeholder|marker|accent|caret|scroll|snap|visible|invisible|contents|table|resize|filter|grayscale|sepia|invert|saturate|brightness|contrast|mix-blend)(?:[-\]/]|$)/u;

// Tailwind's important flag: `!text-xs` (v3 prefix, also on a variant: `dark:!text-zinc-400`) and
// `text-xs!` (v4 suffix). The guard classifies the bare utility, so the flag must not hide it.
// The codemod does not use this: splitToken keeps the flag, so a `!` token is never rewritten.
export const stripImportant = (token) => token.replace(/(^|:)!/gu, '$1').replace(/!$/u, '');

const looksLikeClassList = (text) =>
  text
    .split(/\s+/u)
    .filter(Boolean)
    .some((token) => UTILITY_TOKEN.test(stripImportant(token)));

/** Every class-string node of one source file: string literals and template parts that are a
 *  className attribute value, sit inside a cn()/clsx()/cva() call (including nested), or are a
 *  string literal that looks like a class list wherever it sits. */
export function classStringNodes(sf) {
  const nodes = new Map();
  const add = (node) => {
    if (!nodes.has(node))
      nodes.set(
        node,
        ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : node.text,
      );
  };
  const collect = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      add(node);
    node.forEachChild(collect);
  };
  const insideClassCall = (node, stopAt) => {
    let parent = node.parent;
    while (parent !== undefined && parent !== stopAt) {
      if (isClassCall(parent)) return true;
      parent = parent.parent;
    }
    return false;
  };

  const visit = (node) => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      !nodes.has(node) &&
      looksLikeClassList(node.text)
    )
      add(node);
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!nodes.has(node) && looksLikeClassList(node.text)) add(node);
    }
    if (isClassCall(node)) collect(node);
    else if (ts.isJsxAttribute(node) && node.name.getText() === 'className' && node.initializer) {
      const value = node.initializer;
      if (ts.isStringLiteral(value)) add(value);
      else if (ts.isJsxExpression(value) && value.expression) {
        // Strings of a nested cn()/clsx()/cva() are already collected with that call.
        const visitExpression = (child) => {
          if (
            (ts.isStringLiteral(child) ||
              ts.isNoSubstitutionTemplateLiteral(child) ||
              ts.isTemplateHead(child) ||
              ts.isTemplateMiddle(child) ||
              ts.isTemplateTail(child)) &&
            !insideClassCall(child, node)
          )
            add(child);
          child.forEachChild(visitExpression);
        };
        visitExpression(value.expression);
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return [...nodes.entries()].map(([node, text]) => ({
    node,
    text,
    line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
  }));
}

// Tailwind's own scale names, which tailwind-merge already knows.
const TAILWIND_SCALE_NAMES = new Set(['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl', 'base']);

/** cn() merges classes with tailwind-merge, which reads an unregistered `text-meta` as a colour and
 *  drops whichever of size or colour comes first. Every custom text, radius and shadow name of the
 *  @theme block must be registered in lib/utils.ts. */
function checkMergeRegistration(repo, violations) {
  const css = fs.readFileSync(path.join(repo, 'web-client', 'app', 'globals.css'), 'utf8');
  const utils = fs.readFileSync(path.join(repo, 'web-client', 'lib', 'utils.ts'), 'utf8');
  const theme = css.match(/@theme inline \{([\s\S]*?)\n\}/u)?.[1] ?? '';
  for (const [scale, group] of [
    ['text', 'text'],
    ['radius', 'radius'],
    ['shadow', 'shadow'],
  ]) {
    const declared = [...theme.matchAll(new RegExp(`--${scale}-([a-z0-9]+):`, 'gu'))]
      .map((m) => m[1])
      .filter((name) => !TAILWIND_SCALE_NAMES.has(name));
    const list = utils.match(new RegExp(`\\b${group}:\\s*\\[([^\\]]*)\\]`, 'u'))?.[1] ?? '';
    const registered = new Set([...list.matchAll(/'([^']+)'/gu)].map((m) => m[1]));
    for (const name of declared)
      if (!registered.has(name))
        violations(
          `web-client/lib/utils.ts: ${scale}-${name} is in globals.css @theme but not in cn()'s ` +
            `extendTailwindMerge ${group} list; cn() would drop it or the class it meets`,
        );
  }
}

/** Runs the rule; `report(finding)` records one violation. Findings are compared against the
 *  per-file ceilings in baseline.webUiTokens. */
export function checkWebUiTokens(repo, report, baseline) {
  const rel = (file) => path.relative(repo, file).split(path.sep).join('/');
  const violations = report('web-ui-tokens');
  checkMergeRegistration(repo, violations);

  const ceilings = new Map();
  for (const entry of baseline.webUiTokens ?? []) {
    const [file] = exceptionKeys([entry], 'file', violations);
    if (file === undefined) continue;
    if (!Number.isInteger(entry.count) || entry.count < 1)
      violations(`rule-baseline.json webUiTokens ${file} needs a positive integer "count"`);
    else ceilings.set(file, entry.count);
  }

  const counts = new Map();
  for (const full of scannedFiles(repo)) {
    const file = rel(full);
    const sf = parse(full);
    const findings = [];
    for (const { text, line } of classStringNodes(sf)) {
      for (const token of text.split(/\s+/u).filter(Boolean)) {
        const { variants, base } = splitToken(token);
        const isDark = variants.includes('dark');
        const category = classifyBase(stripImportant(base));
        if (isDark) findings.push({ line, token, category: 'dark-variant', suggestion: undefined });
        if (category) {
          const suggestion = suggestForToken(token);
          findings.push({ line, token, category, suggestion });
        }
      }
    }
    counts.set(file, findings.length);
    const ceiling = ceilings.get(file) ?? 0;
    if (findings.length > ceiling)
      for (const { line, token, category, suggestion } of findings) {
        const hint = !suggestion ? '' : suggestion.startsWith('(') ? ` ${suggestion}` : ` (use ${suggestion})`;
        violations(
          `${file}:${line}: ${category}: ${token}${hint}; ` + `${findings.length} in this file, ${ceiling} recorded`,
        );
      }
  }
  for (const [file, ceiling] of ceilings) {
    const now = counts.get(file);
    if (now === undefined) violations(`rule-baseline.json webUiTokens names ${file}, which is not scanned; remove it`);
    else if (now < ceiling)
      violations(`rule-baseline.json webUiTokens ${file}: ${now} findings now, ${ceiling} recorded; lower the count`);
  }
}
