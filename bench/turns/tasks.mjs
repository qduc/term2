// Fixture tasks for bench/turns: each has seed files, a prompt, a grader that runs the
// task's own tests, and a scripted policy for the offline simulator (simulate.mjs). The
// live runner (run.mjs) uses the same files, prompt and grader with real models.
import { spawnSync } from 'node:child_process';

const read = (path) => ({ calls: [{ name: 'read_file', args: { path } }] });
const edit = (path, search, replace) => ({
  calls: [
    { name: 'search_replace', args: { path, replacements: [{ search_content: search, replace_content: replace }] } },
  ],
});
const shell = (command) => ({ calls: [{ name: 'shell', args: { command, description: 'Run the checks' } }] });
const done = { text: 'Fixed, and the checks pass.' };

const passes = (command, cwd) =>
  spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', timeout: 60_000 }).status === 0;

/** Index of the last call of `name` (matching `predicate`), or -1. */
const lastCall = (v, name, predicate = () => true) => {
  for (let i = v.calls.length - 1; i >= 0; i--) {
    const call = v.calls[i];
    let args = {};
    try {
      args = JSON.parse(call.function?.arguments ?? '{}');
    } catch {
      // unparseable arguments never match
    }
    if (call.function?.name === name && predicate(args)) return i;
  }
  return -1;
};

/**
 * A step-at-a-time model: after an edit it reads the file back ("careful") unless the edit's
 * result already shows the new text, then runs the tests; on a failing run that names a syntax
 * error it reads the file before repairing it.
 */
function afterEdit(v, profile, { path, shownText, test }) {
  const lastEdit = lastCall(v, 'search_replace');
  const readBack = lastCall(v, 'read_file', (a) => a.path === path) > lastEdit;
  const editResult = v.results[lastEdit] ?? '';
  if (profile === 'careful' && !readBack && !editResult.includes(shownText)) return read(path);
  if (lastCall(v, 'shell') < lastEdit) return shell(test);
  return null;
}

/** Follow `chain` one file per response, skipping a hop whose body (and next import) is already visible. */
function trace({ entry, chain, fix, test }) {
  return (v, profile) => {
    if (lastCall(v, 'read_file', (a) => a.path === entry) < 0) return read(entry);
    for (const hop of chain) {
      const visible = v.seen(hop.body) && (!hop.next || v.seen(hop.next));
      if (!visible && lastCall(v, 'read_file', (a) => a.path === hop.file) < 0) return read(hop.file);
    }
    if (lastCall(v, 'search_replace') < 0) return edit(fix.path, fix.search, fix.replace);
    return afterEdit(v, profile, { path: fix.path, shownText: fix.replace, test }) ?? done;
  };
}

