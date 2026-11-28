// Inferring an event from a side effect, in the test tiers. A test waits for some screen text, then reads the
// screen once and asserts that something is absent. That passes only while the absent thing has not painted yet,
// so it holds on a fast local run and flakes when paint order changes (over the daemon it does). A wait for a
// composer value of '' used as "the submission was accepted" has the same shape: the composer clearing is a side
// effect of acceptance, not the acceptance. Parse-only.
//
// Flagged: inside one block, a positive wait statement, then within WINDOW statements an
// `expect(<screen read>).not.toContain(...)` / `.not.toMatch(...)`, with nothing between that waits again.
//   positive wait   waitForOutput / waitForVisibleOutput / waitForNewVisibleOutput / waitForOutputAfter,
//                   an `expect.poll`/`vi.waitFor` over a screen read, or waitForComposerValue /
//                   waitForHarnessComposerValue with '' as the expected value
//   screen read     a call to getVisibleOutput() or getOutput() (also under `.slice(...)`), or an identifier
//                   assigned from one earlier in the same block
//   settle          waitForHarnessSettled / waitForHarnessSeq / waitForSettled / waitForSeq / waitForAcked, or a call
//                   named settle*/sleep/delay/poll*, `expect.poll` or `vi.waitFor`, between the wait and the assertion
// Not flagged: a positive assertion after a wait, an absence assertion that is not preceded by a screen wait
// within the window, and a wait that is followed by another wait before the assertion.
//
// Escape hatch: a comment directly above the assertion statement (or above the wait):
//   // absence-ok: <the signal that proves the absent thing could have painted>; <why it is enough>
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const WINDOW = 4;
const SCREEN_WAIT = /^waitFor(New)?(Visible)?Output(After)?$/;
const COMPOSER_WAIT = /^waitFor(Harness)?ComposerValue$/;
// Only calls that really settle: the harness settle/seq/ack helpers and named sleeps, settles and polls. A bare
// `wait*` prefix is not enough: waitForHarnessIdleGeneration or a process wait says nothing about the screen.
const SETTLE =
  /^(waitForHarnessSettled|waitForHarnessSeq|waitForSettled|waitForSeq|waitForAcked|settle\w*|sleep|delay|poll\w*)$/;

export function inferredAbsenceFiles(repo) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'fixtures') walk(rel);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        if (dir.startsWith('tests') || /\.blackbox\.ts$|\.e2e\.test\.ts$/.test(entry.name)) out.push(rel);
      }
    }
  };
  walk('tests');
  walk('scripts');
  return out.sort();
}

const calleeName = (call) =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
    ? call.expression.name.text
    : undefined;
const isScreenReadCall = (node) =>
  ts.isCallExpression(node) && ['getVisibleOutput', 'getOutput'].includes(calleeName(node) ?? '');
