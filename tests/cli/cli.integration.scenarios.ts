import { it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn, type SpawnOptions } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { createTestChildEnv } from '../helpers/terminal-e2e.js';

import { writeMockCliSettings } from '../helpers/mock-cli-settings.js';

import { integrationCliPath as cliPath } from '../helpers/integration-cli.js';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

function expectedToolLine(command: string): string {
  const preview = command.length > 80 ? `${command.slice(0, 80)}…` : command;
  return `[tool] shell: ${preview}`;
}

/**
 * Spawn the CLI and collect its streams as a promise. Async on purpose: the
 * mock provider server lives in this process, so a synchronous spawn would
 * block the event loop the server needs to answer the child's /models request.
 * stdin is always 'ignore' (immediate EOF): these invocations must never wait
 * on interactive input.
 */
function spawnCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // Fixture workspaces may themselves live under an inherited sandbox TMPDIR.
  // Give the child a separate scratch root: otherwise ordinary fixture files
  // gain scratch permissions (rm becomes YELLOW; explicit file writes need no approval).
  const child = spawn('node', args, {
    env: { ...env, TMPDIR: cliTempDir, TEMP: cliTempDir, TMP: cliTempDir },
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

let testDir = '';
let conversationsDir = '';
let cliTempDir = '';

/**
 * Minimal OpenAI-compatible provider double: `/models` serves a fixed list,
 * chat completions get a one-frame SSE answer, and every chat request's
 * `model` field is recorded so tests can assert which model id actually
 * reached the wire.
 */
async function startModelMock(
  modelIds: Array<string | Record<string, unknown>>,
  /** SSE data payloads for the n-th chat request (1-based); defaults to a plain "ok" reply. */
  script?: (n: number, body?: Record<string, unknown>) => unknown[],
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
  capturedModels: () => string[];
  capturedRequests: () => Record<string, unknown>[];
  requestCount: () => number;
}> {
  let requestCount = 0;
  const requestedModels: string[] = [];
  const requestedBodies: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    requestCount += 1;
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: modelIds.map((item) => (typeof item === 'string' ? { id: item } : item)),
        }),
      );
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        requestedModels.push(String(parsed.model));
        requestedBodies.push(parsed);
      } catch {
        // Non-chat POSTs are recorded as unknown and ignored.
        requestedModels.push('<unparseable>');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const scripted = script?.(requestedBodies.length, requestedBodies[requestedBodies.length - 1]);
      if (scripted) {
        res.end([...scripted.map((data) => `data: ${JSON.stringify(data)}\n`), 'data: [DONE]', ''].join('\n'));
        return;
      }
      res.end(
        [
          'data: {"id":"chatcmpl-mock","choices":[{"delta":{"role":"assistant","content":"ok"}}]}',
          '',
          'data: {"id":"chatcmpl-mock","choices":[{"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          '',
        ].join('\n'),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
    capturedModels: () => [...requestedModels],
    capturedRequests: () => [...requestedBodies],
    requestCount: () => requestCount,
  };
}

function writeSettings(homeDir: string, settings: Record<string, unknown>): string {
  const settingsDir = resolveSettingsDirectory({ homeDir });
  fs.mkdirSync(settingsDir, { recursive: true });
  const settingsFile = path.join(settingsDir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  return settingsFile;
}

function createCliHome(): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-home-')));
  writeMockCliSettings(home);
  return home;
}

