#!/usr/bin/env node
// The web UI token codemod (docs/plans/web-client/web-ui-token-system.md, section 4.6).
// Applies the translation tables of sections 5.1-5.3 (scripts/web-ui-translation.mjs) to the
// class strings the guard reads (scripts/gates/web-ui-tokens.mjs), and nothing more.
//
//   node scripts/web-ui-codemod.mjs [--dry-run] <files...>
//
// - Rewrites class tokens in place, keeping variant prefixes (hover:, focus-visible:,
//   group-hover:, has-[...]:, data-[...]:, placeholder:, marker:, read-only:, disabled:... and
//   breakpoint prefixes).
// - Pairs each dark: class with its light twin in the same string; deletes the dark class when
//   the light mapping owns it, leaves both and reports residue otherwise.
// - Leaves anything it cannot map unchanged and prints it as residue: file:line, the full class
//   string, and the guard categories of the unmapped tokens.
// - --dry-run prints the changes and residue without writing. Idempotent: a second run changes
//   nothing.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { translateString } from './web-ui-translation.mjs';
import { classStringNodes } from './gates/web-ui-tokens.mjs';
import { splitToken, classifyBase } from './web-ui-translation.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const files = argv.filter((arg) => arg !== '--dry-run');
if (!files.length) {
  console.error('usage: node scripts/web-ui-codemod.mjs [--dry-run] <files...>');
  process.exit(2);
}

const repo = process.cwd();
let changedFiles = 0;
let changedStrings = 0;
let residueCount = 0;

for (const arg of files) {
  const full = path.resolve(repo, arg);
  const rel = path.relative(repo, full).split(path.sep).join('/');
  if (!fs.existsSync(full)) {
    console.error(`${rel}: no such file`);
    process.exit(2);
  }
  const original = fs.readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, original, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  // The source text for a rewritten node: `rewritten` is the node's cooked (unquoted) text
  // with its tokens joined by single spaces, so rebuild the node's own quoting around it and
  // put back the whitespace a template part may carry at its edges (`${x} foo` keeps the space
  // before `foo`). Without this the rewrite strips the quotes and corrupts the file.
  const sourceFor = (node, text, rewritten) => {
    const segment = original.slice(node.getStart(sf), node.getEnd());
    const lead = /^\s+/u.test(text) ? text.match(/^\s+/u)[0] : '';
    const trail = /\s+$/u.test(text) && rewritten ? text.match(/\s+$/u)[0] : '';
    const inner = rewritten ? `${lead}${rewritten}${trail}` : lead || trail;
    if (ts.isStringLiteral(node)) {
      const quote = segment[0];
      const escaped = inner
        .replace(/\\/gu, '\\\\')
        .replace(/\n/gu, '\\n')
        .replace(/\r/gu, '\\r')
        .replaceAll(quote, `\\${quote}`);
      return `${quote}${escaped}${quote}`;
    }
    const escaped = inner.replace(/\\/gu, '\\\\').replace(/`/gu, '\\`').replace(/\$\{/gu, '\\${');
    if (ts.isTemplateHead(node)) return '`' + escaped + '${';
    if (ts.isTemplateMiddle(node)) return '}' + escaped + '${';
    if (ts.isTemplateTail(node)) return '}' + escaped + '`';
    return '`' + escaped + '`';
  };

  // Collect rewrites and residue over the guard's string positions.
  const edits = [];
  const residue = [];
  for (const { node, text, line } of classStringNodes(sf)) {
    const result = translateString(text, rel);
    if (!result) continue;
    if (result.rewritten !== null)
      edits.push({
        start: node.getStart(sf),
        end: node.getEnd(),
        text: sourceFor(node, text, result.rewritten),
        line,
        before: text,
      });
    for (const token of result.residue) {
      const categories = new Set();
      const { variants, base } = splitToken(token);
      if (variants.includes('dark')) categories.add('dark-variant');
      const category = classifyBase(base);
      if (category) categories.add(category);
      residue.push({ line, text, token, categories: [...categories].join(', ') });
    }
  }

  if (residue.length) {
    console.log(`\n${rel}: ${residue.length} residue token(s)`);
    const seen = new Set();
    for (const { line, text, token, categories } of residue) {
      const key = `${line}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      console.log(`  ${rel}:${line}: [${categories}] ${token}\n    in: ${JSON.stringify(text.slice(0, 160))}`);
    }
    residueCount += residue.length;
  }

  if (!edits.length) continue;
  changedFiles += 1;
  changedStrings += edits.length;

  // Apply the edits back-to-front so earlier offsets stay valid.
  let updated = original;
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.end);

  if (dryRun) {
    console.log(`\n${rel}: ${edits.length} string(s) would change`);
    for (const edit of [...edits].sort((a, b) => a.line - b.line))
      console.log(
        `  ${rel}:${edit.line}\n    - ${JSON.stringify(edit.before.slice(0, 160))}\n    + ${JSON.stringify(
          edit.text.slice(0, 160),
        )}`,
      );
  } else {
    fs.writeFileSync(full, updated);
    console.log(`${rel}: rewrote ${edits.length} class string(s)`);
  }
}

console.log(
  `\n${
    dryRun ? 'dry run: ' : ''
  }${changedFiles} file(s), ${changedStrings} class string(s), ${residueCount} residue token(s)`,
);
