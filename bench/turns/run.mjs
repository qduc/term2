#!/usr/bin/env node
// Live turn count: run each fixture task with real coding-agent CLIs and count the model
// requests each needed, with pass/fail from the task's own tests.
//
//   node bench/turns/run.mjs --harness term2,claude,codex --runs 3 [--model <id>] [--effort <level>] [--label main]
//                            [--set targeted,heldout|real|all] [task-id ...]
//
// Three task sets: "targeted" (tasks.mjs) was written to exercise particular harness changes,
// "heldout" (heldout.mjs) holds ordinary chores written without them in mind, and "real"
// (real.mjs) holds already-fixed issues from outside repositories, graded by the real fix's tests.
// Report them separately: a gain on the targeted set alone may only fit the benchmark. --set takes
// a comma list; the default is targeted,heldout, and "all" adds real, which needs network for its
// one-time setup and takes far longer per run.
//
// Uses whatever CLIs and logins already exist on this machine; it signs in to nothing.
// Each run gets a fresh copy of the fixture in a temporary directory. Results go to stdout as
// a table (pass rate and cost per solved task first; see score.mjs) and to
// bench/turns/results/<timestamp>-<label>-<pid>/results.json, with each run's raw
// output saved beside it, so concurrent invocations never share a folder.
//
// Override a harness command with --cmd name='template', where {prompt} is replaced by the
// shell-quoted prompt, {model} by --model and {effort} by --effort. Pass --effort (low, medium,
// high...) when comparing cost: without it each harness sends its own reasoning default, and
// reasoning was most of the output-token gap in round 3. A custom harness needs a parser below, or its
// request count reads as unknown (the pass/fail still counts).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASKS } from './tasks.mjs';
import { HELDOUT_TASKS } from './heldout.mjs';
import { REAL_TASKS } from './real.mjs';
import { scoreTable } from './score.mjs';

const SETS = {
  targeted: TASKS.map((t) => ({ set: 'targeted', ...t })),
  heldout: HELDOUT_TASKS,
  real: REAL_TASKS,
};

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_TIMEOUT_MINUTES = 15;

const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const jsonLines = (text) =>
  text
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

