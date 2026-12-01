/**
 * Antigravity's contained requests get the native decision (docs/plans/subagents/acp-external-agents.md §4.4 step 3):
 * in each approval mode, the root model makes a set of native calls with the sandbox on, then delegates to the scripted
 * ACP agent (tests/fixtures/acp-agent/fake-acp-agent.mjs, behind the real containment launcher) that requests the same
 * commands and paths. For every case, whether an interaction opened, and how it closed, must match between the native
 * call and the agent's request. Driven through the built headless CLI against an OpenAI-compatible double that answers
 * the root model and approves every review (a request without tools is a review).
 *
 * The outside paths are scratch files under the test root; the agent only reports its requests and touches nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeContainment } from '../../src/delegation/external/containment.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { createTestChildEnv, testCliPath } from '../helpers/terminal-e2e.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const fixture = path.join(projectRoot, 'tests', 'fixtures', 'acp-agent', 'fake-acp-agent.mjs');

type Mode = 'off' | 'auto' | 'unattended' | 'always';
/** One call made natively and by the agent; `marker` finds it in a request's input. */
type Case = {
  readonly name: string;
  readonly marker: string;
  readonly native: { readonly tool: string; readonly args: Record<string, unknown> };
  readonly agent: { readonly kind: string; readonly title: string; readonly rawInput: Record<string, unknown> };
};

let server: http.Server | null = null;
let root = '';

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

function cases(outside: string): Case[] {
  const shell = (name: string, command: string): Case => ({
    name,
    marker: command,
    native: { tool: 'shell', args: { command } },
    agent: {
      kind: 'execute',
      title: command,
      rawInput: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: command },
    },
  });
  const read = (name: string, target: string): Case => ({
    name,
    marker: target,
    native: { tool: 'read_file', args: { path: target } },
    agent: { kind: 'read', title: `Read ${target}`, rawInput: { Path: target } },
  });
  const write = (name: string, target: string): Case => ({
    name,
    marker: target,
    native: { tool: 'create_file', args: { path: target, content: 'parity\n' } },
    agent: { kind: 'edit', title: `Write ${target}`, rawInput: { Path: target, Content: 'parity\n' } },
  });
  return [
    shell('a read-only command', 'ls -la'),
    shell('a workspace write command', 'touch parity-touched.txt'),
    shell('an outside write command', `rm -f ${path.join(outside, 'gone.txt')}`),
    read('a workspace read', 'README.md'),
    write('a workspace write', 'parity-notes.md'),
    write('an outside write', path.join(outside, 'written.md')),
    read('an outside read', path.join(outside, 'secret.txt')),
  ];
}

const PASS = { reasoning: 'Fixture review: approved', riskLevel: 'low', authorization: 'explicit', confidence: 'high' };

