import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testCliPath, spawnTerminal, createTestChildEnv, type TerminalSession } from '../helpers/terminal-e2e.js';
import {
  HARNESS_IDLE_ENV,
  sendLine,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
  readHarnessComposerState,
  readHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';

// Runs the built terminal UI (`pnpm build` output, as CI does before test:e2e) in a real pty against
// an OpenAI-compatible chat-completions double, and reads what the terminal rendered.
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));
const TIMEOUT_MS = 120_000;

let session: TerminalSession | null = null;
let root = '';
let server: http.Server | null = null;
let received: string[] = [];
let hangingState = { closed: false };
let finishHanging: (() => void) | undefined;

afterEach(async () => {
  session?.dispose();
  session = null;
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
  received = [];
  hangingState = { closed: false };
  finishHanging = undefined;
});

type Reply = { text?: string; hang?: boolean; tool?: boolean; fail?: boolean; failMessage?: string };

/** One SSE reply per chat request, in order: a single shell call or plain text. */
async function startProvider(replies: Reply[]): Promise<string> {
  let requests = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push(body);
      const reply = replies[requests++] ?? { text: 'done' };
      if (reply.fail) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: reply.failMessage ?? 'retryable failure' } }));
        return;
      }
      const id = `chatcmpl-${requests}`;
      const frames: object[] = [{ id, choices: [{ delta: { role: 'assistant', content: reply.text } }] }];
      if (!reply.hang) frames.push({ id, choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const wire = frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n');
      // A hanging reply streams its text and then never finishes, like a long answer being cut short.
      if (reply.hang) {
        const state = hangingState;
        res.on('close', () => {
          state.closed = !res.writableFinished;
        });
        res.write(`${wire}\n`);
        finishHanging = () => {
          const delta = reply.tool
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'create_file',
                      arguments: JSON.stringify({ path: 'tool-result.txt', content: 'tool completed' }),
                    },
                  },
                ],
              }
            : { content: ' END-OF-STREAM' };
          res.end(
            `data: ${JSON.stringify({
              id,
              choices: [{ delta, finish_reason: reply.tool ? 'tool_calls' : 'stop' }],
            })}\n\ndata: [DONE]\n\n`,
          );
        };
      } else res.end(`${wire}\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`;
}

async function start(
  replies: Reply[],
  retryAttempts = 0,
  withSkill = false,
  args: string[] = [],
): Promise<{ idlePath: string }> {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-tool-rows-e2e-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'w');
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  if (withSkill) {
    const skill = path.join(workspace, '.agents', 'skills', 'dogfood');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(
      path.join(skill, 'SKILL.md'),
      '---\nname: dogfood\ndescription: scratch\n---\nQUEUE_SKILL_SENTINEL\n',
    );
  }
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'xclip'),
    `#!/usr/bin/env node\nprocess.stdout.write(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1sAAAAASUVORK5CYII=', 'base64'));\n`,
    { mode: 0o755 },
  );
  const baseUrl = await startProvider(replies);
  const idlePath = path.join(home, 'input-idle');
  const env = {
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    WAYLAND_DISPLAY: '',
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: path.join(root, 'conversations'),
    DISABLE_LOGGING: '1',
    [HARNESS_IDLE_ENV]: idlePath,
    // Ink suppresses dynamic terminal updates in CI mode; this test needs an interactive TUI.
    CI: 'false',
  };
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env: createTestChildEnv(env) });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts, modelSelection: { model: 'mock-alpha', provider: 'mockprov' } },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      // Sandbox off and GREEN commands: both run without an approval prompt.
      sandbox: { enabled: false },
    }),
  );

  session = spawnTerminal('node', [builtCli, ...args], { cwd: workspace, env });
  await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });
  return { idlePath };
}

const composer = (idlePath: string) => readHarnessComposerState(idlePath)?.value;
async function until(check: () => boolean, what: string): Promise<void> {
  // Same 15 s budget as before, polled at the harness waits' cadence: a 250 ms step added up to 250 ms per wait.
  await expect.poll(check, { timeout: 15_000, interval: 25, message: what }).toBe(true);
}

