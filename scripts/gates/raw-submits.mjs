// Raw line submissions in the slow test tiers (integration, e2e, provider black-box). A test that types a line and
// presses Enter, then acts again, races the TUI: the next read or keystroke can land before the line was handled, or
// in a moment where background work is about to start a turn. `sendLine` (tests/helpers/harness-waits.ts) returns
// only once the TUI counted the line as handled while the session was quiet, so a test written with it cannot race
// that way. Parse-only: the scope comes from the tiers' Vitest `include` globs (see fixed-sleeps.mjs).
//
// Shapes detected (the list is not complete):
//   submit-helper   a call to writePtyTextAndSubmit(...)
//   inline-enter    a `.write(...)` whose string or template argument is some text followed by a trailing '\r'
//   typed-enter     a bare `.write('\r')` whose previous statement in the same block typed text: a `.write(...)` of
//                   printable text (or of a non-literal value), or a waitFor(Harness)ComposerValue(...) for a value
//                   other than ''
// Not flagged: a bare '\r' after anything else (menus, approvals, pickers), and keystroke sequences without Enter.
//
// Escape hatch, for a line whose effects wait on the person (an approval prompt, a menu it opens), that replaces
// the process (`/restart`), that is typed mid-turn on purpose (steering, queueing, cancel timing), or a test about
// raw Enter handling itself. A comment directly above the statement holding the submit:
//   // submit-ok: <why sendLine does not fit>
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const calleeName = (call) =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
    ? call.expression.name.text
    : undefined;

/** The literal text of a string or template argument, with `${...}` spans as a placeholder; else undefined. */
function literalText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return node.head.text + node.templateSpans.map((s) => `x${s.literal.text}`).join('');
  return undefined;
}

const isBareEnter = (call) =>
  calleeName(call) === 'write' &&
  ts.isPropertyAccessExpression(call.expression) &&
  call.arguments[0] !== undefined &&
  literalText(call.arguments[0]) === '\r';

/** The call an expression statement makes, through `await` and a non-null `!`; else undefined. */
function statementCall(statement) {
  if (!statement || !ts.isExpressionStatement(statement)) return undefined;
  let e = statement.expression;
  while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return ts.isCallExpression(e) ? e : undefined;
}

/** True when `statement` typed a line into the composer: a write of printable text, or a composer wait for text. */
function typedText(statement) {
  const call = statementCall(statement);
  if (!call) return false;
  const name = calleeName(call);
  if (name === 'write' && ts.isPropertyAccessExpression(call.expression) && call.arguments[0]) {
    const text = literalText(call.arguments[0]);
    // eslint-disable-next-line no-control-regex
    return text === undefined || (text.length > 0 && !/[\x00-\x1f\x7f]/.test(text));
  }
  if (/^waitFor(Harness)?ComposerValue$/.test(name ?? '')) {
    const expected = name === 'waitForComposerValue' ? call.arguments[0] : call.arguments[1];
    return expected !== undefined && literalText(expected) !== '';
  }
  return false;
}

const isInlineEnter = (call) => {
  if (calleeName(call) !== 'write' || !ts.isPropertyAccessExpression(call.expression)) return false;
  const text = call.arguments[0] && literalText(call.arguments[0]);
  return text !== undefined && text.endsWith('\r') && text.replace(/\r+$/, '').length > 0;
};

function commentAbove(lines, line) {
  const block = [];
  for (let i = line - 2; i >= 0; i--) {
    const text = lines[i].trim();
    if (!text.startsWith('//')) break;
    block.unshift(text.replace(/^\/\/\s?/, ''));
  }
  return block.join(' ');
}

/**
 * Every raw submit in `files` (paths relative to `repo`). Returns
 * { unjustified: [{ file, line, shape }], badComments: [{ file, line }], justified: number }.
 */
export function findRawSubmits(repo, files) {
  const unjustified = [];
  const badComments = [];
  let justified = 0;
  for (const file of files) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    const lines = text.split('\n');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const record = (node, shape) => {
      let statement = node;
      while (statement.parent && !ts.isStatement(statement)) statement = statement.parent;
      const comment = commentAbove(lines, lineOf(statement));
      const match = /submit-ok:(.*)$/.exec(comment);
      if (match && match[1].trim()) justified += 1;
      else if (match) badComments.push({ file, line: lineOf(node) });
      else unjustified.push({ file, line: lineOf(node), shape });
    };
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        if (calleeName(node) === 'writePtyTextAndSubmit') record(node, 'submit-helper');
        else if (isInlineEnter(node)) record(node, 'inline-enter');
        else if (isBareEnter(node)) {
          let statement = node;
          while (statement.parent && !ts.isStatement(statement)) statement = statement.parent;
          const list = statement.parent && 'statements' in statement.parent ? statement.parent.statements : undefined;
          const index = list ? list.indexOf(statement) : -1;
          if (index > 0 && typedText(list[index - 1])) record(node, 'typed-enter');
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { unjustified, badComments, justified };
}
