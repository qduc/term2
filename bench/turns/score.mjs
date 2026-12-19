#!/usr/bin/env node
// Score live runs: how many tasks each harness solved, and what each solve cost.
//
//   node bench/turns/score.mjs bench/turns/results/<dir> [more dirs...]
//
// Pass rate comes first, then cost per solved task: every request and input token the harness
// spent in the set, failed runs included, divided by the runs it passed. A harness that quits
// early looks cheap per run but not per solve. Median requests per run is kept last, as a
// secondary number. Real-set runs add a solved count under the grade limited to what each issue
// asks. run.mjs prints the same table at the end of each invocation; this script
// combines saved results.json files, for example one folder per build.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const median = (values) => {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const sum = (values) => (values.every((v) => typeof v === 'number') ? values.reduce((a, b) => a + b, 0) : null);
const fixed = (value, digits = 1) => (value === null || !Number.isFinite(value) ? '-' : value.toFixed(digits));

const cachedShare = (group) => {
  const cached = sum(group.map((row) => row.cachedTokens));
  const input = sum(group.map((row) => row.inputTokens));
  return cached === null || !input ? '-' : `${fixed((100 * cached) / input, 0)}%`;
};

/** rows: results.json rows ({ task, set, label, harness, passed, requests, inputTokens }). */
export function scoreTable(rows) {
  // Real-set rows also carry passedIssue: the grade limited to what the issue asks (see real.mjs).
  const withIssue = rows.some((row) => row.passedIssue !== undefined);
  // Share of input tokens served from the provider's prompt cache, where the harness reports it.
  const withCache = rows.some((row) => typeof row.cachedTokens === 'number');
  const lines = [
    `harness/label         set        solved   pass rate  requests/solve  input tokens/solve  median requests/run${
      withIssue ? '  issue-only solved' : ''
    }${withCache ? '  cached input' : ''}`,
  ];
  const keys = [...new Set(rows.map((row) => `${row.harness}/${row.label ?? row.harness}`))];
  for (const key of keys) {
    const mine = rows.filter((row) => `${row.harness}/${row.label ?? row.harness}` === key);
    for (const set of [...new Set(mine.map((row) => row.set ?? '-'))]) {
      const group = mine.filter((row) => (row.set ?? '-') === set);
      const solved = group.filter((row) => row.passed).length;
      const requests = sum(group.map((row) => row.requests));
      const tokens = sum(group.map((row) => row.inputTokens));
      lines.push(
        [
          key.padEnd(21),
          set.padEnd(10),
          `${solved}/${group.length}`.padEnd(8),
          `${fixed((100 * solved) / group.length, 0)}%`.padEnd(10),
          (solved && requests !== null ? fixed(requests / solved) : '-').padEnd(15),
          (solved && tokens !== null ? fixed(tokens / solved, 0) : '-').padEnd(19),
          fixed(median(group.map((row) => row.requests))).padEnd(withIssue ? 20 : 0),
          withIssue
            ? `${group.filter((row) => row.passedIssue).length}/${group.length}`.padEnd(withCache ? 18 : 0)
            : '',
          withCache ? cachedShare(group) : '',
        ]
          .join(' ')
          .trimEnd(),
      );
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.log('usage: node bench/turns/score.mjs bench/turns/results/<dir> [more dirs...]');
  } else {
    const rows = dirs.flatMap((dir) => {
      const file = path.join(dir, 'results.json');
      // An invocation that was killed never wrote results.json; its runs have no grades to score.
      if (!fs.existsSync(file)) {
        console.error(`skipped ${dir}: no results.json (the invocation did not finish)`);
        return [];
      }
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      return doc.rows.map((row) => ({ label: doc.label, ...row }));
    });
    console.log(scoreTable(rows));
  }
}