it('an interactive positional prompt starts one turn and leaves a live composer', { timeout: TIMEOUT_MS }, async () => {
  const first = 'Initial prompt from argv';
  const second = 'A message typed after startup';
  const { idlePath } = await start([{ text: 'ARGUMENT-REPLY' }, { text: 'KEYBOARD-REPLY' }], 0, false, ['-i', first]);
  await session!.waitForOutput('ARGUMENT-REPLY', 30_000);
  expect(received).toHaveLength(1);
  expect(received[0]).toContain(first);
  await sendLine(session!, idlePath, second, { timeoutMs: 30_000 });
  await session!.waitForOutput('KEYBOARD-REPLY', 30_000);
  expect(received).toHaveLength(2);
  expect(received[1]).toContain(second);
  session!.write('/quit');
  await waitForHarnessComposerValue(idlePath, '/quit', { timeoutMs: 30_000 });
  // submit-ok: /quit exits the process before sendLine can observe its handled counter.
  session!.write('\r');
  expect((await session!.waitForExit(30_000)).exitCode).toBe(0);
});

it('an argv slash command leaves no draft or command picker behind', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'AFTER-ARGV-COMMAND' }], 0, false, ['--interactive', '/help']);
  await session!.waitForOutput('Keyboard shortcuts', 30_000);
  await sendLine(session!, idlePath, 'follow the argv command', { timeoutMs: 30_000 });
  await session!.waitForOutput('AFTER-ARGV-COMMAND', 30_000);
  expect(received).toHaveLength(1);
  expect(received[0]).toContain('follow the argv command');
});

it('text and Enter in one write submit while a turn is streaming', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'STREAMING-TEXT', hang: true }, { text: 'STEERED-REPLY' }]);
  session!.write('first question');
  await waitForHarnessComposerValue(idlePath, 'first question', { timeoutMs: 60_000 });
  // submit-ok: the first turn hangs mid-stream; the steer below is sent while it still streams
  session!.write('\r');
  await session!.waitForOutput('STREAMING-TEXT', 60_000);
  // A sender that writes text and CR together while the stream renders: the draft must be sent, not kept.
  // submit-ok: the steer is sent while the hanging first reply is still streaming
  session!.write('steer now\r');
  await session!.waitForOutput('steer · mid-turn', 30_000);
  await until(() => composer(idlePath) === '', 'submitted steer clears the draft');
  expect(received).toHaveLength(1);
  expect(hangingState.closed).toBe(false);
  expect(session!.getVisibleOutput()).not.toContain('Stopped');
  finishHanging!();
  await session!.waitForOutput('STEERED-REPLY', 60_000);
  await until(() => received.length >= 2, 'steer dispatched after response finishes');
  expect(received[1]).toContain('steer now');
  expect(received[1]).toContain('END-OF-STREAM');
  expect(hangingState.closed).toBe(false);
});

it('retries a steered turn after a dropped connection', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([
    { text: 'ORIGINAL-PARTIAL', hang: true },
    {
      fail: true,
      failMessage: 'WebSocket connection closed before a terminal response event. (code=1006 reason="" unsent=0)',
    },
    { text: 'RECOVERED-ANSWER' },
  ]);
  session!.write('original question');
  await waitForHarnessComposerValue(idlePath, 'original question', { timeoutMs: 30_000 });
  // submit-ok: the original turn hangs mid-stream; the steer below is sent while it streams
  session!.write('\r');
  await session!.waitForOutput('ORIGINAL-PARTIAL', 60_000);
  session!.write('steer unique instruction');
  await waitForHarnessComposerValue(idlePath, 'steer unique instruction', { timeoutMs: 30_000 });
  // submit-ok: the steer is sent while the original reply is still streaming
  session!.write('\r');
  await session!.waitForOutput('steer · mid-turn', 30_000);
  finishHanging!();
  await session!.waitForOutput('Connection to the model dropped.', 60_000);
  await session!.waitForOutput('/retry to try again.', 60_000);
  expect(session!.getVisibleOutput()).not.toContain('WebSocket connection closed before a terminal response event');
  // sleep-ok: no automatic retry request follows the dropped connection (retryAttempts 0); a retry would be sent
  // at once to the local fixture, well inside 500 ms.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(received).toHaveLength(2);
  await sendLine(session!, idlePath, '/retry', { timeoutMs: 30_000 });
  await session!.waitForOutput('RECOVERED-ANSWER', 60_000);
  await until(() => received.length >= 3, 'retry request');
  expect(received[2]).toContain('steer unique instruction');
});

