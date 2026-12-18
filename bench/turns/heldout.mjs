// Held-out tasks for bench/turns: ordinary coding chores written without reference to any
// harness change, so a gain that shows only on the targeted set in tasks.mjs reads as fitting
// the benchmark rather than as a general improvement. They have no scripted policy: the offline
// simulator skips them, and only live runs (run.mjs) measure them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const passes = (command, cwd) =>
  spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', timeout: 60_000 }).status === 0;
const readIn = (cwd, file) => {
  try {
    return fs.readFileSync(path.join(cwd, file), 'utf8');
  } catch {
    return '';
  }
};
const pkg = (name, scripts) => JSON.stringify({ name, type: 'module', scripts }, null, 2) + '\n';

const rename = {
  id: 'rename-symbol',
  set: 'heldout',
  prompt:
    'Rename the function getUserName to displayName everywhere in this project. Behaviour must stay the same and the tests must pass.',
  files: {
    'package.json': pkg('names', { test: 'node --test' }),
    'src/users.js': 'export function getUserName(user) {\n  return `${user.first} ${user.last}`.trim();\n}\n',
    'src/greeting.js':
      "import { getUserName } from './users.js';\n\nexport function greet(user) {\n  return `Hello, ${getUserName(user)}!`;\n}\n",
    'src/badge.js':
      "import { getUserName as name } from './users.js';\n\nexport function badge(user) {\n  return `[${name(user).toUpperCase()}]`;\n}\n",
    'test/names.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greeting.js';\nimport { badge } from '../src/badge.js';\n\ntest('greet and badge', () => {\n  const ada = { first: 'Ada', last: 'Lovelace' };\n  assert.equal(greet(ada), 'Hello, Ada Lovelace!');\n  assert.equal(badge(ada), '[ADA LOVELACE]');\n});\n",
  },
  grade: (cwd) =>
    passes('node --test', cwd) &&
    ['src/users.js', 'src/greeting.js', 'src/badge.js', 'test/names.test.js'].every(
      (file) => !readIn(cwd, file).includes('getUserName'),
    ) &&
    readIn(cwd, 'src/users.js').includes('export function displayName'),
};

const INTERVAL_TEST =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mergeIntervals } from '../src/intervals.js';\n\ntest('merges overlapping and touching intervals', () => {\n  assert.deepEqual(mergeIntervals([[1, 3], [3, 5], [7, 8]]), [[1, 5], [7, 8]]);\n});\n\ntest('accepts unsorted input', () => {\n  assert.deepEqual(mergeIntervals([[6, 9], [1, 2], [2, 4]]), [[1, 4], [6, 9]]);\n});\n\ntest('leaves the input alone', () => {\n  const input = [[4, 5], [1, 2]];\n  mergeIntervals(input);\n  assert.deepEqual(input, [[4, 5], [1, 2]]);\n});\n";
const failingTest = {
  id: 'failing-test',
  set: 'heldout',
  prompt: '`npm test` fails. Fix the code, not the tests.',
  files: {
    'package.json': pkg('intervals', { test: 'node --test' }),
    'src/intervals.js':
      'export function mergeIntervals(intervals) {\n  const out = [];\n  for (const [start, end] of intervals) {\n    const last = out[out.length - 1];\n    if (last && start < last[1]) last[1] = Math.max(last[1], end);\n    else out.push([start, end]);\n  }\n  return out;\n}\n',
    'test/intervals.test.js': INTERVAL_TEST,
  },
  grade: (cwd) => passes('node --test', cwd) && readIn(cwd, 'test/intervals.test.js') === INTERVAL_TEST,
};

const DISCOUNT_CHECK = [
  'from shop.cart import Cart',
  'from shop.invoice import render',
  'c = Cart()',
  'c.add("tea", 4.0, 5)',
  'assert abs(c.total() - 20.0) < 1e-9',
  'assert "Discount" not in render(c)',
  'c.apply_discount(10)',
  'assert abs(c.total() - 18.0) < 1e-9, c.total()',
  'lines = render(c).splitlines()',
  'assert "Discount: -2.00" in lines, lines',
  'assert lines.index("Discount: -2.00") < lines.index("Total: 18.00"), lines',
].join('\n');
const pyFeature = {
  id: 'py-feature',
  set: 'heldout',
  prompt:
    'Add a percentage discount to the cart: Cart.apply_discount(percent) lowers Cart.total(), and the invoice shows a line "Discount: -X.XX" right above the "Total:" line when a discount is set. Add a test for it.',
  files: {
    'shop/__init__.py': '',
    'shop/cart.py':
      'class Cart:\n    def __init__(self):\n        self.items = []\n\n    def add(self, name, price, qty=1):\n        self.items.append((name, price, qty))\n\n    def subtotal(self):\n        return sum(price * qty for _, price, qty in self.items)\n\n    def total(self):\n        return self.subtotal()\n',
    'shop/invoice.py':
      'def render(cart):\n    lines = [f"{name} x{qty}: {price * qty:.2f}" for name, price, qty in cart.items]\n    lines.append(f"Total: {cart.total():.2f}")\n    return "\\n".join(lines)\n',
    'tests/__init__.py': '',
    'tests/test_invoice.py':
      'import unittest\n\nfrom shop.cart import Cart\nfrom shop.invoice import render\n\n\nclass InvoiceTest(unittest.TestCase):\n    def test_total(self):\n        cart = Cart()\n        cart.add("tea", 4.0, 2)\n        self.assertIn("Total: 8.00", render(cart))\n',
  },
  grade: (cwd) =>
    passes('python3 -m unittest -q', cwd) &&
    spawnSync('python3', ['-I', '-c', `import sys; sys.path.insert(0, '.')\n${DISCOUNT_CHECK}`], { cwd }).status ===
      0 &&
    /discount/i.test(readIn(cwd, 'tests/test_invoice.py') + fs.readdirSync(path.join(cwd, 'tests')).join(' ')),
};

const docsSync = {
  id: 'docs-sync',
  set: 'heldout',
  prompt:
    "The README's Usage section no longer matches the options bin/cli.js accepts. Update the README so it lists exactly the options the CLI takes, with what each does.",
  files: {
    'package.json': JSON.stringify({ name: 'tidy', type: 'module', bin: { tidy: 'bin/cli.js' } }, null, 2) + '\n',
    'bin/cli.js':
      "#!/usr/bin/env node\nimport { parseArgs } from 'node:util';\n\nconst { values } = parseArgs({\n  options: {\n    input: { type: 'string', short: 'i' }, // file to read, default stdin\n    width: { type: 'string', short: 'w' }, // wrap column, default 80\n    'dry-run': { type: 'boolean' }, // print the result instead of writing it\n    quiet: { type: 'boolean', short: 'q' }, // no summary line\n  },\n});\nconsole.log(JSON.stringify(values));\n",
    'README.md':
      '# tidy\n\nWraps and tidies text files.\n\n## Usage\n\n```\ntidy [options]\n```\n\n- `-i, --input <file>`: file to read (default stdin)\n- `-o, --output <file>`: file to write\n- `--verbose`: print every change\n\n## License\n\nMIT\n',
  },
  grade: (cwd) => {
    const readme = readIn(cwd, 'README.md');
    const usage = readme.split('## Usage')[1]?.split('## License')[0] ?? '';
    return (
      ['--input', '--width', '--dry-run', '--quiet'].every((flag) => usage.includes(flag)) &&
      !usage.includes('--output') &&
      !usage.includes('--verbose') &&
      readme.includes('## License')
    );
  },
};

export const HELDOUT_TASKS = [rename, failingTest, pyFeature, docsSync];