// Nested functions and blocks are scanned as blocks of their own; a statement is judged by what it does itself.
const nested = (n) => ts.isFunctionLike(n) || ts.isBlock(n);
const calls = (node) => {
  const found = [];
  const visit = (n) => {
    if (n !== node && nested(n)) return;
    if (ts.isCallExpression(n)) found.push(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
};
const containsScreenRead = (node, screenVars) => {
  let hit = false;
  const visit = (n) => {
    if (hit) return;
    if (isScreenReadCall(n) || (ts.isIdentifier(n) && screenVars.has(n.text))) hit = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return hit;
};
const isExpectPollOrWaitFor = (call) => {
  const e = call.expression;
  return (
    ts.isPropertyAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    ((e.expression.text === 'expect' && e.name.text === 'poll') ||
      (e.expression.text === 'vi' && e.name.text === 'waitFor'))
  );
};

/** The kind of wait a statement is ('screen', 'composer-empty'), or undefined. */
function positiveWait(statement, screenVars) {
  for (const call of calls(statement)) {
    const name = calleeName(call);
    if (name && SCREEN_WAIT.test(name)) return 'screen';
    if (name && COMPOSER_WAIT.test(name)) {
      const expected = call.arguments[1];
      if (expected && ts.isStringLiteralLike(expected) && expected.text === '') return 'composer-empty';
    }
    if (isExpectPollOrWaitFor(call) && containsScreenRead(statement, screenVars)) return 'screen';
  }
  return undefined;
}

/** Calls in `statement` that count as a settle or ack wait (not the screen waits themselves). */
const settles = (statement) =>
  calls(statement).some((call) => {
    const name = calleeName(call);
    if (!name) return false;
    if (isExpectPollOrWaitFor(call)) return true;
    return SETTLE.test(name) && !SCREEN_WAIT.test(name) && !COMPOSER_WAIT.test(name);
  }) ||
  // A fixed sleep written inline.
  /new Promise[\s\S]*?setTimeout/.test(statement.getText());

/** Single-read negative screen assertions anywhere under `statement`. */
function negativeScreenAssertions(statement, screenVars) {
  const found = [];
  const visit = (n) => {
    if (n !== statement && nested(n)) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ['toContain', 'toMatch'].includes(n.expression.name.text) &&
      ts.isPropertyAccessExpression(n.expression.expression) &&
      n.expression.expression.name.text === 'not'
    ) {
      const expectCall = n.expression.expression.expression;
      if (
        ts.isCallExpression(expectCall) &&
        ts.isIdentifier(expectCall.expression) &&
        expectCall.expression.text === 'expect' &&
        expectCall.arguments[0] &&
        containsScreenRead(expectCall.arguments[0], screenVars)
      )
        found.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(statement);
  return found;
}

const hasOkComment = (text, statement) => {
  const ranges = ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? [];
  const body = ranges.map((r) => text.slice(r.pos, r.end)).join('\n');
  const m = /absence-ok:\s*([^;\n]+);\s*(\S[^\n]*)/.exec(body);
  return m ? { ok: true } : /absence-ok/.test(body) ? { bad: true } : {};
};

/** Returns { sites: [{file, line, wait}], justified, badComments: [{file, line}] }. */
export function findInferredAbsence(repo, files) {
  const sites = [];
  const seen = new Set();
  const badComments = [];
  let justified = 0;
  for (const file of files) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    if (!/getVisibleOutput|getOutput/.test(text) || !/not\.(toContain|toMatch)/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    const scanBlock = (statements) => {
      const screenVars = new Set();
      statements.forEach((statement, i) => {
        if (ts.isVariableStatement(statement))
          for (const d of statement.declarationList.declarations)
            if (ts.isIdentifier(d.name) && d.initializer && containsScreenRead(d.initializer, new Set()))
              screenVars.add(d.name.text);
        const wait = positiveWait(statement, screenVars);
        if (!wait) return;
        for (let j = i + 1; j < statements.length && j <= i + WINDOW; j++) {
          const next = statements[j];
          // Track screen variables assigned between the wait and the assertion.
          const vars = new Set(screenVars);
          for (let k = i + 1; k < j; k++) {
            const mid = statements[k];
            if (ts.isVariableStatement(mid))
              for (const d of mid.declarationList.declarations)
                if (ts.isIdentifier(d.name) && d.initializer && containsScreenRead(d.initializer, vars))
                  vars.add(d.name.text);
          }
          const negatives = negativeScreenAssertions(next, vars);
          if (negatives.length) {
            const mark = hasOkComment(text, next);
            const markWait = hasOkComment(text, statement);
            if (mark.ok || markWait.ok) justified++;
            else if (mark.bad || markWait.bad) badComments.push({ file, line: lineOf(next) });
            else if (!seen.has(`${file}:${lineOf(negatives[0])}`)) {
              seen.add(`${file}:${lineOf(negatives[0])}`);
              sites.push({ file, line: lineOf(negatives[0]), wait });
            }
            break;
          }
          if (settles(next) || positiveWait(next, vars)) break;
        }
      });
    };
    const visit = (n) => {
      if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n)) scanBlock(n.statements);
      else if (ts.isCaseClause(n) || ts.isDefaultClause(n)) scanBlock(n.statements);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sites, justified, badComments };
}