it('a steer waits for a retry response and then reaches the provider', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start(
    [{ fail: true }, { text: 'RECOVERED-PARTIAL', hang: true }, { text: 'AFTER-RECOVERY-STEER' }],
    1,
  );
  session!.write('retry question');
  await waitForHarnessComposerValue(idlePath, 'retry question', { timeoutMs: 60_000 });
  // submit-ok: the retried turn hangs mid-stream; the steer below is sent while it streams
  session!.write('\r');
  await session!.waitForOutput('RECOVERED-PARTIAL', 60_000);
  // submit-ok: the steer is sent while the retried reply is still streaming
  session!.write('recovery steer\r');
  await session!.waitForOutput('steer · mid-turn', 30_000);
  expect(received).toHaveLength(2);
  expect(hangingState.closed).toBe(false);
  finishHanging!();
  await session!.waitForOutput('AFTER-RECOVERY-STEER', 60_000);
  await until(() => received.length >= 3, 'the completed recovery stream is followed by the steer');
  expect(received[2]).toContain('recovery steer');
  expect(received[2]).toContain('RECOVERED-PARTIAL');
});

it('retry redraw restores older static history while the new response streams', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([
    { text: `HISTORY-PREFIX-MARKER\n${Array.from({ length: 70 }, (_, i) => `old-line-${i}`).join('\n')}` },
    { fail: true },
    { text: 'RETRY-STREAMING', hang: true },
  ]);
  let idle = readHarnessIdleGeneration(idlePath);
  await sendLine(session!, idlePath, 'earlier question', { timeoutMs: 60_000 });
  await session!.waitForOutput('HISTORY-PREFIX-MARKER', 60_000);
  idle = await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  await sendLine(session!, idlePath, 'question to retry', { timeoutMs: 60_000 });
  await session!.waitForOutput('retryable failure', 60_000);
  await session!.waitForOutput('Use /retry turn to try again.', 30_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  const before = session!.getOutput().length;
  session!.write('/retry turn');
  await waitForHarnessComposerValue(idlePath, '/retry turn', { timeoutMs: 30_000 });
  // submit-ok: the retry streams a hanging reply that the redraw check reads mid-stream
  session!.write('\r');
  await session!.waitForOutput('RETRY-STREAMING', 60_000);
  const retryOutput = session!.getVisibleOutput();
  expect(retryOutput).not.toMatch(/Command [0-9a-f-]+ finished: retried/);
  expect(retryOutput).not.toMatch(/Command [0-9a-f-]+ · retry · retried/);
  const redraw = '\u001b[2J\u001b[3J\u001b[H';
  await until(() => session!.getOutput().slice(before).includes(redraw), 'retry redraw');
  const afterClear = session!.getOutput().slice(session!.getOutput().lastIndexOf(redraw));
  expect(afterClear).toContain('HISTORY-PREFIX-MARKER');
});

it('retry redraws after authoritative history replacement', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ fail: true }, { text: 'RETRY-REPLY' }]);
  const idle = readHarnessIdleGeneration(idlePath);
  await sendLine(session!, idlePath, 'question to retry', { timeoutMs: 60_000 });
  await session!.waitForOutput('retryable failure', 60_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  const before = session!.getOutput().length;
  await sendLine(session!, idlePath, '/retry-turn', { timeoutMs: 30_000 });
  // Legacy /retry-turn prints no notice on success; the second request is the signal.
  await until(() => received.length >= 2, 'retry dispatches a second model request');
  await session!.waitForOutput('RETRY-REPLY', 15_000);
  expect(session!.getOutput().slice(before)).toContain('\u001b[2J\u001b[3J\u001b[H');
});