const jsTrace = {
  id: 'js-import-trace',
  prompt:
    "report([1.005, 2]) in src/report.js should return 'Total: $3.01' but returns 'Total: $3.00'. Find and fix the bug, then run the tests with `node --test`.",
  files: {
    'package.json': JSON.stringify({ name: 'shop', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
    'src/report.js':
      "import { formatTotal } from './format.js';\n\nexport function report(prices) {\n  const sum = prices.reduce((a, b) => a + b, 0);\n  return `Total: ${formatTotal(sum)}`;\n}\n",
    'src/format.js':
      "import { roundCents } from './money.js';\n\nexport function formatTotal(value) {\n  const cents = roundCents(value);\n  return `$${(cents / 100).toFixed(2)}`;\n}\n",
    'src/money.js':
      '// Floating-point sums like 3.005 land just under the half cent.\nexport function roundCents(value) {\n  return Math.floor(value * 100);\n}\n',
    'test/report.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { report } from '../src/report.js';\n\ntest('rounds to the nearest cent', () => {\n  assert.equal(report([1.005, 2]), 'Total: $3.01');\n  assert.equal(report([1, 2]), 'Total: $3.00');\n});\n",
  },
  grade: (cwd) => passes('node --test', cwd),
};
jsTrace.policy = trace({
  entry: 'src/report.js',
  chain: [
    { file: 'src/format.js', body: 'roundCents(value)', next: "'./money.js'" },
    { file: 'src/money.js', body: 'Math.floor(value * 100)' },
  ],
  fix: {
    path: 'src/money.js',
    search: 'Math.floor(value * 100)',
    replace: 'Math.round((value + Number.EPSILON) * 100)',
  },
  test: 'node --test',
});

const pyTrace = {
  id: 'py-import-trace',
  prompt:
    'report([1.005, 2]) in shop/report.py should return "Total: $3.01" but returns "Total: $3.00". Find and fix the bug, then run the tests with `python3 -m unittest`.',
  files: {
    'shop/__init__.py': '',
    'shop/report.py':
      'from .format import format_total\n\n\ndef report(prices):\n    total = sum(prices)\n    return f"Total: {format_total(total)}"\n',
    'shop/format.py':
      'from .money import round_cents\n\n\ndef format_total(value):\n    cents = round_cents(value)\n    return f"${cents / 100:.2f}"\n',
    'shop/money.py': 'import math\n\n\ndef round_cents(value):\n    return math.floor(value * 100)\n',
    'test_report.py':
      'import unittest\n\nfrom shop.report import report\n\n\nclass ReportTest(unittest.TestCase):\n    def test_rounds(self):\n        self.assertEqual(report([1.005, 2]), "Total: $3.01")\n        self.assertEqual(report([1, 2]), "Total: $3.00")\n',
  },
  grade: (cwd) => passes('python3 -m unittest -q', cwd),
};
pyTrace.policy = trace({
  entry: 'shop/report.py',
  chain: [
    { file: 'shop/format.py', body: 'round_cents(value)', next: '.money' },
    { file: 'shop/money.py', body: 'math.floor(value * 100)' },
  ],
  fix: { path: 'shop/money.py', search: 'math.floor(value * 100)', replace: 'round(value * 100 + 1e-9)' },
  test: 'python3 -m unittest -q',
});

// The first edit drops a closing parenthesis, as a model that leaks or truncates edit text does.
const syntaxSlip = {
  id: 'syntax-slip',
  prompt: 'slugify("  Hello  World ") in src/slug.js should return "hello-world". Fix it and run `node --test`.',
  files: {
    'package.json': JSON.stringify({ name: 'slug', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
    'src/slug.js': "export function slugify(text) {\n  return text.toLowerCase().replace(/ /g, '-');\n}\n",
    'test/slug.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/slug.js';\n\ntest('slugify', () => {\n  assert.equal(slugify('  Hello  World '), 'hello-world');\n});\n",
  },
  grade: (cwd) => passes('node --test', cwd),
};
const SLIP_SEARCH = "return text.toLowerCase().replace(/ /g, '-');";
const SLIP_BROKEN = "return text.trim().toLowerCase().replace(/\\s+/g, '-';";
const SLIP_FIXED = "return text.trim().toLowerCase().replace(/\\s+/g, '-');";
syntaxSlip.policy = (v, profile) => {
  if (lastCall(v, 'read_file', (a) => a.path === 'src/slug.js') < 0) return read('src/slug.js');
  const edits = v.calls.filter((call) => call.function?.name === 'search_replace').length;
  if (edits === 0) return edit('src/slug.js', SLIP_SEARCH, SLIP_BROKEN);
  if (edits === 1) {
    const lastEdit = lastCall(v, 'search_replace');
    const reported = (v.results[lastEdit] ?? '').includes('no longer parses');
    const testedAfter = lastCall(v, 'shell') > lastEdit;
    const readAfterTest = lastCall(v, 'read_file') > lastCall(v, 'shell') && testedAfter;
    // Told by the edit itself: repair at once. Otherwise find out from the test run, then look.
    if (reported || readAfterTest) return edit('src/slug.js', SLIP_BROKEN, SLIP_FIXED);
    if (!testedAfter) return shell('node --test');
    return read('src/slug.js');
  }
  return afterEdit(v, profile, { path: 'src/slug.js', shownText: SLIP_FIXED, test: 'node --test' }) ?? done;
};

// "Run the project's checks": a model that does not know them looks them up first.
const checks = {
  id: 'project-checks',
  prompt: "Make clamp in src/clamp.js also accept lo > hi by swapping them, then run the project's checks.",
  files: {
    'package.json':
      JSON.stringify(
        { name: 'clamp', type: 'module', scripts: { test: 'node --test', lint: 'node scripts/lint.mjs' } },
        null,
        2,
      ) + '\n',
    'scripts/lint.mjs':
      "import fs from 'node:fs';\nif (/\\t/.test(fs.readFileSync('src/clamp.js', 'utf8'))) { console.error('tabs'); process.exit(1); }\n",
    'src/clamp.js': 'export function clamp(value, lo, hi) {\n  return Math.min(Math.max(value, lo), hi);\n}\n',
    'test/clamp.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/clamp.js';\n\ntest('clamp', () => {\n  assert.equal(clamp(5, 0, 3), 3);\n  assert.equal(clamp(5, 3, 0), 3);\n});\n",
  },
  grade: (cwd) => passes('node --test && node scripts/lint.mjs', cwd),
};
const CLAMP_SEARCH = '  return Math.min(Math.max(value, lo), hi);';
const CLAMP_FIX = '  if (lo > hi) [lo, hi] = [hi, lo];\n  return Math.min(Math.max(value, lo), hi);';
checks.policy = (v, profile) => {
  if (lastCall(v, 'read_file', (a) => a.path === 'src/clamp.js') < 0) return read('src/clamp.js');
  if (lastCall(v, 'search_replace') < 0) return edit('src/clamp.js', CLAMP_SEARCH, CLAMP_FIX);
  const known = /Project checks[^\n]*npm (run )?test/.test(v.system) || v.seen('"lint"');
  if (!known) return read('package.json');
  return (
    afterEdit(v, profile, { path: 'src/clamp.js', shownText: 'if (lo > hi)', test: 'npm test && npm run lint' }) ?? done
  );
};

export const TASKS = [jsTrace, pyTrace, syntaxSlip, checks];