// requests: model requests the run made. Each parser reads the CLI's own machine output.
// Status: term2 and claude are documented formats; the others are best effort and untested here.
const HARNESSES = {
  term2: {
    cmd: 'term2 --json --approval-mode always {modelFlag} {effortFlag} {prompt}',
    modelFlag: '-m {model}',
    effortFlag: '--reasoning {effort}',
    parse: (out) => {
      const summary = jsonLines(out).find((event) => event.type === 'run_summary');
      const tokens = summary?.tokens ?? {};
      return {
        requests: summary?.requests?.completed ?? null,
        inputTokens: tokens.input ?? null,
        cachedTokens: tokens.cacheRead ?? null,
        outputTokens: tokens.output ?? null,
        reasoningTokens: tokens.reasoning ?? null,
        failedRequests: jsonLines(out).filter((e) => e.type === 'cost_update' && e.record?.outcome !== 'completed')
          .length,
      };
    },
  },
  claude: {
    cmd: 'claude -p --output-format json --dangerously-skip-permissions {modelFlag} {prompt}',
    modelFlag: '--model {model}',
    parse: (out) => {
      const result = jsonLines(out).findLast((event) => event.type === 'result') ?? {};
      const usage = result.usage ?? {};
      const input =
        usage.input_tokens !== undefined
          ? usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
          : null;
      return { requests: result.num_turns ?? null, inputTokens: input };
    },
  },
  codex: {
    cmd: 'codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox {modelFlag} {effortFlag} {prompt}',
    modelFlag: '-m {model}',
    effortFlag: '-c model_reasoning_effort={effort}',
    // One "turn" in codex is the whole task; count completed model responses instead.
    parse: (out) => {
      const events = jsonLines(out);
      const responses = events.filter((e) =>
        /response\.completed|token_count/.test(e.type ?? e.msg?.type ?? ''),
      ).length;
      const usage = events.findLast((e) => e.type === 'turn.completed')?.usage;
      return { requests: responses || null, inputTokens: usage?.input_tokens ?? null };
    },
  },
  gemini: {
    cmd: 'gemini --yolo --output-format json {modelFlag} -p {prompt}',
    modelFlag: '-m {model}',
    parse: (out) => {
      const start = out.indexOf('{');
      let doc = {};
      try {
        doc = JSON.parse(out.slice(start));
      } catch {
        // not JSON
      }
      const models = Object.values(doc.stats?.models ?? {});
      const sum = (pick) => (models.length ? models.reduce((n, m) => n + (pick(m) ?? 0), 0) : null);
      return { requests: sum((m) => m.api?.totalRequests), inputTokens: sum((m) => m.tokens?.prompt) };
    },
  },
  opencode: {
    cmd: 'opencode run --format json {modelFlag} {prompt}',
    modelFlag: '-m {model}',
    parse: (out) => {
      const steps = jsonLines(out).filter((e) => e.type === 'step_finish' || e.part?.type === 'step-finish').length;
      return { requests: steps || null, inputTokens: null };
    },
  },
  pi: {
    cmd: 'pi --mode json {modelFlag} {effortFlag} -p {prompt}',
    modelFlag: '--model {model}',
    effortFlag: '--thinking {effort}',
    parse: (out) => {
      const ends = jsonLines(out).filter(
        (e) => e.type === 'message_end' && (e.message?.role ?? 'assistant') === 'assistant',
      );
      // Input as term2 counts it: fresh input plus cache reads and writes.
      const usages = ends.map((e) => e.message?.usage).filter((u) => typeof u?.input === 'number');
      const total = (pick) => (usages.length ? usages.reduce((n, u) => n + (pick(u) ?? 0), 0) : null);
      return {
        requests: ends.length || null,
        inputTokens: total((u) => u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)),
        cachedTokens: total((u) => u.cacheRead),
        outputTokens: total((u) => u.output),
      };
    },
  },
};