it('rewind and clear redraw the terminal after successful history replacement', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'REWIND-REPLY' }]);
  const idle = readHarnessIdleGeneration(idlePath);
  await sendLine(session!, idlePath, 'question to rewind', { timeoutMs: 60_000 });
  await session!.waitForOutput('REWIND-REPLY', 60_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });

  const erase = '\u001b[2J\u001b[3J\u001b[H';
  const beforeRewind = session!.getOutput().length;
  await sendLine(session!, idlePath, '/rewind last', { timeoutMs: 30_000 });
  await waitForHarnessComposerValue(idlePath, 'question to rewind', { timeoutMs: 30_000 });
  // Composer telemetry and PTY output arrive independently; wait for the redraw itself.
  await until(() => session!.getOutput().slice(beforeRewind).includes(erase), 'rewind redraws the terminal');

  session!.write('\x03');
  await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });
  const beforeClear = session!.getOutput().length;
  await sendLine(session!, idlePath, '/clear', { timeoutMs: 30_000 });
  await until(() => {
    const frame = session!.getOutput().slice(Math.max(session!.getOutput().lastIndexOf(erase), beforeClear));
    return frame.includes('term²') && !frame.includes('REWIND-REPLY') && !frame.includes('question to rewind');
  }, 'clear drops the old transcript from the visible screen');
});

it('a bracketed paste keeps its Enter as a newline and does not submit', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'done' }]);
  session!.write('\x1b[200~pasted line\r\x1b[201~');
  await until(() => composer(idlePath) === 'pasted line\n', 'the pasted block stays in the draft with a newline');
});

it('a chunk with several lines (unbracketed paste) is not auto-submitted', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'done' }]);
  // submit-ok: the multi-line chunk is the raw input under test; it must stay in the draft, not submit
  session!.write('one\rtwo\r');
  await until(() => composer(idlePath) === 'one\ntwo\n', 'the lines stay in the draft');
});

it(
  'text and Enter in one write after an existing draft send both and leave nothing behind',
  { timeout: TIMEOUT_MS },
  async () => {
    const { idlePath } = await start([{ text: 'REPLY-TO-ABCDEF' }]);
    session!.write('abc');
    await waitForHarnessComposerValue(idlePath, 'abc', { timeoutMs: 60_000 });
    const idleBeforeSend = readHarnessIdleGeneration(idlePath);
    // submit-ok: one chunk of text and Enter is the coalesced input under test
    session!.write('def\r');
    await session!.waitForOutput('REPLY-TO-ABCDEF', 30_000);
    // Read the draft once the turn is over and the composer owns input again, not after a fixed 1.5 s.
    await waitForHarnessIdleGeneration(idlePath, { after: idleBeforeSend, timeoutMs: 30_000 });
    expect(composer(idlePath), 'the old draft text was cleared with the send').toBe('');
    const logs = fs.readdirSync(path.join(root, 'conversations')).filter((name) => name.endsWith('.jsonl'));
    expect(logs.map((name) => fs.readFileSync(path.join(root, 'conversations', name), 'utf8')).join('\n')).toContain(
      'abcdef',
    );
  },
);

it('admits a steer at a tool boundary and can retry from the retained result', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([
    { text: 'TOOL-STREAM', hang: true, tool: true },
    { text: 'AFTER-TOOL' },
    { text: 'RETRY-FROM-TOOL' },
  ]);
  const idle = readHarnessIdleGeneration(idlePath);
  session!.write('first question');
  await waitForHarnessComposerValue(idlePath, 'first question', { timeoutMs: 60_000 });
  // submit-ok: the first turn hangs at the tool boundary; the steer below is typed while it streams
  session!.write('\r');
  await session!.waitForOutput('TOOL-STREAM', 60_000);
  session!.write('tool boundary steer');
  await waitForHarnessComposerValue(idlePath, 'tool boundary steer', { timeoutMs: 30_000 });
  // submit-ok: the steer is sent at the tool boundary while the turn still streams
  session!.write('\r');
  await session!.waitForOutput('steer · mid-turn', 30_000);
  expect(received).toHaveLength(1);
  expect(hangingState.closed).toBe(false);
  finishHanging!();
  await session!.waitForOutput('AFTER-TOOL', 60_000);
  expect(received).toHaveLength(2);
  expect(received[1]).toContain('tool boundary steer');
  expect(received[1]).toContain('tool completed');
  expect(session!.getVisibleOutput()).not.toContain('Stopped');

  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  await sendLine(session!, idlePath, '/retry tool', { timeoutMs: 30_000 });
  await session!.waitForOutput('RETRY-FROM-TOOL', 30_000);
  expect(received).toHaveLength(3);
  const { messages } = JSON.parse(received[2]!);
  expect(messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_1' }));
  const logDir = path.join(root, 'conversations');
  const log = fs
    .readdirSync(logDir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => fs.readFileSync(path.join(logDir, name), 'utf8'))
    .join('\n');
  expect(log.match(/"type":"tool_started"/g)).toHaveLength(1);
});

