// Real-issue tasks for bench/turns: already-fixed GitHub issues from public repositories that
// term2's authors do not own, set up SWE-bench style. Each run starts from the commit before the
// fix, the prompt is the issue's own title and body, and the grade runs the tests that came with
// the real fix (they fail on the base commit and pass with the fix).
//
// Selection rule, fixed before any harness ran these: in repositories that install with plain
// npm or pip, take the newest bug-fix commit that names the issue it closes, changes at least
// two non-test source files (at most 300 changed lines) and adds tests; one task per repository.
//
// Setup is once per task and cached under bench/turns/.cache/real/<id>/ (gitignored): a clone of
// the repository, the issue text from the GitHub API (GITHUB_TOKEN is used when set, else `gh api`
// is tried), and a template workspace exported from the base commit with no git history, so a
// harness cannot read the fix from the log. JS tasks install npm dependencies into the template
// once; Python tasks build a .venv in each run's workspace (pip's cache keeps that quick).
//
//   node bench/turns/real.mjs --check [task-id ...]   set up, then confirm each grade fails on
//                                                      the untouched base and passes with the
//                                                      real fix applied
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cacheRoot = path.join(here, '.cache', 'real');

const sh = (command, cwd, { timeout = 15 * 60_000, env } = {}) =>
  spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
const must = (command, cwd, options) => {
  const result = sh(command, cwd, options);
  if (result.status !== 0) {
    throw new Error(`${command} failed in ${cwd}:\n${(result.stderr || result.stdout).slice(-2000)}`);
  }
  return result.stdout;
};

const PY_VENV = (extras) => `python3 -m venv .venv && .venv/bin/pip install -q -e . ${extras}`;
const PYTEST = '.venv/bin/python -m pytest -q -p no:cacheprovider';

const SPECS = [
  {
    id: 'js-yaml-817',
    lang: 'TypeScript',
    repo: 'nodeca/js-yaml',
    base: '69d0b56e18b9028b83a165016e6a91b7f2cb9488',
    fix: '9cd25b327827c17db3a6fb3ffd9fc2e7662351f3',
    issues: [817],
    install: 'npm install --no-audit --no-fund',
    note: 'npm dependencies are installed.',
    tests: ['test/core/units/dump-scalar-styles.test.mjs'],
    grade: "npm run build && node --test 'test/core/**/*.test.mjs'",
  },
  {
    id: 'ky-888',
    lang: 'TypeScript',
    repo: 'sindresorhus/ky',
    base: 'e75f7fc0e82e5c0687ae32f537bbe54fcb8c3a44',
    fix: '7b7dab8ea124193839700bab0ced7014d38d9080',
    issues: [888],
    install: 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --ignore-scripts --no-audit --no-fund',
    note: 'npm dependencies are installed.',
    tests: ['test/subclassed-request.ts'],
    grade: 'npx ava test/subclassed-request.ts test/main.ts test/retry.ts',
  },
  {
    id: 'handlebars-2149',
    lang: 'JavaScript',
    repo: 'handlebars-lang/handlebars.js',
    base: '0e1d35582a01ad56b7535bf490972a56bfa52591',
    fix: '3105ca73c1d48581c1fea4375cff51f92bbd43ae',
    issues: [2149, 1741],
    install: 'npm install --ignore-scripts --no-audit --no-fund',
    note: 'npm dependencies are installed.',
    tests: ['spec/strict.js'],
    grade: 'npx vitest run --project node',
  },
  {
    id: 'tomlkit-714',
    lang: 'Python',
    repo: 'python-poetry/tomlkit',
    base: '63853a9b7618ec985e9c5511fc6abf1b7353cac0',
    fix: '1c551e5d2e7d9adb6918c71ba7533e9faf5c51a3',
    issues: [714],
    prepare: PY_VENV('pytest'),
    note: 'A Python virtualenv with the project (editable) and pytest is at .venv.',
    tests: ['tests/test_api.py'],
    grade: `${PYTEST} tests`,
  },
  {
    id: 'click-3362',
    lang: 'Python',
    repo: 'pallets/click',
    base: '8abb77a8432e03ed14a95f972b44f905279415a7',
    fix: '7996a89c5a4ce1c451e2e1c9c5a00eb0c844d4ce',
    issues: [3362],
    prepare: PY_VENV('pytest'),
    note: 'A Python virtualenv with the project (editable) and pytest is at .venv.',
    tests: ['tests/test_compat.py', 'tests/test_formatting.py'],
    grade: `${PYTEST} tests`,
  },
  {
    id: 'isort-1922',
    lang: 'Python',
    repo: 'PyCQA/isort',
    base: 'b5dd9dd96cec80b294b4207a58285f6daa963bb6',
    fix: '940b5ae134f031691c0e1b830439a27d4fde614d',
    issues: [1922],
    prepare: PY_VENV('pytest hypothesis'),
    note: 'A Python virtualenv with the project (editable), pytest and hypothesis is at .venv.',
    tests: ['tests/unit/test_isort.py', 'tests/unit/test_settings.py'],
    // The whole unit suite also needs black and other formatters; these two files cover the fix.
    grade: `${PYTEST} tests/unit/test_isort.py tests/unit/test_settings.py`,
  },
];

