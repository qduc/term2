#!/usr/bin/env node
// Checks that every class the web UI uses still generates CSS after the namespace resets in
// web-client/app/globals.css (docs/plans/web-client/web-ui-token-system.md, section 9.3).
// Tailwind emits nothing for an unknown class and reports nothing, so a class that depended on a
// removed default would render unstyled silently. This script:
//   1. takes every class token the token guard reads in web-client/components and web-client/app
//      (the guard's own extraction, scripts/gates/web-ui-tokens.mjs), strips variants and a leading or
//      trailing `!`, and keeps the base utility;
//   2. compiles web-client/app/globals.css with @tailwindcss/postcss, scanning only a temporary file
//      that holds those tokens (`source(none)`, so nothing else in the repo adds candidates);
//   3. lists every token that is not a selector in the compiled CSS.
// A class defined by hand in globals.css (md-content, t2-enter, group) is a selector too, so it
// generates. Anything left must be on the allowlist below, with a reason, or it is a real bug.
// Exit 0 when every token generates, 1 otherwise. Usage: node scripts/check-web-classes.mjs [--list]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { classStringNodes, scannedFiles, parse, stripImportant } from './gates/web-ui-tokens.mjs';
import ts from 'typescript';
import { splitToken } from './web-ui-translation.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webClient = path.join(repo, 'web-client');
const globals = path.join(webClient, 'app', 'globals.css');
const listOnly = process.argv.includes('--list');

// Tokens that are not Tailwind utilities and are not defined as selectors in globals.css either.
// Keep it short: a token belongs here only with the reason it is not a utility.
const ALLOWLIST = new Map([
  // Pre-existing on main, not caused by the resets: no rule in globals.css or Tailwind defines it, so the
  // element gets no pulse. Dead hook; the owner decides whether to restore the animation or delete the class.
  ['t2-heartbeat', 'pre-existing dead hook: used by CommandCard, TranscriptTail, SubagentCard; no CSS rule'],
  // Pre-existing on main: Tailwind v4 has no `outline-auto` utility, so the focus-visible class is a no-op.
  ['outline-auto', 'pre-existing: not a Tailwind v4 utility; UserContent focus ring never draws'],
]);

// Strings the guard reads as class lists can be prose or template fragments. Only tokens that could be
// a class name are compiled.
const CLASS_SHAPE = /^[a-z\-\[][a-z0-9\-\[\]\/().%#,:=*&_]*$/u;
// Named group and peer markers (`group/row`, `peer/input`): referenced by group-hover/row: variants,
// never a rule of their own, so they are not utilities to check.
const NAMED_MARKER = /^(group|peer)\//u;

// A string in a class position: a className attribute or a cn()/clsx()/cva() argument (however nested).
// The guard also reads other string literals that look like class lists (tone and variant maps); those
// are kept only when a token is multi-part (`text-meta`, `bg-muted`, `rounded-[6px]`), because a
// single word in prose ("before", "end", "list") is not a class and Tailwind would never generate it.
const CLASS_CALLS = new Set(['cn', 'clsx', 'cva']);
const COMPARISON = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
function inClassPosition(node) {
  for (let cur = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isJsxAttribute(cur) && cur.name.getText() === 'className') return true;
    if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && CLASS_CALLS.has(cur.expression.text))
      return true;
  }
  return false;
}

// token -> "file:line" of its first use, for the report.
const where = new Map();

function collectTokens() {
  const tokens = new Set();
  for (const full of scannedFiles(repo)) {
    const sf = parse(full);
    const rel = path.relative(repo, full).split(path.sep).join('/');
    for (const { node, text, line } of classStringNodes(sf)) {
      // Names, not classes: a JSX attribute other than className (data-slot="select-item"), an object key
      // (`'icon-sm': ...`), and an operand of a comparison (`status === 'failed'`).
      if (ts.isJsxAttribute(node.parent) && node.parent.name.getText() !== 'className') continue;
      if (ts.isPropertyAssignment(node.parent) && node.parent.name === node) continue;
      if (ts.isBinaryExpression(node.parent) && COMPARISON.has(node.parent.operatorToken.kind)) continue;
      const positional = inClassPosition(node);
      const words = text.split(/\s+/u).filter(Boolean);
      // Outside a class position, a string is a class list only when every word is one (prose has capitals and
      // punctuation: "Hide dot-folders"). Inside one, every word is a class, but tone names in cva defaults
      // ("brand", "info") are not.
      const bares = words.map((raw) => (raw.includes('${') ? '' : stripImportant(splitToken(raw).base)));
      if (!positional && !bares.every((bare) => CLASS_SHAPE.test(bare))) continue;
      for (const bare of bares) {
        // A single word (flex, peer, brand) is never checked: Tailwind's static utilities do not depend on
        // the reset, and the theme-dependent bare ones (rounded, shadow) are the guard's job.
        if (!bare || bare.endsWith('-') || !CLASS_SHAPE.test(bare) || !/[-[/]/u.test(bare)) continue;
        if (NAMED_MARKER.test(bare)) continue;
        tokens.add(bare);
        if (!where.has(bare)) where.set(bare, `${rel}:${line}`);
      }
    }
  }
  return [...tokens].sort();
}

const unescapeCss = (name) =>
  name
    .replace(/\\([0-9a-fA-F]{1,6})\s?/gu, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\\(.)/gu, '$1');

async function compileGenerated(tokens) {
  const require = createRequire(path.join(webClient, 'package.json'));
  const tailwind = require('@tailwindcss/postcss');
  const postcss = createRequire(require.resolve('@tailwindcss/postcss'))('postcss');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'term2-web-classes-'));
  try {
    const listFile = path.join(tmp, 'tokens.html');
    fs.writeFileSync(listFile, `<div class="${tokens.join(' ')}"></div>\n`);
    const source = fs.readFileSync(globals, 'utf8');
    const entry = source.replace(
      '@import "tailwindcss";',
      `@import "tailwindcss" source(none);\n@source "${listFile}";`,
    );
    if (entry === source)
      throw new Error('globals.css no longer starts with @import "tailwindcss"; update this script');
    const result = await postcss([tailwind({ base: webClient })]).process(entry, { from: globals });
    const generated = new Set();
    result.root.walkRules((rule) => {
      for (const m of rule.selector.matchAll(/\.((?:\\.|[A-Za-z0-9_-])+)/gu)) generated.add(unescapeCss(m[1]));
    });
    return generated;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const tokens = collectTokens();
const generated = await compileGenerated(tokens);
const missing = tokens.filter((token) => !generated.has(token));
if (listOnly) for (const token of missing) console.log(`${token}  ${where.get(token)}`);
const unexplained = missing.filter((token) => !ALLOWLIST.has(token));
if (unexplained.length > 0) {
  console.error(`web classes: ${unexplained.length} class token(s) generate no CSS after the globals.css resets:`);
  for (const token of unexplained) console.error(`  ${token}  (${where.get(token)})`);
  console.error(
    'Each is a class that renders unstyled. Restore it in the vocabulary, migrate it, or allowlist it with a reason.',
  );
  process.exit(1);
}
console.log(
  `web classes: ${tokens.length} tokens checked, ${tokens.length - missing.length} generate CSS, ` +
    `${missing.length} allowlisted (${[...ALLOWLIST.keys()].join(', ') || 'none'})`,
);