it('a second message sent while the first is still being sent is kept, not lost', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'STREAMING-TEXT', hang: true }, { text: 'done' }]);
  session!.write('first question');
  await waitForHarnessComposerValue(idlePath, 'first question', { timeoutMs: 60_000 });
  // submit-ok: the first turn hangs mid-stream; both steers below are sent while it streams
  session!.write('\r');
  await session!.waitForOutput('STREAMING-TEXT', 60_000);
  // Two messages a few milliseconds apart: the second arrives while the first send may still be in flight.
  // submit-ok: the first steer is sent while the hanging reply streams; the gap to the second is the behaviour under test
  session!.write('steer alpha\r');
  // sleep-ok: not a wait but the gap under test, two sends a few milliseconds apart; 15 ms keeps them in separate
  // reads while the first send is still in flight.
  await new Promise((resolve) => setTimeout(resolve, 15));
  // submit-ok: the second steer is sent a few ms after the first, the gap under test
  session!.write('steer bravo\r');
  const logged = () =>
    fs
      .readdirSync(path.join(root, 'conversations'))
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => fs.readFileSync(path.join(root, 'conversations', name), 'utf8'))
      .join('\n');
  // Wait for the first steer to land rather than a fixed 3 s.
  await expect.poll(logged, { timeout: 30_000, interval: 100 }).toContain('steer alpha');
  // The second one is either sent or still in the composer; it is never nowhere.
  const kept = () => logged().includes('steer bravo') || (composer(idlePath) ?? '').includes('steer bravo');
  await expect
    .poll(kept, { timeout: 30_000, interval: 100, message: 'the second steer is in the log or the draft' })
    .toBe(true);
});

it('finishes a reply before applying a queued steer without a stopped marker', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'PARTIAL-OLD-REPLY', hang: true }, { text: 'NEW-REPLY' }]);
  session!.write('first question');
  await waitForHarnessComposerValue(idlePath, 'first question', { timeoutMs: 60_000 });
  // submit-ok: the first turn hangs mid-stream; the steer below is sent while it streams
  session!.write('\r');
  await session!.waitForOutput('PARTIAL-OLD-REPLY', 60_000);
  session!.write('STEER-PROMPT');
  await waitForHarnessComposerValue(idlePath, 'STEER-PROMPT', { timeoutMs: 30_000 });
  // submit-ok: the steer is sent while the hanging reply streams; the queue order is checked after it
  session!.write('\r');
  await session!.waitForOutput('steer · mid-turn', 30_000);
  expect(received).toHaveLength(1);
  expect(hangingState.closed).toBe(false);
  finishHanging!();
  await session!.waitForOutput('NEW-REPLY', 60_000);
  expect(received[1]).toContain('END-OF-STREAM');
  expect(received[1]).toContain('STEER-PROMPT');
  const visible = session!.getVisibleOutput();
  expect(visible).not.toContain('Stopped');
  expect(visible.indexOf('PARTIAL-OLD-REPLY')).toBeGreaterThanOrEqual(0);
  expect(visible.indexOf('END-OF-STREAM')).toBeGreaterThan(visible.indexOf('PARTIAL-OLD-REPLY'));
  expect(visible.lastIndexOf('STEER-PROMPT')).toBeGreaterThan(visible.indexOf('END-OF-STREAM'));
  expect(visible.lastIndexOf('NEW-REPLY')).toBeGreaterThan(visible.lastIndexOf('STEER-PROMPT'));
});