function run(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function option(args, name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const harnesses = option(args, '--harness', 'term2').split(',');
  const runs = Number(option(args, '--runs', '1'));
  const model = option(args, '--model', '');
  // The same reasoning effort for every harness; without it each sends its own default.
  const effort = option(args, '--effort', '');
  const overrides = Object.fromEntries(
    args.flatMap((arg, i) => (args[i - 1] === '--cmd' ? [arg.split(/=(.*)/s).slice(0, 2)] : [])),
  );
  const set = option(args, '--set', 'targeted,heldout');
  const label = option(args, '--label', harnesses.join('+')).replace(/[^\w-]+/g, '_');
  const valued = new Set(['--harness', '--runs', '--model', '--effort', '--cmd', '--set', '--label']);
  const only = args.filter((arg, i) => !arg.startsWith('--') && !valued.has(args[i - 1]));
  const setNames = set === 'all' ? Object.keys(SETS) : set.split(',');
  const unknown = setNames.filter((name) => !SETS[name]);
  if (unknown.length) throw new Error(`Unknown --set ${unknown.join(',')}; use targeted, heldout, real or all`);
  const pool = setNames.flatMap((name) => SETS[name]);
  const tasks = pool.filter((task) => only.length === 0 || only.includes(task.id));
  for (const task of tasks) await task.setup?.();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(here, 'results', `${stamp}-${label}-${process.pid}`);
  fs.mkdirSync(outDir, { recursive: true });

  const rows = [];
  for (const task of tasks) {
    for (const name of harnesses) {
      const harness = HARNESSES[name] ?? { parse: () => ({ requests: null, inputTokens: null }) };
      const template = overrides[name] ?? harness.cmd;
      if (!template) throw new Error(`No command for harness ${name}; pass --cmd ${name}='...'`);
      if (effort && !harness.effortFlag && !template.includes('{effort}')) {
        throw new Error(`Harness ${name} has no reasoning-effort flag; put {effort} in its --cmd or drop --effort`);
      }
      for (let n = 1; n <= runs; n++) {
        const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `turns-${task.id}-`)));
        if (task.createWorkspace) task.createWorkspace(workspace);
        for (const [file, content] of Object.entries(task.files ?? {})) {
          fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
          fs.writeFileSync(path.join(workspace, file), content);
        }
        const prompt = typeof task.prompt === 'function' ? task.prompt() : task.prompt;
        const command = template
          .replace('{modelFlag}', model && harness.modelFlag ? harness.modelFlag.replace('{model}', quote(model)) : '')
          .replace('{model}', quote(model))
          .replace(
            '{effortFlag}',
            effort && harness.effortFlag ? harness.effortFlag.replace('{effort}', quote(effort)) : '',
          )
          .replace('{effort}', quote(effort))
          .replace('{prompt}', quote(prompt));
        const started = Date.now();
        const result = await run(command, workspace, (task.timeoutMinutes ?? RUN_TIMEOUT_MINUTES) * 60_000);
        const parsed = harness.parse(result.stdout);
        const base = path.join(outDir, `${task.id}.${name}.${label}.${n}`);
        // The run's changes, saved before grading touches the workspace, so it can be regraded.
        if (fs.existsSync(path.join(workspace, '.git'))) {
          spawnSync('git', ['add', '-A', '-N', '.'], { cwd: workspace });
          const root = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: workspace, encoding: 'utf8' });
          const diff = spawnSync('git', ['diff', '--binary', root.stdout.trim().split('\n')[0]], {
            cwd: workspace,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
          });
          fs.writeFileSync(`${base}.diff`, diff.stdout ?? '');
        }
        const graded = task.gradeDetail ? task.gradeDetail(workspace) : { full: task.grade(workspace) };
        if (graded.log) fs.writeFileSync(`${base}.grade.log`, graded.log);
        const row = {
          task: task.id,
          set: task.set,
          label,
          harness: name,
          run: n,
          passed: graded.full,
          ...(graded.issue === undefined ? {} : { passedIssue: graded.issue }),
          requests: parsed.requests,
          inputTokens: parsed.inputTokens,
          ...(parsed.cachedTokens == null ? {} : { cachedTokens: parsed.cachedTokens }),
          ...(parsed.outputTokens == null ? {} : { outputTokens: parsed.outputTokens }),
          ...(parsed.reasoningTokens == null ? {} : { reasoningTokens: parsed.reasoningTokens }),
          ...(parsed.failedRequests == null ? {} : { failedRequests: parsed.failedRequests }),
          seconds: Math.round((Date.now() - started) / 1000),
          exitCode: result.code,
        };
        rows.push(row);
        // Rewritten after every run, so a killed invocation still leaves the grades it reached.
        fs.writeFileSync(
          path.join(outDir, 'results.json'),
          JSON.stringify({ model, effort: effort || 'harness default', runs, label, set, rows }, null, 2),
        );
        fs.writeFileSync(`${base}.out`, `$ ${command}\n${result.stdout}\n--- stderr\n${result.stderr}`);
        fs.rmSync(workspace, { recursive: true, force: true });
        console.log(
          `${task.id.padEnd(16)} ${name.padEnd(9)} run ${n}: ${row.passed ? 'pass' : 'FAIL'}${
            row.passedIssue === undefined ? '' : ` (issue tests: ${row.passedIssue ? 'pass' : 'FAIL'})`
          }, ${row.requests ?? '?'} requests, ${row.inputTokens ?? '?'} input tokens, ${row.seconds}s`,
        );
      }
    }
  }
  console.log(`\n${scoreTable(rows)}`);
  console.log(`\nraw output: ${outDir}`);
}

await main();