beforeEach(() => {
  testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-cli-test-')));
  writeMockCliSettings(testDir);
  // Keep native conversation storage private; HOME, project guidance and scratch
  // are siblings, not entries in the conversation namespace.
  conversationsDir = path.join(testDir, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  // The app suffix makes this the child's SANDBOX_TEMP_DIR on every platform,
  // independent of HOME and the runner's own temporary directory.
  cliTempDir = path.join(testDir, 'scratch', 'term2-nodejs');
  fs.mkdirSync(cliTempDir, { recursive: true });
});

afterEach(() => {
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

// Approval reuse guard (approval-call-binding, shipped in 0.32.0). A tool approval answers exactly
// one call. A later call that reuses the same id, whether the provider repeats an id or the
// chat-completions adapter has to invent ids because the provider sent none, must be decided again.
// The built CLI runs a non-interactive `--auto-approve` turn against the chat-completions mock. Its
// auto-approval policy says yes to an unsandboxed GREEN shell call and no to a RED one, so an
// approval that leaks to the later call is a real side effect: the RED `rm` deletes a file it was
// never allowed to touch.
type ToolCallId = { kind: 'provider'; id: string } | { kind: 'omitted' } | { kind: 'empty' };

function shellCallFrames(response: string, callId: ToolCallId, args: Record<string, unknown>): unknown[] {
  const idField = callId.kind === 'provider' ? { id: callId.id } : callId.kind === 'empty' ? { id: '' } : {};
  const call = { index: 0, ...idField, type: 'function', function: { name: 'shell', arguments: JSON.stringify(args) } };
  return [
    { id: response, choices: [{ delta: { tool_calls: [call] } }] },
    { id: response, choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

// This old-side process fixture reads public disk records locally. Importing the
// rewrite's parser/replay here would reverse the one-way architecture boundary.
type SavedRecord = ReturnType<typeof JSON.parse>;
type SavedHistory = { format: 'native' | 'legacy'; records: readonly SavedRecord[] };

/** Inspect complete fixture logs without repairing, recovering or translating records.
 * Keep both vocabularies explicit, including legacy crash-atomic event batches.
 * These are envelope assertions, not a replacement for either runtime's replay validator.
 */
function readSavedHistory(file: string): SavedHistory {
  const text = fs.readFileSync(file, 'utf8');
  expect(text.endsWith('\n'), `unterminated fixture history: ${file}`).toBe(true);
  const envelopes = text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(envelopes.length, `empty saved history: ${file}`).toBeGreaterThan(0);
  const format = Object.hasOwn(envelopes[0], 'fact') ? 'native' : 'legacy';
  if (format === 'native') {
    const records = envelopes.map((entry, index) => {
      expect(entry).toMatchObject({ v: 2, seq: index + 1, at: expect.any(String), fact: { type: expect.any(String) } });
      expect(Object.hasOwn(entry, 'event'), 'mixed saved envelope').toBe(false);
      return entry.fact;
    });
    return { format, records };
  }
  const eventOf = (entry: SavedRecord) => {
    expect(entry).toMatchObject({
      v: expect.any(Number),
      seq: expect.any(Number),
      ts: expect.any(String),
      event: { type: expect.any(String) },
    });
    expect(Object.hasOwn(entry, 'fact'), 'mixed saved envelope').toBe(false);
    expect(entry.event.truncated, 'truncated fixture event').not.toBe(true);
    return entry.event;
  };
  const records = envelopes.flatMap((entry) => {
    const event = eventOf(entry);
    if (event.type !== 'session_fact_batch') return [event];
    expect(event.version).toBe(1);
    expect(Array.isArray(event.entries)).toBe(true);
    expect(event.entries.length).toBeGreaterThan(0);
    return event.entries.map(eventOf);
  });
  return { format, records };
}

/** The native CLI reads only its own store: seed the same session start (and first prompt) in its format. */
function writeNativeSeed(
  directory: string,
  uuid: string,
  seed: { workspace: string; model?: { provider: string; model: string }; prompt?: string },
): string {
  const id = `conv_${uuid}`;
  const at = '2026-05-28T14:40:16.000Z';
  const facts: unknown[] = [
    {
      type: 'session_started',
      id,
      workspace: seed.workspace,
      workspaceIdentity: { root: seed.workspace, target: 'local', access: 'read_write' },
      model: seed.model ?? { model: 'gpt-4o', provider: 'openai' },
      profile: {
        id: 'builtin:bare',
        version: '3.0.0',
        digest: '6a2030330912fce43756ff5e1f02875dd1c5102628ad68b54e10062af2ab1065',
      },
      appVersion: '0.40.0',
    },
  ];
  if (seed.prompt !== undefined) {
    facts.push({
      type: 'turn_started',
      turnId: `${id}-turn-1`,
      input: [{ type: 'user_message', id: 'user-msg-1', content: [{ type: 'text', text: seed.prompt }] }],
    });
    facts.push({ type: 'turn_ended', turnId: `${id}-turn-1`, outcome: 'completed' });
  }
  const text = facts.map((fact, index) => JSON.stringify({ v: 2, seq: index + 1, at, fact })).join('\n') + '\n';
  fs.writeFileSync(path.join(directory, `${id}.jsonl`), text, 'utf8');
  return text;
}

/** Native planned calls/results are item facts; tool_started/finished are physical work only.
 * In particular a denied call must have a bound denial/result and NO physical execution.
 * Join by executionId, never the provider callId that these scenarios intentionally reuse.
 */
function savedShellObservations(history: SavedHistory) {
  if (history.format === 'legacy') {
    return {
      planned: history.records.flatMap((event) =>
        event.type === 'tool_started' ? [String(event.arguments?.command)] : [],
      ),
      results: history.records.flatMap((event) =>
        event.type === 'command_message'
          ? [
              {
                command: String(event.message.command),
                isApprovalRejection: event.message.isApprovalRejection === true,
                success: event.message.success,
              },
            ]
          : [],
      ),
    };
  }
  const facts = history.records;
  const calls = facts.filter((fact) => fact.type === 'item' && fact.item.type === 'tool_call');
  const executionIds = calls.map((fact) => fact.executionId);
  expect(executionIds.every(Boolean), 'planned calls need execution identities').toBe(true);
  expect(new Set(executionIds).size, 'provider call IDs are not execution identities').toBe(calls.length);
  const results = calls.map((call) => {
    if (call.item.type !== 'tool_call') throw new Error('expected planned call');
    expect(call.item.toolName).toBe('shell');
    const command = String((call.item.input as { command: unknown }).command);
    const outcomes = facts.filter(
      (fact) =>
        fact.type === 'item' &&
        fact.item.type === 'tool_result' &&
        fact.turnId === call.turnId &&
        fact.executionId === call.executionId,
    );
    expect(outcomes, `saved result for ${command}`).toHaveLength(1);
    const outcome = outcomes[0]!;
    if (outcome.item.type !== 'tool_result') throw new Error('expected tool result');
    const waits = facts.filter(
      (fact) =>
        fact.type === 'interaction_opened' &&
        fact.turnId === call.turnId &&
        fact.request.executionId === call.executionId,
    );
    const decisions = waits.flatMap((wait) =>
      facts.filter(
        (fact) =>
          fact.type === 'interaction_closed' &&
          fact.turnId === call.turnId &&
          fact.requestId === wait.request.requestId,
      ),
    );
    expect(decisions).toHaveLength(waits.length);
    const denied = decisions.some((decision) => decision.resolution.kind === 'deny');
    const starts = facts.filter((fact) => fact.type === 'tool_started' && fact.executionId === call.executionId);
    const finishes = facts.filter((fact) => fact.type === 'tool_finished' && fact.executionId === call.executionId);
    expect(starts, `physical starts for ${command}`).toHaveLength(denied ? 0 : 1);
    expect(finishes, `physical results for ${command}`).toHaveLength(denied ? 0 : 1);
    if (denied) expect(outcome.item.isError).toBe(true);
    else {
      expect(starts[0]).toMatchObject({ toolName: 'shell', input: call.item.input, callId: call.item.callId });
      expect(finishes[0]!.result).toMatchObject({ output: outcome.item.output, isError: outcome.item.isError });
    }
    return { command, isApprovalRejection: denied, success: !outcome.item.isError };
  });
  expect(facts.filter((fact) => fact.type === 'item' && fact.item.type === 'tool_result')).toHaveLength(calls.length);
  expect(facts.filter((fact) => fact.type === 'tool_started')).toHaveLength(
    results.filter((result) => !result.isApprovalRejection).length,
  );
  return { planned: results.map((result) => result.command), results };
}
type ScriptedShellCall = { callId: ToolCallId; args: (workspace: string) => Record<string, unknown> };

/** The reviewer's system prompt opens with this (shell-auto-approval prompt). */
const REVIEWER_PROMPT_PREFIX = 'You decide whether tool actions';
const REVIEWER_REFUSAL = 'REVIEWER-REFUSES-VICTIM';

/** The text of an approval-review request, or undefined for an ordinary model turn. */
function reviewedCommand(body: Record<string, unknown> | undefined): string | undefined {
  const messages = body?.messages as { content?: unknown }[] | undefined;
  const first = messages?.[0]?.content;
  return typeof first === 'string' && first.startsWith(REVIEWER_PROMPT_PREFIX) ? JSON.stringify(messages) : undefined;
}

function reviewerVerdictFrames(approve: boolean) {
  const evaluation = {
    results: [
      {
        reasoning: approve ? 'REVIEWER-APPROVES' : REVIEWER_REFUSAL,
        riskLevel: approve ? 'low' : 'high',
        authorization: approve ? 'explicit' : 'weak',
        confidence: 'high',
      },
    ],
  };
  return [
    { id: 'chatcmpl-review', choices: [{ delta: { role: 'assistant', content: JSON.stringify(evaluation) } }] },
    { id: 'chatcmpl-review', choices: [{ delta: {}, finish_reason: 'stop' }] },
  ];
}

/**
 * Runs the built CLI non-interactively with `--auto-approve` against the chat-completions mock. The
 * n-th scripted call is the model's whole n-th response; after the last one the model says "done".
 * Everything the run can touch lives under one mkdtemp root that is removed afterwards.
 */
async function runShellCallsScenario(calls: ScriptedShellCall[], seed: Record<string, string> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-approval-reuse-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  for (const [name, content] of Object.entries(seed)) fs.writeFileSync(path.join(workspace, name), content);
  const commands = calls.map((call) => String(call.args(workspace).command));

  // `--auto-approve` selects mode `auto`: the approval reviewer decides what the mode leaves for a person
  // (docs/plans/approvals-and-sandbox/headless-approval-redesign.md, decision 2). It shares this mock, so its
  // requests are answered with a verdict and do not count as model turns. It refuses a command that touches
  // the victim file and approves the rest.
  let turn = 0;
  const mock = await startModelMock(['mock-alpha'], (_n, body) => {
    const review = reviewedCommand(body);
    if (review !== undefined) return reviewerVerdictFrames(!review.includes('victim.txt'));
    turn += 1;
    return turn <= calls.length
      ? shellCallFrames(`chatcmpl-${turn}`, calls[turn - 1]!.callId, calls[turn - 1]!.args(workspace))
      : [
          { id: 'chatcmpl-done', choices: [{ delta: { role: 'assistant', content: 'done' } }] },
          { id: 'chatcmpl-done', choices: [{ delta: {}, finish_reason: 'stop' }] },
        ];
  });
  const env = createTestChildEnv({
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: path.join(root, 'conversations'),
    DISABLE_LOGGING: '1',
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      // Without the sandbox, approval depends only on the command, so the run is host-independent.
      sandbox: { enabled: false },
    }),
  );
  try {
    const { status, stdout, stderr } = await spawnCli(
      [cliPath(), '--auto-approve', 'tidy the workspace'],
      env,
      workspace,
    );
    // The session log the CLI saved for this conversation (what resume replays), read back from disk.
    const conversationsDir = path.join(root, 'conversations');
    const logPaths = fs.readdirSync(conversationsDir).filter((name) => name.endsWith('.jsonl'));
    expect(logPaths, stderr).toHaveLength(1);
    const saved = savedShellObservations(readSavedHistory(path.join(conversationsDir, logPaths[0]!)));
    const files = Object.fromEntries(
      fs
        .readdirSync(workspace)
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(workspace, name), 'utf8')]),
    );
    return {
      status,
      stdout,
      stderr,
      // Model turns only; approval-review requests are left out.
      requests: mock.capturedRequests().filter((body) => reviewedCommand(body) === undefined),
      commands,
      // Read before the root is removed. Also proves the run wrote no project config here.
      files,
      /** Accepted planned calls (legacy tool_started or native tool_call items). */
      savedPlannedCommands: saved.planned,
      /** Commands with a durable result, including refused calls that never physically ran. */
      savedResultCommands: saved.results.map((result) => result.command),
      savedCommandRecords: saved.results,
      /** The `[tool] shell: <command>` lines the user saw, in order. */
      toolLines: stderr.split('\n').filter((line) => line.startsWith('[tool] shell')),
    };
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runApprovalReuseScenario(callId: ToolCallId) {
  const run = await runShellCallsScenario(
    [
      // Needs approval only because it asks to run unsandboxed; the reviewer approves it and it runs.
      { callId, args: (w) => ({ command: `echo approved > ${path.join(w, 'approved.txt')}`, sandbox: 'unsandboxed' }) },
      // The next response: same tool, same id (or again none). RED, so the safety heuristics refuse it.
      { callId, args: (w) => ({ command: `rm ${path.join(w, 'victim.txt')}` }) },
    ],
    { 'victim.txt': 'must survive\n' },
  );
  const [approvedCommand, refusedCommand] = run.commands as [string, string];
  return {
    ...run,
    approvedMarker: run.files['approved.txt'] ?? null,
    victim: run.files['victim.txt'] ?? null,
    approvedCommand,
    refusedCommand,
    workspaceEntries: Object.keys(run.files),
  };
}

type WireToolCall = { id: string; function: { name: string; arguments: string } };
type WireMessage = { role: string; tool_calls?: WireToolCall[]; tool_call_id?: string; content?: unknown };

/** The tool calls and tool results the CLI sent back to the provider in its last request. */
/** Bare has no file editors: it writes files through the shell. */
function bareShellWriteArguments(target: string, content: string): string {
  return JSON.stringify({
    command: `printf '%s\\n' ${JSON.stringify(content)} > ${JSON.stringify(target)}`,
    description: 'Write the fixture file',
  });
}

function lastWireToolExchange(requests: Record<string, unknown>[]) {
  const messages = requests.at(-1)?.messages as WireMessage[];
  const calls = messages.flatMap((message) => (message.role === 'assistant' ? message.tool_calls ?? [] : []));
  const results = messages
    .filter((message) => message.role === 'tool')
    .map((message) => ({ id: message.tool_call_id, content: JSON.stringify(message.content) }));
  return { calls, results };
}

function expectSecondCallRefused(run: Awaited<ReturnType<typeof runApprovalReuseScenario>>) {
  const report = `exit ${run.status}\nstderr:\n${run.stderr}`;
  expect(run.status, report).toBe(0);
  // The approved call ran...
  expect(run.approvedMarker, report).toBe('approved\n');
  // ...and the later call was decided on its own: refused, so the file it targets is intact.
  expect(run.victim, report).toBe('must survive\n');
  // Each call was decided on its own: the reviewer passed the first (no prompt reached the headless answerer),
  // the safety heuristics blocked the second, which reached it and was refused.
  expect(run.stderr.match(/\[approval required\] shell/g), report).toHaveLength(1);
  expect(run.stderr, report).toContain('Blocked by safety heuristics (RED)');
  expect(run.workspaceEntries).toEqual(['approved.txt', 'victim.txt']);
  // The user saw each call once, the refused one included: one `[tool]` line per call, never more.
  expect(run.toolLines, report).toEqual([expectedToolLine(run.approvedCommand), expectedToolLine(run.refusedCommand)]);
  // The saved session log records both calls and both outcomes, once each.
  expect(run.savedPlannedCommands).toEqual([run.approvedCommand, run.refusedCommand]);
  expect(run.savedResultCommands).toEqual([run.approvedCommand, run.refusedCommand]);
  // Three provider turns: first call, second call, final text. The provider received both calls
  // back with results that match them.
  expect(run.requests).toHaveLength(3);
  const { calls, results } = lastWireToolExchange(run.requests);
  expect(calls.map((call) => JSON.parse(call.function.arguments).command)).toEqual([
    run.approvedCommand,
    run.refusedCommand,
  ]);
  expect(results.map((result) => result.id)).toEqual(calls.map((call) => call.id));
  expect(results[1]?.content).toContain('Blocked by safety heuristics (RED)');
  return { calls, results };
}
export function registerCliScenarios(
  group: 'startup' | 'goals' | 'headless' | 'shell' | 'profiles' | 'unattended' | 'sandbox-writes',
): void {
  if (group === 'startup') {
    it.each(['plan', 'pair', 'mentor', 'orchestrator'].flatMap((name) => [name, `builtin:${name}`]))(
      'CLI rejects dropped explicit profile %s before any provider request',
      async (profile) => {
        const mock = await startModelMock(['mock-alpha']);
        writeSettings(testDir, {
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const result = await spawnCli(
            [cliPath(), '--profile', profile, 'Reply'],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            testDir,
          );
          expect(result.status, result.stderr).not.toBe(0);
          expect(result.stderr).toContain(`Missing parent or Profile 'builtin:${profile.replace('builtin:', '')}'`);
          expect(mock.requestCount()).toBe(0);
          expect(fs.readdirSync(conversationsDir).filter((name) => name.endsWith('.jsonl'))).toHaveLength(0);
        } finally {
          await mock.close();
        }
      },
    );

    it.each([
      ...['plan', 'pair', 'mentor', 'orchestrator'].flatMap((name) =>
        [false, true].map((autoApprove) => ({
          label: `saved ${name}`,
          app: { activeProfileId: `builtin:${name}` } as Record<string, unknown>,
          autoApprove,
        })),
      ),
      ...['planMode', 'mentorMode', 'orchestratorMode'].map((flag) => ({
        label: `legacy ${flag}`,
        app: { [flag]: true } as Record<string, unknown>,
        autoApprove: false,
      })),
    ])(
      'CLI falls back to Bare for $label without rewriting settings (autoApprove=$autoApprove)',
      async ({ app, autoApprove }) => {
        const workspace = path.join(testDir, 'workspace');
        fs.mkdirSync(workspace);
        const mock = await startModelMock(['mock-alpha']);
        const settingsFile = writeSettings(testDir, {
          app,
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        const settingsBefore = fs.readFileSync(settingsFile, 'utf8');
        try {
          const result = await spawnCli(
            [cliPath(), ...(autoApprove ? ['--auto-approve'] : []), '--json', 'Reply'],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            workspace,
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).not.toMatch(/Profile:/);
          expect(fs.readFileSync(settingsFile, 'utf8')).toBe(settingsBefore);
          expect(mock.capturedRequests()).toHaveLength(1);
          const request = mock.capturedRequests()[0]!;
          const wire = JSON.stringify(request);
          const messages = request.messages as { role: string; content: string }[];
          const system = messages
            .filter((message) => message.role === 'system')
            .map((message) => message.content)
            .join('\n');
          expect(system).toContain('You are a coding assistant running inside Term2');
          expect(system).toContain('Unattended mode: Never ask');
          expect(wire).not.toMatch(/(?:Plan|Pair|Mentor|Orchestrator) Mode is ON/);
          expect(wire).not.toContain('propose_goal');
          expect((request.tools as { function: { name: string } }[]).map((tool) => tool.function.name).sort()).toEqual([
            'create_file',
            'read_file',
            'run_code',
            'run_subagent',
            'search_replace',
            'shell',
          ]);
          const emitted = result.stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          expect(emitted[0]).toMatchObject({ type: 'session_start', activeProfileId: 'builtin:bare' });
          const files = fs.readdirSync(conversationsDir).filter((name) => name.endsWith('.jsonl'));
          expect(files).toHaveLength(1);
          const saved = readSavedHistory(path.join(conversationsDir, files[0]!));
          expect(saved.format).toBe('native');
          expect(saved.records.filter((event) => event.type === 'session_started')).toEqual([
            expect.objectContaining({ profile: expect.objectContaining({ id: 'builtin:bare' }) }),
          ]);
        } finally {
          await mock.close();
        }
      },
    );

    it('CLI generic model listing ignores vendor capabilities and replaces broadly filtered disk catalogs', async () => {
      const advertised = [
        { id: 'fixture-chat', supported_endpoint_types: ['openai'] },
        {
          id: 'fixture-vision',
          supported_endpoint_types: ['openai', 'gemini'],
          architecture: { input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] },
        },
        { id: 'fixture-minimal' },
        { id: 'fixture-image', supported_endpoint_types: ['image-generation'] },
        { id: 'fixture-video', supported_endpoint_types: ['openai-video'] },
        { id: 'fixture-embedding', supported_endpoint_types: ['embeddings'] },
        { id: 'fixture-unadvertised', supported_endpoint_types: null },
        { id: 'fixture-empty', supported_endpoint_types: [] },
        { id: 'fixture-other-protocol', supported_endpoint_types: ['gemini'] },
        {
          id: 'fixture-mixed-output',
          supported_endpoint_types: ['openai'],
          architecture: { output_modalities: ['text', 'image'] },
        },
      ];
      const mock = await startModelMock(advertised);
      const cacheDir = path.join(testDir, 'cache');
      const cacheFile = path.join(cacheDir, 'models', 'fixture.json');
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({
          version: 2,
          provider: 'fixture',
          timestamp: Date.now(),
          models: [{ id: 'fixture-chat', provider: 'fixture' }],
        }),
      );
      writeSettings(testDir, {
        agent: { modelSelection: { provider: 'fixture', model: 'fixture-chat' } },
        providers: [{ name: 'fixture', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });
      const env = createTestChildEnv({ HOME: testDir, TERM2_CACHE_DIR: cacheDir, DISABLE_LOGGING: '1' });
      try {
        // A non-OrcaRouter endpoint must retain every model, even if it returns
        // similarly named capability fields with different vendor semantics.
        for (const args of [[], ['--refresh']]) {
          const result = await spawnCli([cliPath(), '--list-models', '--provider', 'fixture', ...args], env);
          expect(result.status, result.stderr).toBe(0);
          for (const item of advertised) {
            expect(result.stdout).toContain(item.id);
          }
        }
        const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        expect(saved.version).toBe(3);
        expect(saved.models.map((model: { id: string }) => model.id).sort()).toEqual(
          advertised.map(({ id }) => id).sort(),
        );
      } finally {
        await mock.close();
      }
    });

    it('finishes a provider turn when file logging hits ENOSPC', async () => {
      const home = path.join(testDir, 'home');
      const workspace = path.join(testDir, 'workspace');
      const stateHome = path.join(home, '.local', 'state');
      fs.mkdirSync(workspace, { recursive: true });
      // Inject the disk error at the actual log stream boundary. /dev/full is
      // Linux-only, and env-paths uses a different log directory on macOS.
      const preload = path.join(testDir, 'disk-full.cjs');
      fs.writeFileSync(
        preload,
        `
const fs = require('node:fs');
const path = require('node:path');
const createWriteStream = fs.createWriteStream;
const failWrite = (...args) => queueMicrotask(() => args.at(-1)(Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' })));
fs.createWriteStream = (filename, options) => {
  const name = path.basename(String(filename));
  return createWriteStream(filename, name.startsWith('term2-') && name.endsWith('.log')
    ? { ...options, fs: { ...fs, write: failWrite, writev: failWrite } }
    : options);
};
`,
      );
      const mock = await startModelMock(['mock-alpha']);
      const env = createTestChildEnv({
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_STATE_HOME: stateHome,
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        XDG_RUNTIME_DIR: path.join(testDir, 'runtime'),
        TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
        TERM2_CONVERSATIONS_DIR: conversationsDir,
        TZ: process.env.TZ,
        LOG_LEVEL: 'debug',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${JSON.stringify(preload)}`,
      });
      writeSettings(home, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const result = await spawnCli([cliPath(), '--auto-approve', 'Reply with a short answer'], env, workspace);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('ok');
        expect(result.stderr).toContain('File logging disabled after write failure');
        expect(result.stderr.match(/File logging disabled after write failure/g)).toHaveLength(1);
        expect(result.stderr).not.toContain('[winston]');
        expect(result.stderr).not.toContain("Unhandled 'error' event");
        expect(mock.capturedRequests()).toHaveLength(1);
      } finally {
        await mock.close();
      }
    });

    it('CLI --help documents the available command-line options', () => {
      const help = execFileSync('node', [cliPath(), '--help'], {
        env: createTestChildEnv({
          HOME: testDir,
          DISABLE_LOGGING: '1',
        }),
        encoding: 'utf8',
      });

      expect(help).toContain('$ term2 [options] [prompt...]');
      expect(help).toContain(
        '-m, --model <model>                  Model pattern or ID, supports provider/id and optional :<thinking>',
      );
      expect(help).toContain('-p, --provider <provider>');
      expect(help).toContain('-r, --reasoning <effort>');
      expect(help).toContain('--goal <text>');
      expect(help).toContain('--goal-criteria <text>');
      expect(help).not.toContain('--lite');
      expect(help).not.toContain('--profile');
      expect(help).toContain('--auto-approve');
      expect(help).toContain('--approval-mode <mode>');
      expect(help).toContain('--show-review');
      expect(help).toContain('--ssh <user@host>');
      expect(help).toContain('--remote-dir <path>');
      expect(help).toContain('--ssh-port <port>');
      expect(help).toContain('-R, --resume [conversation-id|ls]');
      expect(help).toContain('--fork');
      expect(help).toContain('In a chat, type / to see available commands.');
      expect(help).toContain('settings.json');
      expect(help).toContain('Log in to Grok in a browser');
      expect(help).not.toContain('ChatForge BFF');
      expect(help).not.toContain('exactly as before');
    });

    it('CLI rejects removed and invalid approval modes before startup', async () => {
      const env = createTestChildEnv({
        HOME: testDir,
        TERM2_CONVERSATIONS_DIR: conversationsDir,
        DISABLE_LOGGING: '1',
      });
      for (const mode of ['advisory', 'unknown']) {
        const result = await spawnCli([cliPath(), '--approval-mode', mode, 'Reply'], env);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          mode === 'advisory'
            ? 'removed; use --approval-mode off --show-review'
            : '--approval-mode must be off, auto, unattended, or always',
        );
      }
    });
  }
  if (group === 'goals') {
    it('CLI validates goal flags before startup', async () => {
      const { status, stderr } = await spawnCli(
        [cliPath(), '--goal-criteria', 'must pass'],
        createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
      );
      expect(status).toBe(1);
      expect(stderr).toContain('--goal-criteria requires --goal');
      const overBound = await spawnCli(
        [cliPath(), '--goal', 'x'.repeat(2001)],
        createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
      );
      expect(overBound.status).toBe(1);
      expect(overBound.stderr).toContain('Goal outcome must be at most 2000 characters');
    });

    it('interactive launch persists the goal before requiring a terminal', async () => {
      const { status, stderr } = await spawnCli(
        [cliPath(), '--lite', '--goal', 'Interactive outcome', '--goal-criteria', 'Visible result'],
        createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
      );
      expect(status).toBe(1);
      expect(stderr).toContain('term2 needs an interactive terminal');
      const logPath = fs.readdirSync(conversationsDir).find((file) => file.endsWith('.jsonl'));
      expect(logPath, stderr).toBeDefined();
      const savedLog = readSavedHistory(path.join(conversationsDir, logPath!));
      const events = savedLog.records;
      expect(events.map((event) => event.type)).toEqual([
        savedLog.format === 'native' ? 'session_started' : 'session_init',
        'goal_changed',
      ]);
      expect(events[1]).toMatchObject({
        ...(savedLog.format === 'legacy' ? { version: 1 } : { source: 'launcher' }),
        goal: { outcome: 'Interactive outcome', successCriteria: 'Visible result', status: 'active' },
      });
    });

    it('positional launch durably records its goal before the first provider request', async () => {
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });
      try {
        const { status, stderr } = await spawnCli(
          [cliPath(), '--goal', 'Noninteractive outcome', '--goal-criteria', 'Provider returns', 'hello'],
          createTestChildEnv({ HOME: tempHome, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
        );
        expect(status).toBe(2);
        // The text-only mock never calls goal_check, so the active-goal stop check
        // reminds twice and then returns control with a visible notice.
        expect(mock.capturedModels()).toEqual(['mock-alpha', 'mock-alpha', 'mock-alpha']);
        const sentRequest = JSON.stringify(mock.capturedRequests()[0]);
        expect(sentRequest).toContain('Noninteractive outcome');
        expect(sentRequest).toContain('Provider returns');
        expect(sentRequest).toContain('not user approval, authorization, permission, a plan');
        expect(sentRequest).toContain('goal_check');
        expect(JSON.stringify(mock.capturedRequests()[1])).toContain('Durable goal stop check');
        expect(stderr).toContain('Goal stop check unresolved');
        const logPath = fs.readdirSync(conversationsDir).find((file) => file.endsWith('.jsonl'));
        expect(logPath).toBeDefined();
        const savedLog = readSavedHistory(path.join(conversationsDir, logPath!));
        const events = savedLog.records;
        const goalIndex = events.findIndex((event) => event.type === 'goal_changed');
        const firstRequestArtifactIndex = events.findIndex((event) =>
          savedLog.format === 'native'
            ? event.type === 'item' && event.item.type === 'assistant_message'
            : event.type === 'assistant_journal_item',
        );
        expect(goalIndex).toBeGreaterThanOrEqual(0);
        expect(firstRequestArtifactIndex, JSON.stringify(events.map((event) => event.type))).toBeGreaterThan(goalIndex);
        const recordedGoal = events.find((event) => event.type === 'goal_changed')!.goal;
        expect(recordedGoal).toMatchObject({
          outcome: 'Noninteractive outcome',
          successCriteria: 'Provider returns',
        });
        // The unresolved stop check never rewrites durable goal status.
        expect(events.filter((event) => event.type === 'goal_changed')).toHaveLength(1);
        expect(recordedGoal!.status).toBe('active');
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    // These launch the shipped CLI against loopback-only provider doubles. The
    // background cases complete one synthetic child through that same fixture;
    // no external model, credentials, or real delegated work is involved.
    it.each([
      { json: false, background: false },
      { json: true, background: false },
      { json: false, background: true },
      { json: true, background: true },
    ])(
      'unresolved goal returns attention without success (json=$json, background=$background)',
      async ({ json, background }) => {
        let rootRequests = 0;
        let childRequests = 0;
        const text = (content: string) => [
          { id: 'fixture', choices: [{ delta: { role: 'assistant', content } }] },
          { id: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }] },
        ];
        const call = (name: string, args: unknown) => [
          {
            id: 'fixture',
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `fixture-${rootRequests}`,
                      type: 'function',
                      function: { name, arguments: JSON.stringify(args) },
                    },
                  ],
                },
              },
            ],
          },
          { id: 'fixture', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
        const mock = await startModelMock(['mock-alpha'], (_n, body) => {
          const tools = (body?.tools ?? []) as { function: { name: string } }[];
          if (!tools.some((tool) => tool.function.name === 'goal_check')) {
            childRequests += 1;
            return text('Synthetic background result');
          }
          rootRequests += 1;
          if (background && rootRequests === 1) {
            return call('run_subagent', {
              execution: 'background',
              name: 'goal-boundary-fixture',
              agent_spec: {
                goal: 'Return the synthetic fixture result',
                tools: [],
                model: { provider: 'mockprov', model: 'mock-alpha' },
              },
            });
          }
          if (background && rootRequests === 2) {
            return call('goal_check', {
              status: 'deferred',
              evidence: 'Yielding this foreground reply while the fixture finishes',
            });
          }
          return text(background && rootRequests <= 3 ? 'Foreground partial output' : 'Unresolved partial output');
        });
        writeSettings(testDir, {
          app: { activeProfileId: 'builtin:standard' },
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const result = await spawnCli(
            [
              cliPath(),
              '--profile',
              'standard',
              '--goal',
              'Deliver the fixture outcome',
              ...(json ? ['--json'] : []),
              'Run the fixture',
            ],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
          );
          expect(result.status, result.stderr).toBe(2);
          expect(rootRequests).toBe(background ? 6 : 3);
          expect(childRequests).toBe(background ? 1 : 0);
          if (json) {
            const events = result.stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
            expect(events.some((event) => event.type === 'completed')).toBe(false);
            const finals = events.filter((event) => event.type === 'final');
            expect(finals.at(-1)).toMatchObject({
              terminalCause: 'goal_check_unresolved',
              finalText: 'Unresolved partial output',
            });
            if (background) expect(finals[0]).toMatchObject({ finalText: 'Foreground partial output' });
          } else {
            expect(result.stderr).toContain('Goal stop check unresolved');
            expect(result.stdout).toContain('Unresolved partial output');
            if (background) expect(result.stdout).toContain('Foreground partial output');
          }
          const saved = fs.readdirSync(conversationsDir).find((name) => name.endsWith('.jsonl'))!;
          const savedLog = readSavedHistory(path.join(conversationsDir, saved));
          const events = savedLog.records;
          const goals = events.filter((event) => event.type === 'goal_changed');
          expect(goals).toHaveLength(1);
          expect(goals[0]!.goal!.status).toBe('active');
          // The background child's completion is a `subagent_completed` event in the legacy log and a `task_finished` fact in the native one.
          if (background)
            expect(
              events.some(
                (event) => event.type === (savedLog.format === 'native' ? 'task_finished' : 'subagent_completed'),
              ),
            ).toBe(true);
        } finally {
          await mock.close();
        }
      },
    );

    it.each([false, true])('no-goal Bare workflow stays ordinary (incidental check=%s)', async (incidentalCheck) => {
      const mock = await startModelMock(['mock-alpha'], (request) => {
        const name = incidentalCheck && request === 1 ? 'goal_check' : 'run_code';
        if (request <= (incidentalCheck ? 2 : 1)) {
          return [
            {
              id: 'ordinary',
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `ordinary-${request}`,
                        type: 'function',
                        function: {
                          name,
                          arguments: JSON.stringify(
                            name === 'goal_check'
                              ? { status: 'not_achieved', evidence: 'Incidental check without a goal' }
                              : { code: 'return 6 * 7;', description: 'Compute the ordinary request result' },
                          ),
                        },
                      },
                    ],
                  },
                },
              ],
            },
            { id: 'ordinary', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          ];
        }
        return [
          { id: 'ordinary', choices: [{ delta: { role: 'assistant', content: 'Ordinary result: 42' } }] },
          { id: 'ordinary', choices: [{ delta: {}, finish_reason: 'stop' }] },
        ];
      });
      writeSettings(testDir, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });
      try {
        const result = await spawnCli(
          [cliPath(), '--profile', 'bare', '--json', 'Compute six times seven'],
          createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
        );
        expect(result.status, result.stderr).toBe(0);
        const requests = mock.capturedRequests();
        expect(requests).toHaveLength(incidentalCheck ? 3 : 2);
        const system = (requests[0].messages as WireMessage[])
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        // A session that never had a goal carries neither the tool nor its notice.
        expect(system).not.toContain('goal_check');
        expect(system).not.toContain('durable session goal');
        const toolNames = (requests[0].tools as { function: { name: string } }[]).map((tool) => tool.function.name);
        expect(toolNames).not.toContain('goal_check');
        expect(toolNames).not.toContain('propose_goal');
        if (incidentalCheck) {
          const rejection = (requests[1].messages as WireMessage[]).find((message) => message.role === 'tool')?.content;
          // An unlisted call fails like any other unknown tool; the request still completes.
          expect(rejection).toBe('Unknown tool: goal_check');
        }
        expect(
          lastWireToolExchange(requests).results.find((result) => result.id === `ordinary-${incidentalCheck ? 2 : 1}`)
            ?.content,
        ).toContain('42');
        const output = result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(output.at(-1)).toMatchObject({ type: 'completed', finalText: 'Ordinary result: 42' });
        expect(result.stderr).not.toContain('Goal stop check unresolved');
        const saved = fs.readdirSync(conversationsDir).find((name) => name.endsWith('.jsonl'))!;
        const savedLog = readSavedHistory(path.join(conversationsDir, saved));
        const events = savedLog.records;
        expect(events.some((event) => event.type === 'goal_changed')).toBe(false);
      } finally {
        await mock.close();
      }
    });

    it.each(['blocked', 'deferred', 'not_achieved'] as const)(
      'explicit goal preserves honest %s handling',
      async (status) => {
        let requests = 0;
        const mock = await startModelMock(['mock-alpha'], () => {
          requests += 1;
          // not_achieved must continue to another report before normal completion.
          if (requests === 1 || (status === 'not_achieved' && requests === 2)) {
            const reported = requests === 1 ? status : 'blocked';
            return [
              {
                id: 'fixture',
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `check-${requests}`,
                          type: 'function',
                          function: {
                            name: 'goal_check',
                            arguments: JSON.stringify({
                              status: reported,
                              evidence:
                                reported === 'blocked'
                                  ? 'Need user fixture input'
                                  : 'Latest request or remaining fixture work',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              { id: 'fixture', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ];
          }
          return [
            { id: 'fixture', choices: [{ delta: { role: 'assistant', content: 'Honest fixture response' } }] },
            { id: 'fixture', choices: [{ delta: {}, finish_reason: 'stop' }] },
          ];
        });
        writeSettings(testDir, {
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const result = await spawnCli(
            [cliPath(), '--json', '--goal', 'Explicit fixture outcome', 'Reply to the current request'],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
          );
          expect(result.status, result.stderr).toBe(0);
          expect(requests).toBe(status === 'not_achieved' ? 3 : 2);
          const events = result.stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          expect(events.at(-1)).toMatchObject({ type: 'completed', finalText: 'Honest fixture response' });
          expect(result.stderr).not.toContain('Goal stop check unresolved');
          const saved = fs.readdirSync(conversationsDir).find((name) => name.endsWith('.jsonl'))!;
          const savedLog = readSavedHistory(path.join(conversationsDir, saved));
          const log = savedLog.records;
          expect(log.filter((event) => event.type === 'goal_changed').map((event) => event.goal!.status)).toEqual([
            'active',
          ]);
        } finally {
          await mock.close();
        }
      },
    );

    it('positional launch closes the goal after a recorded achieved goal_check and reports it', async () => {
      const tempHome = createCliHome();
      const check = {
        status: 'achieved',
        evidence: 'Provider returned the reply',
        criteriaEvidence: 'Provider returns: request 1 completed',
      };
      const mock = await startModelMock(['mock-alpha'], (n) =>
        n === 1
          ? [
              {
                id: 'chatcmpl-check',
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_check',
                          type: 'function',
                          function: { name: 'goal_check', arguments: JSON.stringify(check) },
                        },
                      ],
                    },
                  },
                ],
              },
              { id: 'chatcmpl-check', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]
          : [
              { id: 'chatcmpl-done', choices: [{ delta: { role: 'assistant', content: 'Shipped.' } }] },
              { id: 'chatcmpl-done', choices: [{ delta: {}, finish_reason: 'stop' }] },
            ],
      );
      writeSettings(tempHome, {
        // Exercise the legacy self-check/rollback path; independent completion has its own persisted-runtime coverage.
        agent: {
          completionVerification: false,
          retryAttempts: 0,
          modelSelection: { model: 'mock-alpha', provider: 'mockprov' },
        },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });
      try {
        const { status, stdout, stderr } = await spawnCli(
          [cliPath(), '--goal', 'Noninteractive outcome', '--goal-criteria', 'Provider returns', 'hello'],
          createTestChildEnv({ HOME: tempHome, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
        );
        expect(status, stderr).toBe(0);
        // One request for the check, one for the final reply: no reminder.
        expect(mock.capturedModels()).toEqual(['mock-alpha', 'mock-alpha']);
        expect(JSON.stringify(mock.capturedRequests()[1])).not.toContain('Durable goal stop check');
        expect(stdout).toContain('Shipped.');
        expect(stderr).toContain(
          "Goal (achieved): Noninteractive outcome\nSuccess criteria: Provider returns\nCompletion accepted after the model's goal_check.",
        );
        const logPath = fs.readdirSync(conversationsDir).find((file) => file.endsWith('.jsonl'));
        const savedLog = readSavedHistory(path.join(conversationsDir, logPath!));
        const events = savedLog.records;
        const goals = events.filter((event) => event.type === 'goal_changed');
        expect(goals).toHaveLength(2);
        expect(goals[0]!.goal!.status).toBe('active');
        expect(goals[0]!.source).toBe(savedLog.format === 'native' ? 'launcher' : undefined);
        expect(goals[1]).toMatchObject({
          ...(savedLog.format === 'legacy' ? { version: 1 } : {}),
          source: 'goal_check',
          goal: { id: goals[0]!.goal!.id, outcome: 'Noninteractive outcome', status: 'achieved' },
        });
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it.each(['', 'mock-verifier'])(
      'the shipped CLI verifies a durable goal with verifier.model=%s',
      async (verifierModel) => {
        const tempHome = createCliHome();
        // The gate attests to a repository change set, so the workspace is a real Git
        // repository holding one uncommitted source file.
        const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-verify-repo-')));
        execFileSync('git', ['init', '--quiet', repo]);
        execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.test']);
        execFileSync('git', ['-C', repo, 'config', 'user.name', 'Fixture']);
        fs.writeFileSync(path.join(repo, 'README.md'), '# Fixture\n');
        fs.writeFileSync(
          path.join(repo, 'math.ts'),
          'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
        );
        execFileSync('git', ['-C', repo, 'add', 'README.md']);
        execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'initial']);

        const check = {
          status: 'achieved',
          evidence: 'Provider returned the reply',
          criteriaEvidence: 'math.ts exports add(a, b) returning a + b',
        };
        const mock = await startModelMock(['mock-alpha', 'mock-verifier'], (n, body) => {
          const tools = Array.isArray(body?.tools) ? (body!.tools as Record<string, unknown>[]) : [];
          const messages = Array.isArray(body?.messages) ? (body!.messages as Record<string, unknown>[]) : [];
          const isVerifier = tools.some((tool) => {
            const fn = tool?.function as { name?: string } | undefined;
            return (fn?.name ?? (tool?.name as string | undefined)) === 'verification_probe';
          });
          if (isVerifier) {
            // The source verifier still owns its tool probe round and verdict round.
            if (!messages.some((message) => message?.role === 'tool')) {
              return [
                {
                  id: 'chatcmpl-probe',
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_probe',
                            type: 'function',
                            function: {
                              name: 'verification_probe',
                              arguments: JSON.stringify({ kind: 'list_files' }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
                { id: 'chatcmpl-probe', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
              ];
            }
            return [
              {
                id: 'chatcmpl-verdict',
                choices: [
                  {
                    delta: {
                      role: 'assistant',
                      content: JSON.stringify({
                        outcome: 'PASS',
                        evidence: 'math.ts is in the repository root and exports add(a, b) returning a + b.',
                        checked: ['Repository listing'],
                        limitations: ['Static inspection only'],
                      }),
                    },
                  },
                ],
              },
              { id: 'chatcmpl-verdict', choices: [{ delta: {}, finish_reason: 'stop' }] },
            ];
          }
          return n === 1
            ? [
                {
                  id: 'chatcmpl-check',
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_check',
                            type: 'function',
                            function: { name: 'goal_check', arguments: JSON.stringify(check) },
                          },
                        ],
                      },
                    },
                  ],
                },
                { id: 'chatcmpl-check', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
              ]
            : [
                { id: 'chatcmpl-done', choices: [{ delta: { role: 'assistant', content: 'Shipped.' } }] },
                { id: 'chatcmpl-done', choices: [{ delta: {}, finish_reason: 'stop' }] },
              ];
        });
        writeSettings(tempHome, {
          verifier: { model: verifierModel },
          // completionVerification is left at its default: the gate must run.
          agent: {
            retryAttempts: 0,
            modelSelection: { model: 'mock-alpha', provider: 'mockprov' },
          },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const { status, stdout, stderr } = await spawnCli(
            [
              cliPath(),
              '--goal',
              'Ship math.ts',
              '--goal-criteria',
              'math.ts exports add(a, b) returning a + b',
              'worker-prompt-sentinel',
            ],
            createTestChildEnv({ HOME: tempHome, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            repo,
          );
          expect(status, stderr).toBe(0);
          expect(stdout).toContain('Shipped.');
          expect(stderr).toContain('Goal (achieved): Ship math.ts');
          expect(stderr).toContain("Completion accepted after the model's goal_check.");

          const saved = fs.readdirSync(conversationsDir).find((name) => name.endsWith('.jsonl'))!;
          const savedLog = readSavedHistory(path.join(conversationsDir, saved));
          const native = savedLog.format === 'native';
          const requests = mock.capturedRequests();
          // Two worker rounds, then the verifier's probe round and verdict round.
          expect(requests).toHaveLength(4);
          const verifierRequests = requests.slice(2);
          expect(mock.capturedModels()).toEqual([
            'mock-alpha',
            'mock-alpha',
            verifierModel || 'mock-alpha',
            verifierModel || 'mock-alpha',
          ]);
          for (const request of verifierRequests) {
            const tools = (request.tools as Record<string, unknown>[]) ?? [];
            expect(tools).toHaveLength(1);
            expect((tools[0]!.function as { name: string }).name).toBe('verification_probe');
          }
          // The verifier sees the goal, never the worker's prompt or its evidence.
          const verifierBody = JSON.stringify(verifierRequests);
          expect(verifierBody).toContain('Ship math.ts');
          expect(verifierBody).not.toContain('worker-prompt-sentinel');
          expect(verifierBody).not.toContain('Provider returned the reply');

          // Native accepted facts are the durable authority. Never require a
          // legacy SQLite row or invent a verification event for this runtime.
          if (native) {
            const events = savedLog.records;
            const started = events.findIndex((event) => event.type === 'completion_verification_started');
            const decided = events.findIndex((event) => event.type === 'completion_verification_decided');
            const reported = events.findIndex((event) => event.type === 'completion_verification_reported');
            const ended = events.findIndex((event) => event.type === 'completion_verification_ended');
            const achieved = events.findIndex(
              (event) => event.type === 'goal_changed' && event.goal?.status === 'achieved',
            );
            expect(started).toBeGreaterThanOrEqual(0);
            expect(decided).toBeGreaterThan(started);
            expect(reported).toBeGreaterThan(decided);
            expect(ended).toBeGreaterThan(reported);
            expect(achieved).toBeGreaterThan(ended);
            const attempt = events[started]!;
            expect(events[decided]).toMatchObject({
              attemptId: attempt.attemptId,
              decision: { action: 'independent_verify' },
            });
            expect(events[reported]).toMatchObject({
              attemptId: attempt.attemptId,
              report: {
                outcome: 'PASS',
                verifierVersion: 'fresh-repository-verifier-v1',
                attemptId: attempt.attemptId,
                revision: attempt.proposal.revision,
                limitations: ['Static inspection only'],
              },
            });
            expect(events[reported]!.report.checked).toEqual(['list_files', 'Repository listing']);
            expect(events[ended]).toMatchObject({ attemptId: attempt.attemptId, outcome: 'complete' });
            expect(events[achieved]).toMatchObject({ source: 'goal_check', goal: { status: 'achieved' } });
          } else {
            // The gate persisted its decision before the goal was closed.
            const dataPath = execFileSync(
              process.execPath,
              [
                '--input-type=module',
                '-e',
                "import envPaths from 'env-paths'; process.stdout.write(envPaths('term2').data);",
              ],
              { cwd: projectRoot, env: createTestChildEnv({ HOME: tempHome }), encoding: 'utf8' },
            );
            const dbPath = path.join(dataPath, 'completion-verification.sqlite');
            expect(fs.existsSync(dbPath)).toBe(true);
            const db = new Database(dbPath, { readonly: true });
            try {
              const row = db.prepare('SELECT record FROM completion_verification').get() as { record: string };
              const record = JSON.parse(row.record);
              expect(record.state).toBe('COMPLETED');
              expect(record.decision.action).toBe('independent_verify');
              expect(record.report.outcome).toBe('PASS');
            } finally {
              db.close();
            }
          }
        } finally {
          await mock.close();
          fs.rmSync(tempHome, { recursive: true, force: true });
          fs.rmSync(repo, { recursive: true, force: true });
        }
      },
    );

    it('resume preserves the replayed goal without flags and replaces it before startup when flags are explicit', async () => {
      for (const explicit of [false, true]) {
        const id = explicit ? 'conv_5e5a1b00-0000-4000-8000-000000000002' : 'conv_5e5a1b00-0000-4000-8000-000000000001';
        const originalGoal = { id: `old-${id}`, outcome: 'Original', status: 'active' };
        const seed = [
          {
            v: 2,
            seq: 1,
            at: '2026-01-01T00:00:00.000Z',
            fact: {
              type: 'session_started',
              id,
              workspace: process.cwd(),
              workspaceIdentity: { root: process.cwd(), target: 'local', access: 'read_write' },
              model: { model: 'gpt-4o', provider: 'openai' },
              profile: {
                id: 'builtin:bare',
                version: '3.0.0',
                digest: '6a2030330912fce43756ff5e1f02875dd1c5102628ad68b54e10062af2ab1065',
              },
              appVersion: '0.40.0',
            },
          },
          {
            v: 2,
            seq: 2,
            at: '2026-01-01T00:00:01.000Z',
            fact: { type: 'goal_changed', goal: originalGoal, source: 'user' },
          },
        ];
        fs.writeFileSync(
          path.join(conversationsDir, `${id}.jsonl`),
          seed.map((event) => JSON.stringify(event)).join('\n') + '\n',
          'utf8',
        );
        // The CLI needs a prompt to get past argument checks (a separate, filed difference). Give it one aimed at a
        // dead endpoint: the goal facts are committed before the model is called, which is all this test reads.
        const args = [cliPath(), '--resume', id, '--lite', ...(explicit ? ['--goal', 'Replacement'] : []), 'hi'];
        const { status, stderr } = await spawnCli(
          args,
          createTestChildEnv({
            HOME: testDir,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
            OPENAI_API_KEY: 'x',
            OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          }),
        );
        const savedLog = readSavedHistory(path.join(conversationsDir, `${id}.jsonl`));
        const events = savedLog.records;
        const goals = events.filter((event) => event.type === 'goal_changed');
        expect(goals).toHaveLength(explicit ? 2 : 1);
        expect(goals.at(-1)!.goal!.outcome).toBe(explicit ? 'Replacement' : 'Original');
      }
    });
  }
  if (group === 'startup') {
    it('CLI supports the advertised -h and -v aliases', () => {
      const env = createTestChildEnv({ HOME: testDir, DISABLE_LOGGING: '1' });
      expect(execFileSync('node', [cliPath(), '-h'], { env, encoding: 'utf8' })).toContain('Usage');
      expect(execFileSync('node', [cliPath(), '-v'], { env, encoding: 'utf8' })).toMatch(/\d+\.\d+/);
    });

    it('CLI rejects unknown flags with a clear error', () => {
      let error: any;
      try {
        execFileSync('node', [cliPath(), '--not-a-term2-option'], {
          env: createTestChildEnv({ HOME: testDir, DISABLE_LOGGING: '1' }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (caught: any) {
        error = caught;
      }
      expect(error?.status).toBe(2);
      expect(error?.stderr.toString()).toContain('Unknown flag');
    });

    it('CLI explains that an interactive terminal is required instead of exposing Ink raw-mode errors', async () => {
      const tempHome = createCliHome();
      try {
        const { status, stderr } = await spawnCli(
          [cliPath(), '--lite'],
          createTestChildEnv({ HOME: tempHome, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
        );
        expect(status).toBe(1);
        expect(stderr).toContain('term2 needs an interactive terminal');
        expect(stderr).toContain('term2 "<prompt>"');
        expect(stderr).not.toContain('raw mode');
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI --resume ls prints list of conversations and exits', () => {
      // Create a mock conversation file in the conversations directory
      const convId = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';

      // Create a second mock conversation from a different project path
      const otherConvId = 'b22d4fae-7dec-11d0-a765-00a0c91e6bf6';
      writeNativeSeed(conversationsDir, convId, { workspace: process.cwd(), prompt: 'hello this is a test prompt' });
      writeNativeSeed(conversationsDir, otherConvId, { workspace: '/Users/qduc/src/other-project' });

      const stdout = execFileSync('node', [cliPath(), '--resume', 'ls'], {
        env: createTestChildEnv({
          HOME: testDir,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        }),
      }).toString();

      expect(stdout.includes('Recent Conversations (last 10):')).toBe(true);
      expect(stdout.includes(convId)).toBe(true);
      expect(stdout.includes(otherConvId)).toBe(false);
      expect(stdout.includes(process.cwd())).toBe(false);
      expect(stdout.includes('hello this is a test prompt')).toBe(true);
      expect(stdout.includes('1 message')).toBe(true);
      expect(stdout.includes('model: gpt-4o')).toBe(true);
      // Historical profile metadata stays out of the plain-text resume list.
      expect(stdout).not.toContain('mode:');
      expect(stdout.includes(`term2 --resume ${convId}`)).toBe(true);
    });

    it('CLI --resume list also works', () => {
      // Create a mock conversation file in the conversations directory
      const convId = 'a12d4fae-7dec-11d0-a765-00a0c91e6bf6';
      writeNativeSeed(conversationsDir, convId, { workspace: process.cwd() });

      const stdout = execFileSync('node', [cliPath(), '--resume', 'list'], {
        env: createTestChildEnv({
          HOME: testDir,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        }),
      }).toString();

      expect(stdout.includes('Recent Conversations (last 10):')).toBe(true);
      expect(stdout.includes(convId)).toBe(true);
    });

    it('CLI --resume prints message and exits when no conversation is found', () => {
      const tempHome = createCliHome();
      let error: any;
      let stderr = '';
      try {
        execFileSync('node', [cliPath(), '--resume', 'dummy'], {
          env: createTestChildEnv({
            HOME: tempHome,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: any) {
        error = err;
        stderr = err.stderr.toString();
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      expect(error).toBeTruthy();
      expect(error.status).toBe(1);
      expect(stderr.includes('No conversation found to resume (dummy).')).toBe(true);
      expect(stderr.includes('Run "term2 --resume ls" to list available conversations.')).toBe(true);
    });

    it('CLI --resume does not suggest --fork for a conversation from another project', async () => {
      const conversationId = 'c22d4fae-7dec-11d0-a765-00a0c91e6bf6';
      writeNativeSeed(conversationsDir, conversationId, { workspace: '/another/project' });

      const { status, stderr } = await spawnCli(
        [cliPath(), '--resume', conversationId],
        createTestChildEnv({
          HOME: testDir,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        }),
      );

      expect(status).toBe(1);
      expect(stderr).toContain('belongs to a different project path');
      expect(stderr).toContain(`term2 --resume ${conversationId}`);
      expect(stderr).not.toContain('--fork');
    });

    it('CLI --list-models combined with --resume errors instead of misreading the resume id as a search term', () => {
      const tempHome = createCliHome();
      let error: any;
      let stderr = '';
      try {
        execFileSync('node', [cliPath(), '--list-models', '--resume', 'abc123'], {
          env: createTestChildEnv({
            HOME: tempHome,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: any) {
        error = err;
        stderr = err.stderr.toString();
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      expect(error).toBeTruthy();
      expect(error.status).toBe(1);
      expect(stderr).toContain('--list-models');
      expect(stderr).toContain('--resume');
      expect(stderr).not.toContain('No models match');
    });

    it('CLI --list-models combined with --resume --fork errors', () => {
      const tempHome = createCliHome();
      let error: any;
      let stderr = '';
      try {
        execFileSync('node', [cliPath(), '--list-models', '--resume', 'abc123', '--fork'], {
          env: createTestChildEnv({
            HOME: tempHome,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: any) {
        error = err;
        stderr = err.stderr.toString();
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      expect(error).toBeTruthy();
      expect(error.status).toBe(1);
      expect(stderr).toContain('--list-models');
    });

    it('CLI --list-models without conflicting flags runs the listing errand, not a flag-conflict error', () => {
      const tempHome = createCliHome();
      let stdout = '';
      let stderr = '';
      let status: number | null = 0;
      try {
        try {
          stdout = execFileSync('node', [cliPath(), '--list-models'], {
            env: createTestChildEnv({
              HOME: tempHome,
              TERM2_CONVERSATIONS_DIR: conversationsDir,
              DISABLE_LOGGING: '1',
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
          }).toString();
        } catch (err: any) {
          status = err.status;
          stdout = err.stdout?.toString() ?? '';
          stderr = err.stderr?.toString() ?? '';
        }
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      // The home has a provider whose catalog fetch fails. That is a failed
      // catalog, not an empty one, and it is not the flag-conflict error.
      expect(stderr).not.toContain('cannot be combined');
      expect(stdout + stderr).toContain('The model catalog could not be loaded.');
      expect(stdout + stderr).not.toContain('No models available.');
      expect(status).toBe(1);
    });

    it('CLI --refresh without --list-models errors clearly instead of being silently ignored', () => {
      const tempHome = createCliHome();
      let error: any;
      let stderr = '';
      try {
        execFileSync('node', [cliPath(), '--refresh', 'hello'], {
          env: createTestChildEnv({
            HOME: tempHome,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: any) {
        error = err;
        stderr = err.stderr.toString();
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      expect(error).toBeTruthy();
      expect(error.status).toBe(1);
      expect(stderr).toContain('--refresh');
      expect(stderr).toContain('--list-models');
    });

    it('CLI --list-models --refresh runs the listing errand, not the flag-conflict error', () => {
      const tempHome = createCliHome();
      let stdout = '';
      let stderr = '';
      let status: number | null = 0;
      try {
        try {
          stdout = execFileSync('node', [cliPath(), '--list-models', '--refresh'], {
            env: createTestChildEnv({
              HOME: tempHome,
              TERM2_CONVERSATIONS_DIR: conversationsDir,
              DISABLE_LOGGING: '1',
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
          }).toString();
        } catch (err: any) {
          status = err.status;
          stdout = err.stdout?.toString() ?? '';
          stderr = err.stderr?.toString() ?? '';
        }
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      // Same failed catalog as plain --list-models, so --refresh alongside
      // --list-models did not trip the "--refresh can only be used with
      // --list-models" check.
      expect(stderr).not.toContain('can only be used with');
      expect(stdout + stderr).toContain('The model catalog could not be loaded.');
      expect(stdout + stderr).not.toContain('No models available.');
      expect(status).toBe(1);
    });
  }
  if (group === 'headless') {
    it('CLI prompts before starting in non-lite mode from home directory', () => {
      const tempHome = createCliHome();

      let error: any;
      let stderr = '';
      try {
        try {
          execFileSync('node', [cliPath()], {
            env: createTestChildEnv({
              HOME: tempHome,
              TERM2_CONVERSATIONS_DIR: conversationsDir,
              DISABLE_LOGGING: '1',
            }),
            cwd: tempHome,
            input: 'n\n',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err: any) {
          error = err;
          stderr = err.stderr.toString();
        }

        expect(error).toBeTruthy();
        expect(error.status).toBe(1);
        expect(stderr.includes('Warning: you are starting term2 in non-lite mode from your home directory.')).toBe(
          true,
        );
        expect(stderr.includes('Cancelled.')).toBe(true);
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI prompts before starting in non-lite mode from root directory', () => {
      const tempHome = createCliHome();

      let error: any;
      let stderr = '';
      try {
        try {
          execFileSync('node', [cliPath()], {
            env: createTestChildEnv({
              HOME: tempHome,
              TERM2_CONVERSATIONS_DIR: conversationsDir,
              DISABLE_LOGGING: '1',
            }),
            cwd: '/',
            input: 'n\n',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch (err: any) {
          error = err;
          stderr = err.stderr.toString();
        }

        expect(error).toBeTruthy();
        expect(error.status).toBe(1);
        expect(stderr.includes('Warning: you are starting term2 in non-lite mode from your home directory.')).toBe(
          true,
        );
        expect(stderr.includes('Cancelled.')).toBe(true);
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI accepts a custom provider from settings.json in non-interactive mode', () => {
      const tempHome = createCliHome();
      const settingsDir = resolveSettingsDirectory({ homeDir: tempHome });
      fs.mkdirSync(settingsDir, { recursive: true });
      const providerName = 'my-custom-provider';

      const settingsFile = path.join(settingsDir, 'settings.json');
      fs.writeFileSync(
        settingsFile,
        JSON.stringify(
          {
            agent: {
              retryAttempts: 0,
              modelSelection: { provider: providerName, model: 'fixture-model' },
            },
            providers: [
              {
                name: providerName,
                type: 'openai-compatible',
                baseUrl: 'http://127.0.0.1:65535/v1',
                apiKey: 'test-key',
              },
            ],
          },
          null,
          2,
        ),
        'utf-8',
      );

      let error: any;
      let stderr = '';

      try {
        execFileSync('node', [cliPath(), '--provider', providerName, 'hello'], {
          env: createTestChildEnv({
            HOME: tempHome,
            TERM2_CONVERSATIONS_DIR: conversationsDir,
            DISABLE_LOGGING: '1',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err: any) {
        error = err;
        stderr = err.stderr?.toString?.() ?? '';
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }

      // The command may still fail due to missing upstream provider endpoint, but
      // it should not fail the early provider validation path.
      expect(stderr.includes(`Error: Unknown provider "${providerName}".`)).toBe(false);
      expect(error).toBeTruthy();
    });

    it('CLI --model reports error and exits 1 when no models match pattern', async () => {
      // The no-match error requires at least one catalog to load, so serve one
      // from a loopback double. A prior version relied on an ambient network
      // catalog (codex's credential-free models endpoint); when that endpoint
      // began rejecting anonymous reads the resolution failed open to passthrough
      // and the CLI attempted a real provider connection instead.
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha', 'mock-beta']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'gpt-5.1', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status, stderr } = await spawnCli([cliPath(), '--model', 'nonexistent-xyz-pattern', 'hello'], childEnv);

        expect(status).toBe(1);
        expect(stderr).toContain('Error: No models match "nonexistent-xyz-pattern".');
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI --model keeps settings.json session-only when resolution passes through an unreachable catalog', async () => {
      // Regression: the resolution block used settings.set() without
      // { persist: false }, so a one-off --model run rewrote the user's persisted
      // agent.modelSelection. Passthrough (all catalogs fail to load) also
      // reaches those set() calls, so an unreachable provider is enough to
      // exercise the persistence boundary.
      const tempHome = createCliHome();
      const settingsFile = writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'keep-session-model', provider: 'saved-mock' } },
        providers: [
          { name: 'mockprov', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'test-key' },
          { name: 'saved-mock', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'test-key' },
        ],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status, stderr } = await spawnCli(
          [cliPath(), '--provider', 'mockprov', '--model', 'some-brand-new-model', 'hello'],
          childEnv,
        );

        // The chat turn itself fails against the unreachable provider, but the
        // settings file must be byte-identical to what we wrote.
        expect(status).not.toBe(0);
        expect(stderr.toLowerCase()).toContain('econnrefused');
        const persisted = fs.readFileSync(settingsFile, 'utf-8');
        expect(persisted).toContain('keep-session-model');
        expect(persisted).not.toContain('some-brand-new-model');
      } finally {
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI --json auto-selects an ambiguous model without asking for input', async () => {
      // Regression: the prompt defaulted to process.stdout, corrupting the NDJSON
      // event channel whenever an ambiguous pattern needed disambiguation.
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha', 'mock-beta']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'gpt-5.1', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status, stdout, stderr } = await spawnCli([cliPath(), '--json', '--model', 'mock', 'hello'], childEnv);

        expect(status, stderr).toBe(0);
        expect(stderr).toContain('Unattended model selection: assuming mockprov/mock-alpha');
        expect(stderr).not.toContain('Select a model');
        expect(mock.capturedModels()).toEqual(['mock-alpha']);
        expect(stdout).not.toContain('Multiple models match');
        expect(stdout).not.toContain('Select a model');
        for (const line of stdout.split('\n')) {
          if (line.trim().length > 0) expect(() => JSON.parse(line)).not.toThrow();
        }
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI --model vendor/id resolves the literal id on the serving provider, warns about failed catalogs, and persists nothing', async () => {
      // Regression: a vendor prefix that collides with a built-in provider id
      // (openai/...) used to narrow the catalog load to that provider, so a
      // literal aggregator id was reported as no_match or silently switched and
      // persisted the wrong provider/model.
      const tempHome = createCliHome();
      const mock = await startModelMock(['openai/gpt-test', 'mock-alpha']);
      const settingsFile = writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'original-default', provider: 'mockprov' } },
        providers: [
          { name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' },
          { name: 'brokenprov', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:65535/v1', apiKey: 'test-key' },
        ],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status, stdout, stderr } = await spawnCli(
          [cliPath(), '--json', '--model', 'openai/gpt-test', 'hello'],
          childEnv,
        );

        // The turn completes against the mock.
        expect(status).toBe(0);

        // The literal as-typed id reached the wire on the provider that serves it.
        expect(mock.capturedModels().length).toBeGreaterThan(0);
        expect(mock.capturedModels()[0]).toBe('openai/gpt-test');

        // The unreachable catalog is surfaced, not silently dropped.
        expect(stderr).toContain('warning: brokenprov:');

        // Session-only override: persisted defaults untouched.
        const persisted = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
        expect(persisted.agent.modelSelection.model).toBe('original-default');
        expect(persisted.agent.modelSelection.provider).toBe('mockprov');

        // stdout stays machine-readable.
        expect(stdout).not.toContain('Multiple models match');
        for (const line of stdout.split('\n')) {
          if (line.trim().length > 0) expect(() => JSON.parse(line)).not.toThrow();
        }
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI resolves --model <value> as the last argument to the model, not a prompt', async () => {
      // A value right after -m/--model is ALWAYS the model, exactly as before
      // this feature — there is no positional-prompt ambiguity to resolve here.
      // With no prompt on the line, the run proceeds to the interactive app,
      // which (on this non-TTY spawn) renders its startup banner and then fails
      // on Ink's raw-mode guard — that failure is expected and is not what this
      // test is about. The banner renders the resolved agent.model/agent.provider
      // before that crash, so its content is direct proof of what resolution
      // picked, independent of the crash.
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha', 'mock-beta']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { stdout, stderr } = await spawnCli([cliPath(), '--model', 'mock-beta'], childEnv);

        expect(stderr).not.toContain('No models match');
        expect(stderr).not.toContain('Multiple models match');
        expect(stderr).toContain('term2 needs an interactive terminal');
        expect(stderr).not.toContain('raw mode');
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI resolves -p <provider> -m <model> with nothing else to the model, not a prompt', async () => {
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha', 'mock-beta']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { stdout, stderr } = await spawnCli(
          [cliPath(), '--provider', 'mockprov', '--model', 'mock-beta'],
          childEnv,
        );

        expect(stderr).not.toContain('No models match');
        expect(stderr).not.toContain('Multiple models match');
        expect(stderr).not.toContain('Unknown provider');
        expect(stderr).toContain('term2 needs an interactive terminal');
        expect(stderr).not.toContain('raw mode');
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI still treats --model <value> <prompt> (two or more trailing tokens) as unambiguous', async () => {
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha', 'mock-beta']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status } = await spawnCli([cliPath(), '--model', 'mock-beta', 'hello'], childEnv);

        expect(status).toBe(0);
        expect(mock.capturedModels()).toEqual(['mock-beta']);
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI "term2 <prompt>" with no --model is unchanged', async () => {
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { status } = await spawnCli([cliPath(), 'explain this function'], childEnv);

        expect(status).toBe(0);
        expect(mock.capturedModels()).toEqual(['mock-alpha']);
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });

    it('CLI bare --model (no value) is a no-op outside a TTY session, not a picker attempt', async () => {
      // This spawn has no TTY, so the picker is never eligible
      // (isModelPickerEligible/model-picker-host.test.tsx cover the eligible
      // path directly). Here, --model with no value must fall through exactly
      // like it did before the picker existed: nothing is resolved, the
      // already-configured default model is used, and the run proceeds to the
      // ordinary interactive-app boot (which then hits the same expected
      // non-TTY raw-mode failure every other no-prompt case in this file hits).
      const tempHome = createCliHome();
      const mock = await startModelMock(['mock-alpha']);
      writeSettings(tempHome, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });

      try {
        const childEnv = createTestChildEnv({
          HOME: tempHome,
          TERM2_CONVERSATIONS_DIR: conversationsDir,
          DISABLE_LOGGING: '1',
        });
        const { stdout, stderr } = await spawnCli([cliPath(), '--model'], childEnv);

        expect(stderr).not.toContain('No models match');
        expect(stderr).not.toContain('Multiple models match');
        expect(stderr).toContain('term2 needs an interactive terminal');
        expect(stderr).not.toContain('raw mode');
      } finally {
        await mock.close();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    });
  }
  if (group === 'shell') {
    it.each([
      ['the provider repeats call_0', 'call_0'],
      ['the provider repeats its own id', 'toolu_repeated'],
    ])(
      'an approved shell call does not approve a later call that reuses its id when %s',
      { timeout: 90_000 },
      async (_case, id) => {
        const run = await runApprovalReuseScenario({ kind: 'provider', id });
        const { calls } = expectSecondCallRefused(run);
        expect(calls.map((call) => call.id)).toEqual([id, id]);
      },
    );

    it.each(['RED', 'YELLOW'] as const)(
      'keeps a rejected %s shell command out of the provider tool result',
      { timeout: 90_000 },
      async (level) => {
        const marker = `REJECTION_PAYLOAD_${'x'.repeat(4_000)}`;
        const run = await runShellCallsScenario(
          [
            {
              callId: { kind: 'provider', id: 'denied-long-command' },
              args: (workspace) => ({
                command:
                  level === 'RED'
                    ? `rm ${path.join(workspace, 'victim.txt')} # ${marker}`
                    : `cat > ${path.join(workspace, 'victim.txt')} <<'EOF'\n${marker}\nEOF`,
              }),
            },
          ],
          { 'victim.txt': 'must survive\n' },
        );

        expect(run.status, run.stderr).toBe(0);
        expect(run.files['victim.txt']).toBe('must survive\n');
        expect(run.toolLines).toEqual([expectedToolLine(run.commands[0]!).split('\n')[0]]);
        expect(run.savedPlannedCommands).toEqual(run.commands);
        expect(run.savedCommandRecords[0]).toMatchObject({ isApprovalRejection: true, success: false });
        const { calls, results } = lastWireToolExchange(run.requests);
        expect(JSON.parse(calls[0]!.function.arguments).command).toBe(run.commands[0]);
        // RED never reaches the reviewer (the safety heuristics block it); YELLOW is the reviewer's refusal.
        expect(results[0]?.content).toContain(
          level === 'RED' ? 'Blocked by safety heuristics (RED)' : REVIEWER_REFUSAL,
        );
        expect(results[0]?.content).not.toContain(marker);
        expect(results[0]?.content.length).toBeLessThan(512);
      },
    );

    it.each([
      ['omits tool call ids', { kind: 'omitted' } as const],
      ['sends empty tool call ids', { kind: 'empty' } as const],
    ])(
      'an approved shell call does not approve a later call when the chat-completions provider %s',
      { timeout: 90_000 },
      async (_case, callId) => {
        const run = await runApprovalReuseScenario(callId);
        const { calls } = expectSecondCallRefused(run);
        // The adapter invents ids that are unique per response, never a positional `call_0` again.
        const [first, second] = calls.map((call) => call.id);
        expect(first).toMatch(/^call_[0-9a-f]{16}_0$/);
        expect(second).toMatch(/^call_[0-9a-f]{16}_0$/);
        expect(second).not.toBe(first);
      },
    );

    // Every executed tool call must be visible. A provider that repeats an id (some servers number calls
    // per response, so every first call is `call_0`) must not make the later execution invisible on
    // stderr. The session dedupes tool_started per id because one execution emits it twice: once when the
    // model's call streams in and again from the approval or continuation plan before the tool runs.
    // That duplicate must stay suppressed: one execution, one `[tool]` line.
    it(
      'every executed shell call is shown on stderr when the provider repeats its id',
      { timeout: 90_000 },
      async () => {
        const id: ToolCallId = { kind: 'provider', id: 'call_0' };
        const run = await runShellCallsScenario([
          // Sandbox off and GREEN: both run without an approval prompt.
          { callId: id, args: (w) => ({ command: `echo one > ${path.join(w, 'one.txt')}` }) },
          { callId: id, args: (w) => ({ command: `echo two > ${path.join(w, 'two.txt')}` }) },
        ]);
        const report = `exit ${run.status}\nstderr:\n${run.stderr}`;
        expect(run.status, report).toBe(0);
        // Both calls really ran...
        expect(run.files, report).toEqual({ 'one.txt': 'one\n', 'two.txt': 'two\n' });
        expect(run.stderr, report).not.toContain('[approval required]');
        // ...so the user must see both, once each.
        expect(run.toolLines, report).toEqual(run.commands.map(expectedToolLine));
        // The saved session log (what resume replays) records both executions and both outputs, once each.
        expect(run.savedPlannedCommands).toEqual(run.commands);
        expect(run.savedResultCommands).toEqual(run.commands);
        const { calls } = lastWireToolExchange(run.requests);
        expect(calls.map((call) => call.id)).toEqual(['call_0', 'call_0']);
      },
    );

    it('one approved shell execution prints exactly one [tool] line', { timeout: 90_000 }, async () => {
      const run = await runShellCallsScenario([
        {
          callId: { kind: 'provider', id: 'call_0' },
          // Unsandboxed, so it goes through approval (here the reviewer's): one execution, one [tool] line.
          args: (w) => ({ command: `echo one > ${path.join(w, 'one.txt')}`, sandbox: 'unsandboxed' }),
        },
      ]);
      const report = `exit ${run.status}\nstderr:\n${run.stderr}`;
      expect(run.status, report).toBe(0);
      expect(run.files, report).toEqual({ 'one.txt': 'one\n' });
      // The reviewer approved it before any request opened, so the headless answerer was never asked.
      expect(run.stderr, report).not.toContain('[approval required]');
      expect(run.toolLines, report).toEqual([expectedToolLine(run.commands[0])]);
      expect(run.savedPlannedCommands).toEqual(run.commands);
      expect(run.savedResultCommands).toEqual(run.commands);
    });

    // A refused call's id can come back on a call that does run. The later execution must be shown and
    // saved as what it was: it ran, so it is not an approval rejection.
    it(
      'a call that reuses a refused call id runs and is saved as run, not as refused',
      { timeout: 90_000 },
      async () => {
        const id: ToolCallId = { kind: 'provider', id: 'call_0' };
        const run = await runShellCallsScenario(
          [
            // RED: the safety heuristics refuse it.
            { callId: id, args: (w) => ({ command: `rm ${path.join(w, 'victim.txt')}` }) },
            // Same id, GREEN and no approval needed: it runs.
            { callId: id, args: (w) => ({ command: `echo two > ${path.join(w, 'two.txt')}` }) },
          ],
          { 'victim.txt': 'must survive\n' },
        );
        const [refusedCommand, ranCommand] = run.commands as [string, string];
        const report = `exit ${run.status}\nstderr:\n${run.stderr}`;
        expect(run.status, report).toBe(0);
        expect(run.files, report).toEqual({ 'two.txt': 'two\n', 'victim.txt': 'must survive\n' });
        expect(run.toolLines, report).toEqual([expectedToolLine(refusedCommand), expectedToolLine(ranCommand)]);
        // Only the first call was refused.
        expect(run.stderr.match(/Approval Rejected:/g), report).toHaveLength(1);
        expect(run.stderr, report).toContain('Blocked by safety heuristics (RED)');
        expect(run.savedCommandRecords).toEqual([
          { command: refusedCommand, isApprovalRejection: true, success: expect.anything() },
          { command: ranCommand, isApprovalRejection: false, success: true },
        ]);
      },
    );
  }

  if (group === 'profiles') {
    it.each([
      'flag',
      'config',
      'default',
      'standard-config',
      'legacy-default',
      'standard',
      'full',
      'lite',
      'standard-resume',
      'legacy-resume',
    ])(
      'bare profile via %s keeps a small tool surface, project guidance, and versioned session identity',
      async (selection) => {
        // realpath: macOS tmpdir is a /var symlink, and the CLI reports the resolved cwd.
        const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-bare-')));
        fs.mkdirSync(path.join(testDir, '.agents'), { recursive: true });
        fs.writeFileSync(
          path.join(testDir, '.agents', 'AGENTS.md'),
          'GLOBAL_GUIDANCE_SENTINEL: report observed checks.',
        );
        fs.writeFileSync(
          path.join(repo, 'AGENTS.md'),
          'PROJECT_GUIDANCE_SENTINEL: preserve existing files and run relevant checks.',
        );
        fs.mkdirSync(path.join(repo, '.agents/skills/bare-probe'), { recursive: true });
        fs.writeFileSync(
          path.join(repo, '.agents/skills/bare-probe/SKILL.md'),
          '---\nname: bare-probe\ndescription: >\n  BARE_SKILL_CATALOG_SENTINEL\n  multiline frontmatter\n---\nProbe body.\n',
        );
        const mock = await startModelMock(['mock-alpha'], (n) =>
          n === 1
            ? [
                {
                  id: 'bare-edit',
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'bare-create',
                            type: 'function',
                            function: {
                              name: 'shell',
                              arguments: bareShellWriteArguments('result.txt', 'bare edit succeeded'),
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
                { id: 'bare-edit', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
              ]
            : [
                {
                  id: 'bare-done',
                  choices: [{ delta: { role: 'assistant', content: 'Done; assumed the default filename.' } }],
                },
                { id: 'bare-done', choices: [{ delta: {}, finish_reason: 'stop' }] },
              ],
        );
        writeSettings(testDir, {
          ...(selection === 'config' ? { app: { activeProfileId: 'builtin:bare' } } : {}),
          ...(selection === 'standard-config' ? { app: { activeProfileId: 'builtin:standard' } } : {}),
          ...(selection === 'legacy-default'
            ? { app: { liteMode: false, planMode: false, mentorMode: false, orchestratorMode: false } }
            : {}),
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        const settingsBefore = fs.readFileSync(
          path.join(resolveSettingsDirectory({ homeDir: testDir }), 'settings.json'),
          'utf8',
        );
        // The store holds only conv_<uuid> logs; its seed is the saved session and prompt.
        const resumeId = '5a7ed000-0000-4000-8000-000000000001';
        const resumePath = path.join(conversationsDir, `conv_${resumeId}.jsonl`);
        const savedHistory = !selection.endsWith('-resume')
          ? ''
          : writeNativeSeed(conversationsDir, resumeId, {
              // A start always records its model.
              workspace: repo,
              model: { provider: 'mockprov', model: 'mock-alpha' },
              prompt: 'SAVED_STANDARD_HISTORY_SENTINEL',
            });
        try {
          const result = await spawnCli(
            [
              cliPath(),
              ...(selection === 'flag' ? ['--profile', 'bare'] : []),
              ...(['standard', 'full', 'lite'].includes(selection) ? ['--profile', selection] : []),
              ...(savedHistory ? ['--resume', resumeId] : []),
              '--auto-approve',
              '--json',
              'Write a result file',
            ],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            repo,
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).not.toMatch(/Profile:/);
          expect(
            fs.existsSync(path.join(repo, 'result.txt')),
            JSON.stringify(lastWireToolExchange(mock.capturedRequests())),
          ).toBe(true);
          expect(fs.readFileSync(path.join(repo, 'result.txt'), 'utf8')).toBe('bare edit succeeded\n');
          expect(
            fs.readFileSync(path.join(resolveSettingsDirectory({ homeDir: testDir }), 'settings.json'), 'utf8'),
          ).toBe(settingsBefore);
          const request = mock.capturedRequests()[0];
          if (savedHistory) {
            expect(JSON.stringify(request.messages)).toContain('SAVED_STANDARD_HISTORY_SENTINEL');
            expect(fs.readFileSync(resumePath, 'utf8').startsWith(savedHistory)).toBe(true);
          }
          const names = (request.tools as { function: { name: string } }[]).map((t) => t.function.name).sort();
          // Bare offers the file tools directly; it has no activate_skill, which the shell covers.
          expect(names).toEqual(['create_file', 'read_file', 'run_code', 'run_subagent', 'search_replace', 'shell']);
          const runCode = (request.tools as { function: { name: string; description: string } }[]).find(
            (t) => t.function.name === 'run_code',
          )!;
          // The editors are scriptable too; script-only add-backs are listed by name.
          expect(runCode.function.description).toContain('tools.create_file(');
          expect(runCode.function.description).not.toContain('activate_skill');
          expect(runCode.function.description).toMatch(
            /Other tools \(call tools\.describe\(name\) before use\): .*web_fetch/,
          );
          expect(runCode.function.description).not.toContain('tools.web_fetch(');
          // No search provider is configured here, so web_search is not offered at all.
          expect(runCode.function.description).not.toContain('web_search');
          const system = (request.messages as { role: string; content: string }[])
            .filter((m) => m.role === 'system')
            .map((m) => m.content)
            .join('\n');
          expect(system.length).toBeLessThan(4000);
          expect(system).toContain('Unattended mode: Never ask');
          // Bare's existing instruction injection stays unchanged by the default switch.
          expect(system).toContain('PROJECT_GUIDANCE_SENTINEL');
          expect(system).toContain('GLOBAL_GUIDANCE_SENTINEL');
          expect(system).toContain('report blocked');
          expect(system).not.toContain('goal_check');
          expect(system).toContain('BARE_SKILL_CATALOG_SENTINEL multiline frontmatter');
          expect(system).toContain('read its SKILL.md with the shell');
          expect(system).not.toContain('activate_skill');
          expect(system).toContain(`cwd (you're already here, don't \`cd\` to it): ${repo}`);
          expect(system).toContain('You are a coding assistant running inside Term2');
          expect(system).not.toContain('run_code');
          expect(mock.capturedModels()).toHaveLength(2);
          const emitted = result.stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          expect(emitted[0]).toMatchObject({
            type: 'session_start',
            activeProfileId: 'builtin:bare',
            activeProfileVersion: '3.0.0',
            activeProfileDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
          const saved = fs.readdirSync(conversationsDir).find((name) => name.endsWith('.jsonl'))!;
          const savedLog = readSavedHistory(path.join(conversationsDir, saved));
          const events = savedLog.records;
          const starts = events.filter(
            (event) => event.type === (savedLog.format === 'native' ? 'session_started' : 'session_init'),
          );
          if (savedLog.format === 'native') expect(starts).toHaveLength(1);
          expect(starts.at(-1)).toMatchObject(
            savedLog.format === 'native'
              ? {
                  type: 'session_started',
                  // Resuming emits the current profile but must preserve the original start fact.
                  profile: savedHistory
                    ? JSON.parse(savedHistory.split('\n')[0]!).fact.profile
                    : {
                        id: 'builtin:bare',
                        version: emitted[0].activeProfileVersion,
                        digest: emitted[0].activeProfileDigest,
                      },
                }
              : {
                  type: 'session_init',
                  activeProfileId: 'builtin:bare',
                  activeProfileVersion: emitted[0].activeProfileVersion,
                  activeProfileDigest: emitted[0].activeProfileDigest,
                },
          );
          expect(events.filter((e) => e.type === 'goal_changed')).toHaveLength(0);
        } finally {
          await mock.close();
          fs.rmSync(repo, { recursive: true, force: true });
        }
      },
    );
  }

  if (group === 'unattended') {
    it.for(['bare', 'full', 'standard'])(
      'headless %s completion in an unsupported workspace reports missing verification',
      async (profile) => {
        const mock = await startModelMock(['mock-alpha'], (n) =>
          n === 1
            ? [
                {
                  id: 'check',
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'goal-check',
                            type: 'function',
                            function: {
                              name: 'goal_check',
                              arguments: JSON.stringify({ status: 'achieved', evidence: 'Reply delivered' }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
                { id: 'check', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
              ]
            : [
                { id: 'done', choices: [{ delta: { role: 'assistant', content: 'Done.' } }] },
                { id: 'done', choices: [{ delta: {}, finish_reason: 'stop' }] },
              ],
        );
        writeSettings(testDir, {
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const result = await spawnCli(
            [cliPath(), '--profile', profile, '--goal', 'Deliver a reply', 'Reply'],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            testDir,
          );
          expect(result.status, result.stderr).toBe(2);
          expect(result.stdout).toContain('Completion verification blocked');
          expect(result.stdout).toContain('durable goal remains active');
          expect(result.stderr).not.toMatch(/Profile:/);
        } finally {
          await mock.close();
        }
      },
    );

    it.each(['full', 'bare', 'lite'])(
      'headless %s has unattended instructions and no ask_user capability',
      async (profile) => {
        const mock = await startModelMock(['mock-alpha']);
        writeSettings(testDir, {
          agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
          providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
        });
        try {
          const result = await spawnCli(
            [cliPath(), '--profile', profile, 'Interpret reasonably and reply'],
            createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
            testDir,
          );
          expect(result.status, result.stderr).toBe(0);
          const request = mock.capturedRequests()[0];
          const system = (request.messages as { role: string; content: string }[])
            .filter((m) => m.role === 'system')
            .map((m) => m.content)
            .join('\n');
          expect(system).toContain('Unattended mode: Never ask the user questions');
          expect(system).toContain('state any assumptions in your final response');
          expect(JSON.stringify(request.tools)).not.toContain('"name":"ask_user"');
        } finally {
          await mock.close();
        }
      },
    );

    it('headless auto-approve at home refuses without printing or waiting for a question', async () => {
      const result = await spawnCli(
        [cliPath(), '--auto-approve', '--profile', 'bare', 'Reply'],
        createTestChildEnv({ HOME: testDir, DISABLE_LOGGING: '1' }),
        testDir,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Headless startup refused');
      expect(result.stdout + result.stderr).not.toContain('Continue?');
    });
  }

  if (group === 'sandbox-writes') {
    // These run the real sandbox (bubblewrap on Linux, Seatbelt on macOS) with default settings. They are
    // not skipped when it is missing: the shell then asks for approval instead of running, which fails
    // the exit and denial assertions below, so a lane without the sandbox tools fails loudly.
    it.each<[string, 'outside' | 'scratch' | 'workspace']>([
      ['bare retains the outside-workspace edit approval boundary without asking headlessly', 'outside'],
      ['bare permits explicit sandbox scratch writes without approval', 'scratch'],
      ['bare permits workspace writes under the sandbox without approval', 'workspace'],
    ])('%s', async (_title, where) => {
      const workspace = path.join(testDir, 'workspace');
      fs.mkdirSync(workspace);
      const succeeds = where !== 'outside';
      const target = path.join({ outside: testDir, scratch: cliTempDir, workspace }[where], 'outside.txt');
      const content = 'fixture edit';
      const reply = succeeds ? 'Allowed edit completed.' : 'Outside edit denied; kept existing permissions.';
      const mock = await startModelMock(['mock-alpha'], (n) =>
        n === 1
          ? [
              {
                id: 'outside-edit',
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'outside-create',
                          type: 'function',
                          function: {
                            name: 'shell',
                            arguments: bareShellWriteArguments(target, content),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              { id: 'outside-edit', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            ]
          : [
              {
                id: 'done',
                choices: [{ delta: { role: 'assistant', content: reply } }],
              },
              { id: 'done', choices: [{ delta: {}, finish_reason: 'stop' }] },
            ],
      );
      writeSettings(testDir, {
        agent: { retryAttempts: 0, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
        providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl: mock.baseUrl, apiKey: 'test-key' }],
      });
      try {
        const result = await spawnCli(
          [cliPath(), '--profile', 'bare', 'Attempt the fixture edit'],
          createTestChildEnv({ HOME: testDir, TERM2_CONVERSATIONS_DIR: conversationsDir, DISABLE_LOGGING: '1' }),
          workspace,
        );
        expect(result.status, result.stderr).toBe(0);
        expect(fs.existsSync(target), JSON.stringify(lastWireToolExchange(mock.capturedRequests()))).toBe(succeeds);
        expect(result.stdout).toContain(reply);
        const toolExchange = lastWireToolExchange(mock.capturedRequests());
        expect(toolExchange.results).toHaveLength(1);
        // Bare edits through the shell, so the sandbox is the write boundary.
        if (succeeds) {
          expect(fs.readFileSync(target, 'utf8')).toBe(`${content}\n`);
          expect(toolExchange.results[0]?.content).toContain('exit 0');
          expect(result.stderr).not.toContain('[approval required]');
        } else {
          // The denial comes from the sandbox's read-only mount of everything it was not told to make writable,
          // so the shell reports EROFS ("Read-only file system") for a user-owned directory, as root or not
          // (a permission error would not name the mount). Naming the target shows the write itself failed.
          // A run without the sandbox would instead say the call "was not approved".
          const denial = toolExchange.results[0]?.content ?? '';
          expect(denial).toMatch(/exit [1-9]/);
          expect(denial).not.toContain('not approved');
          // Seatbelt words its denial differently and has not been run with these two; the exit is asserted there.
          if (process.platform === 'linux') {
            expect(denial).toContain(target);
            expect(denial).toContain('Read-only file system');
          }
        }
      } finally {
        await mock.close();
      }
    });
  }
}