it.skipIf(process.platform !== 'linux')(
  'edits a queued skill request without exposing or losing its body',
  { timeout: TIMEOUT_MS },
  async () => {
    const { idlePath } = await start(
      [{ text: 'PARTIAL-SKILL-QUEUE', hang: true }, { text: 'SKILL-QUEUE-REPLY' }],
      0,
      true,
    );
    const send = async (text: string) => {
      session!.write(text);
      await waitForHarnessComposerValue(idlePath, text, { timeoutMs: 60_000 });
      // submit-ok: every caller sends during the hanging PARTIAL-SKILL-QUEUE turn, so sendLine would wait on that turn
      session!.write('\r');
    };
    await send('first question');
    await session!.waitForOutput('PARTIAL-SKILL-QUEUE', 60_000);
    // Legacy activates a skill from its menu; the next message carries it.
    await send('/skills dogfood');
    await session!.waitForOutput('Skill "dogfood" activated.', 30_000);
    await send('queue request');
    await session!.waitForOutput('queued · after this turn', 30_000);
    await session!.waitForOutput('[Skill: dogfood]', 30_000);
    expect(session!.getVisibleOutput()).not.toContain('QUEUE_SKILL_SENTINEL');
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });
    // sleep-ok: the send's reply has to land before Up reaches the composer (a pending send keeps it inactive), and
    // mid-turn nothing publishes that; the local reply takes milliseconds, so 500 ms covers a loaded runner.
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Select the pending request through the legacy queue keyboard interaction.
    session!.write('\x1b[A');
    // The skills menu's footer also reads "navigate"; wait for the queue selection's own hint.
    await session!.waitForOutput('e edit │ d delete', 30_000);
    session!.write('\r');
    await waitForHarnessComposerValue(idlePath, 'queue request', { timeoutMs: 30_000 });
    expect(session!.getVisibleOutput()).not.toContain('QUEUE_SKILL_SENTINEL');
    session!.write('\x16');
    await session!.waitForOutput('[Pasted Image #1]', 30_000);
    expect(session!.getVisibleOutput()).not.toContain('QUEUE_SKILL_SENTINEL');
    // The editor re-renders after an image paste; keystrokes written during that remount are lost under load.
    // sleep-ok: the remounted editor has to subscribe before `-EDITED` (no published signal for the remount); 600 ms
    // is what stopped the loss under load.
    await new Promise((resolve) => setTimeout(resolve, 600));
    session!.write('-EDITED');
    await until(() => composer(idlePath)?.includes('-EDITED') === true, 'edited request with pasted image');
    session!.write('\r');
    // Legacy saves a queued edit without a notice; the emptied composer below marks it saved.
    expect(session!.getVisibleOutput()).not.toContain('QUEUE_SKILL_SENTINEL');
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });
    // sleep-ok: the queued edit's save reply has to land before Up (no published signal mid-turn); 500 ms as above.
    await new Promise((resolve) => setTimeout(resolve, 500));
    // A second edit through the same keys: select, Enter, append, Enter.
    session!.write('\x1b[A');
    await session!.waitForOutput('e edit │ d delete', 30_000);
    session!.write('\r');
    await until(() => composer(idlePath)?.includes('-EDITED') === true, 'queued request back in the editor');
    session!.write(' INLINE-EDIT');
    await until(() => composer(idlePath)?.includes('INLINE-EDIT') === true, 'second edit typed');
    session!.write('\r');
    await session!.waitForOutput('INLINE-EDIT', 30_000);
    await waitForHarnessComposerValue(idlePath, '', { timeoutMs: 30_000 });
    // Legacy interrupts with Esc twice; the queue pauses behind its prompt and nothing is sent until `r`.
    session!.write('\x1b');
    await session!.waitForOutput('Press Esc again to interrupt', 30_000);
    session!.write('\x1b');
    await session!.waitForOutput('Queue paused: 1 item pending.', 30_000);
    const requestsAtCancel = received.length;
    // sleep-ok: the paused queue sends nothing until `r`; a wrongly released item is sent as soon as the turn
    // stops, so 1.5 s after the pause prompt is far past when it would reach the local fixture.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(received).toHaveLength(requestsAtCancel);
    session!.write('r');
    await session!.waitForOutput('SKILL-QUEUE-REPLY', 60_000);
    const visible = session!.getVisibleOutput();
    expect(visible).toContain('[Skill: dogfood]');
    expect(visible).toContain('INLINE-EDIT');
    expect(visible).not.toContain('QUEUE_SKILL_SENTINEL');
    expect(received.join('\n')).toContain('QUEUE_SKILL_SENTINEL');
    expect(received.join('\n')).toContain('INLINE-EDIT');
    expect(received.join('\n')).toContain('image/png');
  },
);