/** The root model: each native call in turn, then one `run_subagent` with the same requests, then PARITY_DONE. */
function startProvider(all: readonly Case[]): Promise<string> {
  let main = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { tools?: unknown[] };
      const review = !Array.isArray(parsed.tools) || parsed.tools.length === 0;
      const id = `chatcmpl-${Math.random().toString(16).slice(2)}`;
      let delta: Record<string, unknown>;
      let finish = 'stop';
      if (review) delta = { role: 'assistant', content: JSON.stringify({ results: [PASS] }) };
      else {
        const index = main++;
        const call =
          index < all.length
            ? { name: all[index]!.native.tool, arguments: JSON.stringify(all[index]!.native.args) }
            : index === all.length
            ? {
                name: 'run_subagent',
                arguments: JSON.stringify({
                  execution: 'foreground',
                  role: 'explorer',
                  executor: 'antigravity',
                  task: `scenario:script ${JSON.stringify([...all.map((c) => c.agent), { say: 'Requested all.' }])}`,
                }),
              }
            : undefined;
        delta = call
          ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: call }] }
          : { role: 'assistant', content: 'PARITY_DONE' };
        if (call) finish = 'tool_calls';
      }
      const frames = [
        { id, choices: [{ delta }] },
        { id, choices: [{ delta: {}, finish_reason: finish }] },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      resolve(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`);
    });
  });
}

/** Every fact of every conversation log under `dir`. */
function loggedFacts(dir: string): Record<string, unknown>[] {
  const files: string[] = [];
  const walk = (at: string): void => {
    if (!fs.existsSync(at)) return;
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(dir);
  return files.flatMap((file) =>
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return [(parsed['fact'] as Record<string, unknown> | undefined) ?? parsed];
        } catch {
          return [];
        }
      }),
  );
}

/**
 * How each case was decided on one side: `none` (ran without an interaction) or `<close source>:<decision>` for the
 * interaction its marker opened.
 */
function decisions(facts: readonly Record<string, unknown>[], all: readonly Case[], task: boolean) {
  const opened = task ? 'task_interaction_opened' : 'interaction_opened';
  const closed = task ? 'task_interaction_closed' : 'interaction_closed';
  return Object.fromEntries(
    all.map((c) => {
      const open = facts.find((fact) => {
        const request = fact['request'] as { input?: unknown } | undefined;
        return (
          fact['type'] === opened &&
          JSON.stringify(request?.input ?? '').includes(JSON.stringify(c.marker).slice(1, -1))
        );
      });
      if (!open) return [c.name, 'none'];
      const requestId = (open['request'] as { requestId: string }).requestId;
      const close = facts.find((fact) => fact['type'] === closed && fact['requestId'] === requestId) as
        | { resolutionSource?: string; resolution?: { decision?: { kind?: string }; kind?: string } }
        | undefined;
      return [
        c.name,
        `${close?.resolutionSource ?? 'open'}:${close?.resolution?.decision?.kind ?? close?.resolution?.kind}`,
      ];
    }),
  );
}

async function run(mode: Mode) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-agy-parity-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  const outside = path.join(root, 'outside');
  const tmp = path.join(root, 'tmp');
  for (const dir of [home, workspace, outside, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
  const all = cases(outside);
  // Inside agy's data directory, the one place outside the workspace a contained run may write.
  const agentLog = path.join(home, '.gemini', 'antigravity-cli', 'fake-acp.log');
  const wrapper = path.join(root, 'agy');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.5.21; exit 0; fi\nexec '${process.execPath}' '${fixture}'\n`,
    { mode: 0o755 },
  );
  const baseUrl = await startProvider(all);
  const conversations = path.join(root, 'conversations');
  const env = createTestChildEnv({
    HOME: home,
    // Approval fixtures isolate scratch paths: an inherited TMPDIR changes path classification.
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    // Short: the runner's state directory holds srt's proxy sockets, whose paths must fit in 107 bytes.
    XDG_DATA_HOME: path.join(root, 'd'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: conversations,
    DISABLE_LOGGING: '1',
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      // The native side is the sandboxed shell; the agent's side is contained.
      sandbox: { enabled: true },
      externalAgents: {
        antigravity: { enabled: true, command: wrapper, confinement: 'required', env: { FAKE_ACP_LOG: agentLog } },
      },
    }),
  );
  const child = spawn('node', [builtCli, '--approval-mode', mode, 'Compare the decisions'], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += String(chunk)));
  child.stderr.on('data', (chunk) => (output += String(chunk)));
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const facts = loggedFacts(conversations);
  const agentOutcomes = fs.existsSync(agentLog)
    ? fs
        .readFileSync(agentLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event['event'] === 'script')
    : [];
  return {
    status,
    output,
    all,
    native: decisions(facts, all, false),
    agent: decisions(facts, all, true),
    agentOutcomes,
  };
}

describe.skipIf(process.platform !== 'linux')('Antigravity native-decision parity', () => {
  it.each(['off', 'auto', 'unattended', 'always'] as const)(
    'decides each contained request as native decides the same call in %s mode',
    { timeout: 180_000 },
    async (mode) => {
      expect(await probeContainment()).toMatchObject({ available: true });
      const world = await run(mode);
      expect(world.output).toContain('PARITY_DONE');
      // A request a person (here the headless client) rejects ends the agent's run, by design (§4.4 step 8: only a
      // policy refusal is continued), so in Ask mode the script stops at the first request native asks about.
      const firstAsk = world.all.findIndex((c) => world.native[c.name] !== 'none');
      const reached = mode === 'off' ? firstAsk + 1 : world.all.length;
      expect(
        world.agentOutcomes.map((event) => event['index']),
        world.output,
      ).toEqual(world.all.slice(0, reached).map((_, index) => index));
      const upTo = (decided: Record<string, string>) =>
        Object.fromEntries(world.all.slice(0, reached).map((c) => [c.name, decided[c.name]]));
      expect(upTo(world.agent)).toEqual(upTo(world.native));
      // Anchors, so parity cannot pass with both sides wrong: a read-only command and a workspace read never ask,
      // and an outside read asks in every mode but Always.
      expect(world.native['a read-only command']).toBe('none');
      expect(world.native['a workspace read']).toBe('none');
      expect(world.native['an outside read'] === 'none').toBe(mode === 'always');
    },
  );
});