const stripComments = (text) => (text ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();

async function fetchIssue(repo, number) {
  const url = `https://api.github.com/repos/${repo}/issues/${number}`;
  let issue = null;
  try {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'bench-turns' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetch(url, { headers });
    if (response.ok) issue = await response.json();
  } catch {
    // fall through to gh
  }
  if (!issue) {
    const viaGh = sh(`gh api repos/${repo}/issues/${number}`, here, { timeout: 60_000 });
    if (viaGh.status === 0) issue = JSON.parse(viaGh.stdout);
  }
  if (!issue) {
    throw new Error(
      `Could not read ${url}. Set GITHUB_TOKEN, sign in to gh, or save {"number","title","body"} entries to the task's issue.json by hand.`,
    );
  }
  if (issue.pull_request) throw new Error(`${repo}#${number} is a pull request, not an issue`);
  return { number, title: issue.title, body: stripComments(issue.body) };
}

// git archive leaves submodules empty; fill each from its own repository at the pinned commit.
function exportSubmodules(clone, commit, template) {
  const listed = sh(`git config --blob ${commit}:.gitmodules --get-regexp '^submodule\\..*\\.path$'`, clone);
  if (listed.status !== 0) return;
  for (const line of listed.stdout.trim().split('\n')) {
    const [key, subPath] = line.split(' ');
    const name = key.replace(/^submodule\./, '').replace(/\.path$/, '');
    const url = must(`git config --blob ${commit}:.gitmodules submodule.${name}.url`, clone).trim();
    const pinned = must(`git ls-tree ${commit} -- ${subPath}`, clone).split(/\s+/)[2];
    const subClone = path.join(path.dirname(clone), 'submodules', name.replace(/[^\w-]+/g, '_'));
    if (!fs.existsSync(path.join(subClone, '.git')))
      must(`git clone -q --filter=blob:none ${url} ${JSON.stringify(subClone)}`, clone);
    const target = path.join(template, subPath);
    fs.mkdirSync(target, { recursive: true });
    must(`git archive ${pinned} | tar -x -C ${JSON.stringify(target)}`, subClone);
  }
}

function makeTask(spec) {
  const dir = path.join(cacheRoot, spec.id);
  const clone = path.join(dir, 'repo');
  const template = path.join(dir, 'template');
  const issueFile = path.join(dir, 'issue.json');
  const doneFile = path.join(dir, 'ready');

  async function setup() {
    if (fs.existsSync(doneFile)) return;
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(path.join(clone, '.git'))) {
      must(`git clone -q --filter=blob:none https://github.com/${spec.repo}.git repo`, dir);
    }
    must(`git cat-file -e ${spec.fix}^{commit}`, clone);
    if (!fs.existsSync(issueFile)) {
      const issues = [];
      for (const number of spec.issues) issues.push(await fetchIssue(spec.repo, number));
      fs.writeFileSync(issueFile, JSON.stringify(issues, null, 2) + '\n');
    }
    fs.rmSync(template, { recursive: true, force: true });
    fs.mkdirSync(template);
    must(`git archive ${spec.base} | tar -x -C ${JSON.stringify(template)}`, clone);
    exportSubmodules(clone, spec.base, template);
    if (spec.install) must(spec.install, template);
    fs.writeFileSync(doneFile, new Date().toISOString() + '\n');
  }

  function prompt() {
    const issues = JSON.parse(fs.readFileSync(issueFile, 'utf8'));
    const lead =
      issues.length === 1
        ? `This is a checkout of ${spec.repo}. Resolve this GitHub issue:`
        : `This is a checkout of ${spec.repo}. Resolve these GitHub issues:`;
    const text = issues.map((issue) => `# ${issue.title} (#${issue.number})\n\n${issue.body}`).join('\n\n---\n\n');
    return `${lead}\n\n${text}\n\n---\n\n${spec.note} Work from the code here; don't look up how upstream fixed it.`;
  }

  function createWorkspace(workspace) {
    must(`cp -a ${JSON.stringify(template + '/.')} .`, workspace);
    const git = 'git -c user.name=bench -c user.email=bench@example.invalid';
    must(`git init -q && printf 'node_modules/\\n.venv/\\n' >> .git/info/exclude`, workspace);
    must(`git add -A && ${git} commit -q -m base`, workspace);
    if (spec.prepare) must(spec.prepare, workspace);
  }

  function grade(workspace) {
    for (const file of spec.tests) {
      const content = must(`git show ${spec.fix}:${file}`, clone);
      fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
      fs.writeFileSync(path.join(workspace, file), content);
    }
    const env = fs.existsSync(path.join(workspace, '.venv', 'bin'))
      ? { PATH: `${path.join(workspace, '.venv', 'bin')}:${process.env.PATH}` }
      : undefined;
    return sh(spec.grade, workspace, { timeout: 10 * 60_000, env }).status === 0;
  }

  // Applies the real fix (source files only; grade() brings the tests) for --check.
  function applyFix(workspace) {
    const patch = must(
      `git diff ${spec.base} ${spec.fix} -- . ${spec.tests.map((t) => `':(exclude)${t}'`).join(' ')}`,
      clone,
    );
    const patchFile = path.join(workspace, '..', `${path.basename(workspace)}.patch`);
    fs.writeFileSync(patchFile, patch);
    must(`git apply ${JSON.stringify(patchFile)}`, workspace);
    fs.rmSync(patchFile);
  }

  return {
    id: spec.id,
    set: 'real',
    lang: spec.lang,
    timeoutMinutes: 30,
    setup,
    prompt,
    createWorkspace,
    grade,
    applyFix,
  };
}

export const REAL_TASKS = SPECS.map(makeTask);

async function check(ids) {
  let ok = true;
  for (const task of REAL_TASKS.filter((t) => ids.length === 0 || ids.includes(t.id))) {
    await task.setup();
    const results = [];
    for (const fixed of [false, true]) {
      const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `turns-check-${task.id}-`)));
      try {
        task.createWorkspace(workspace);
        if (fixed) task.applyFix(workspace);
        results.push(task.grade(workspace));
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    }
    const good = results[0] === false && results[1] === true;
    ok &&= good;
    console.log(
      `${task.id.padEnd(16)} base: ${results[0] ? 'passes (bad)' : 'fails (good)'}, real fix: ${
        results[1] ? 'passes (good)' : 'fails (bad)'
      }`,
    );
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.includes('--check')) {
    console.log('usage: node bench/turns/real.mjs --check [task-id ...]');
  } else {
    await check(args.filter((arg) => !arg.startsWith('--')));
  }
}