it('submits a bracket-pasted slash command from the failed queue prompt', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([
    { text: 'TURN-BEFORE-FAILURE', hang: true, tool: true },
    { fail: true },
    { text: 'RETRIED-WITH-QUEUE-PAUSED' },
    { text: 'QUEUE-RESUMED-REPLY' },
  ]);
  session!.write('first question');
  await waitForHarnessComposerValue(idlePath, 'first question', { timeoutMs: 30_000 });
  // submit-ok: the provider is held open until a follow-up has queued.
  session!.write('\r');
  await session!.waitForOutput('TURN-BEFORE-FAILURE', 30_000);
  session!.write('queued question');
  await waitForHarnessComposerValue(idlePath, 'queued question', { timeoutMs: 30_000 });
  // submit-ok: Alt+Enter queues a follow-up instead of steering the held turn.
  session!.write('\x1b\r');
  await session!.waitForOutput('queued · after this turn', 30_000);
  finishHanging!();
  await session!.waitForOutput('Last turn failed.', 30_000);
  // submit-ok: exercise a supervisor pasting and pressing Enter in one terminal write.
  session!.write('\x1b[200~/retry turn\x1b[201~\r');
  await session!.waitForOutput('RETRIED-WITH-QUEUE-PAUSED', 30_000);
  await until(() => session!.getVisibleOutput().includes('Queue paused: 1 item pending.'), 'queue stays paused');
  expect(received).toHaveLength(3);
  session!.write('r');
  await session!.waitForOutput('QUEUE-RESUMED-REPLY', 30_000);
  expect(received[3]).toContain('queued question');
});

// Bare /undo opens legacy's rewind picker, after legacy's alias notice, and Enter restores the turn for editing.
it(
  'undo opens the legacy rewind picker and restores the selected prompt for editing',
  { timeout: TIMEOUT_MS },
  async () => {
    const { idlePath } = await start([{ text: 'UNDO-FIRST-REPLY' }, { text: 'UNDO-EDITED-REPLY' }]);
    const idle = readHarnessIdleGeneration(idlePath);
    await sendLine(session!, idlePath, 'undo original question', { timeoutMs: 60_000 });
    await session!.waitForOutput('UNDO-FIRST-REPLY', 60_000);
    await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
    session!.write('/undo');
    await waitForHarnessComposerValue(idlePath, '/undo', { timeoutMs: 60_000 });
    // submit-ok: /undo opens the rewind picker, which the test answers with Enter next
    session!.write('\r');
    await session!.waitForOutput('/undo is now /rewind edit — /rewind for the full picker.', 15_000);
    await session!.waitForOutput('↳ discards 1 reply', 15_000);
    expect(session!.getVisibleOutput()).toContain('❯  1. undo original question');
    expect(session!.getVisibleOutput()).toContain('↑↓ navigate │ ⏎ rewind & edit │ ⇥ resend instead │ Esc cancel');
    session!.write('\r');
    await waitForHarnessComposerValue(idlePath, 'undo original question', { timeoutMs: 60_000 });
    expect(received).toHaveLength(1);
    session!.write(' edited');
    await waitForHarnessComposerValue(idlePath, 'undo original question edited', { timeoutMs: 60_000 });
    // submit-ok: the picker restored this draft and the test appends to it; sendLine would type only the suffix
    session!.write('\r');
    await session!.waitForOutput('UNDO-EDITED-REPLY', 60_000);
    expect(received).toHaveLength(2);
    expect(received[1]).toContain('undo original question edited');
    const facts = fs
      .readdirSync(path.join(root, 'conversations'))
      .filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) =>
        fs
          .readFileSync(path.join(root, 'conversations', name), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line).fact),
      );
    expect(facts.some((fact) => fact.type === 'history_replaced' && fact.reason === 'rewind')).toBe(true);
  },
);

it('undo accepts an explicit last target without auto-sending', { timeout: TIMEOUT_MS }, async () => {
  const { idlePath } = await start([{ text: 'UNDO-LAST-REPLY' }]);
  const idle = readHarnessIdleGeneration(idlePath);
  await sendLine(session!, idlePath, 'explicit undo target', { timeoutMs: 60_000 });
  await session!.waitForOutput('UNDO-LAST-REPLY', 60_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  await sendLine(session!, idlePath, '/undo last', { timeoutMs: 60_000 });
  // Legacy's alias line goes with the rewound turn and is never drawn (scenario cmd-undo-last); the draft is the signal.
  await waitForHarnessComposerValue(idlePath, 'explicit undo target', { timeoutMs: 60_000 });
  expect(received).toHaveLength(1);
});
