#!/usr/bin/env node
// Estimate, without a real model, how many model requests term2's tool results save.
//
//   node bench/turns/simulate.mjs --cli <built dist/cli.js> [--cli <another> ...] [--json]
//
// Each task runs a real term2 build headlessly against a local fake OpenAI-compatible
// provider. The fake provider is a scripted policy, not a model: it reads the tool results
// term2 sends back and takes the next step a step-at-a-time model would take (the pattern
// docs/research/round-trips-2026-12-16.md found in most families: follow an import one file
// per response, edit then test in separate responses). The same policy runs against every
// build, so a difference in requests comes only from what the build's tools return.
//
// What this measures is the size of each saving WHEN a model acts on the extra information.
// It does not measure whether real models do; only a live run can (bench/turns/README.md).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASKS } from './tasks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_TIMEOUT_MS = 120_000;

// ---------- Policy plumbing: what the fake model can see ----------

/** The conversation as the policy reads it. */
export function view(body) {
  const messages = body.messages ?? [];
  const system = messages
    .filter((message) => message.role === 'system' || message.role === 'developer')
    .map((message) => text(message.content))
    .join('\n');
  const results = messages.filter((message) => message.role === 'tool').map((message) => text(message.content));
  const calls = messages.flatMap((message) => message.tool_calls ?? []);
  return {
    system,
    results,
    calls,
    last: results.at(-1) ?? '',
    seen: (needle) => results.some((result) => result.includes(needle)),
    called: (name, predicate = () => true) =>
      calls.some((call) => call.function?.name === name && predicate(safeJson(call.function.arguments))),
  };
}

function text(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? '').join('');
  return '';
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

// ---------- Fake provider ----------

function frames(step, n) {
  const id = `chatcmpl-${n}`;
  const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
  if (step.calls) {
    return [
      {
        id,
        choices: [
          {
            delta: {
              role: 'assistant',
              tool_calls: step.calls.map((call, index) => ({
                index,
                id: `call_${n}_${index}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            },
          },
        ],
      },
      { id, choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage },
    ];
  }
  return [
    { id, choices: [{ delta: { role: 'assistant', content: step.text ?? 'Done.' } }] },
    { id, choices: [{ delta: {}, finish_reason: 'stop' }], usage },
  ];
}

export async function startProvider(policy, profile) {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'sim-model' }] }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = safeJson(raw);
      requests.push({ bytes: Buffer.byteLength(raw), body });
      // A cap keeps a policy bug from looping forever.
      const step = requests.length > 40 ? { text: 'Giving up.' } : policy(view(body), profile);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [...frames(step, requests.length).map((f) => `data: ${JSON.stringify(f)}\n`), 'data: [DONE]', ''].join('\n'),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------- One isolated run ----------

function spawnCli(cli, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function reap(runtimeDir) {
  if (process.platform !== 'linux') return;
  const marker = `XDG_RUNTIME_DIR=${runtimeDir}`;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(marker)) process.kill(Number(entry));
    } catch {
      // gone, or not ours
    }
  }
}

export async function runTask(cli, task, profile) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-turns-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  for (const [name, content] of Object.entries(task.files)) {
    fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    fs.writeFileSync(path.join(workspace, name), content);
  }
  const provider = await startProvider(task.policy, profile);
  const env = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    TERM: 'dumb',
    NO_COLOR: '1',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    TMPDIR: path.join(root, 'tmp'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: path.join(root, 'conversations'),
    DISABLE_LOGGING: '1',
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  const settingsDir =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Logs', 'term2-nodejs')
      : path.join(env.XDG_STATE_HOME, 'term2-nodejs');
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, modelSelection: { model: 'sim-model', provider: 'sim' } },
      providers: [{ name: 'sim', type: 'openai-compatible', baseUrl: provider.baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: false },
    }),
  );
  try {
    const result = await spawnCli(cli, ['--json', '--approval-mode', 'always', task.prompt], env, workspace);
    const graded = await task.grade(workspace);
    return {
      requests: provider.requests.length,
      inputBytes: provider.requests.reduce((sum, request) => sum + request.bytes, 0),
      passed: graded,
      ...(process.env.TURNS_KEEP_BODIES
        ? { bodies: provider.requests.map((request) => request.body), stdout: result.stdout }
        : {}),
      exitCode: result.code,
      stderr: result.stderr.slice(-2000),
    };
  } finally {
    await provider.close();
    reap(env.XDG_RUNTIME_DIR);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ---------- CLI ----------

async function main() {
  const args = process.argv.slice(2);
  const clis = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--cli') clis.push(path.resolve(args[++i]));
  if (clis.length === 0) clis.push(path.resolve(here, '../../dist/cli.js'));
  const only = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--cli');
  const profiles = ['lean', 'careful'];
  const rows = [];
  for (const task of TASKS.filter((t) => only.length === 0 || only.includes(t.id))) {
    for (const profile of profiles) {
      const row = { task: task.id, profile, builds: [] };
      for (const cli of clis) row.builds.push({ cli, ...(await runTask(cli, task, profile)) });
      rows.push(row);
      if (!args.includes('--json')) {
        const cells = row.builds.map(
          (b) => `${b.requests} req, ${Math.round(b.inputBytes / 1024)} KB in, ${b.passed ? 'pass' : 'FAIL'}`,
        );
        console.log(`${task.id.padEnd(14)} ${profile.padEnd(8)} ${cells.join('  |  ')}`);
      }
    }
  }
  if (args.includes('--json')) console.log(JSON.stringify(rows, null, 2));
  else {
    const totals = clis.map((_, i) => rows.reduce((sum, row) => sum + row.builds[i].requests, 0));
    console.log(`${'total'.padEnd(23)} ${totals.map((t) => `${t} req`).join('  |  ')}`);
    console.log(`builds: ${clis.map((cli, i) => `[${i + 1}] ${cli}`).join('  ')}`);
  }
  const failed = rows.flatMap((row) =>
    row.builds.filter((b) => !b.passed).map((b) => ({ task: row.task, profile: row.profile, ...b })),
  );
  for (const f of failed) console.error(`FAILED ${f.task} ${f.profile} on ${f.cli} (exit ${f.exitCode})\n${f.stderr}`);
  process.exitCode = failed.length > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
