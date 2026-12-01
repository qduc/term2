import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testCliPath, spawnTerminal, createTestChildEnv, type TerminalSession } from '../helpers/terminal-e2e.js';
import {
  HARNESS_IDLE_ENV,
  readHarnessApprovalReady,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
} from '../helpers/harness-waits.js';
import { resolveSettingsDirectory } from '../../src/config/settings/settings-path.js';
import { getProviderIds } from '../../src/model/providers/index.js';

/**
 * Built CLI in a real PTY. Killing the CLI (not the PTY bridge) leaves a tool with no result.
 * Resume must paint that row settled: the command is still there, with the failed glyph and an
 * unknown-outcome label, and without a queued badge, a live timer, or the approval prompt.
 * Concise mode is the default, and an unknown outcome must not draw the completed check.
 */
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCli = testCliPath(path.join(projectRoot, 'dist', 'src', 'app', 'cli.js'));

let session: TerminalSession | null = null;
let root = '';
let server: http.Server | null = null;

afterEach(async () => {
  session?.dispose();
  session = null;
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  root = '';
});

function startProvider(
  steps: readonly { readonly calls?: readonly string[]; readonly text?: string; readonly hold?: boolean }[],
  releaseHeld: Promise<void>,
): Promise<string> {
  let posts = 0;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-alpha' }] }));
      return;
    }
    req.resume();
    req.on('end', () => {
      const step = steps[posts++] ?? { text: 'done' };
      const write = () => {
        const id = `chatcmpl-${posts}`;
        const delta = step.calls
          ? {
              role: 'assistant',
              tool_calls: step.calls.map((command, index) => ({
                index,
                id: `call_${index}`,
                type: 'function',
                function: { name: 'shell', arguments: JSON.stringify({ command }) },
              })),
            }
          : { role: 'assistant', content: step.text ?? 'done' };
        const frames = [
          { id, choices: [{ delta }] },
          { id, choices: [{ delta: {}, finish_reason: step.calls ? 'tool_calls' : 'stop' }] },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).join('\n')}\ndata: [DONE]\n\n`);
      };
      if (step.hold) void releaseHeld.then(write);
      else write();
    });
  });
  return new Promise((resolve) => {
    server!.listen(0, '127.0.0.1', () => {
      const address = server!.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve(`http://127.0.0.1:${port}/v1`);
    });
  });
}

function killCliChild(current: TerminalSession): void {
  // The bridge's death only hangs the CLI up, and that shutdown can write recovery facts.
  // The crash we want is the child gone before it can settle the turn.
  const bridgePid = current.bridgePid;
  const children = fs
    .readFileSync(`/proc/${bridgePid}/task/${bridgePid}/children`, 'utf8')
    .split(/\s+/)
    .filter(Boolean);
  for (const child of children) {
    const pid = Number(child);
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

function conversationId(conversations: string): string {
  const name = fs.readdirSync(conversations).find((entry) => entry.endsWith('.jsonl'));
  if (!name) throw new Error(`no conversation log in ${conversations}`);
  return name.replace(/\.jsonl$/, '');
}

async function launch(
  steps: readonly { readonly calls?: readonly string[]; readonly text?: string; readonly hold?: boolean }[],
  releaseHeld: Promise<void> = Promise.resolve(),
) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term2-transcript-status-')));
  const home = path.join(root, 'home');
  const work = path.join(root, 'w');
  const tmp = path.join(root, 'tmp');
  const conversations = path.join(root, 'conversations');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.mkdirSync(tmp);
  const baseUrl = await startProvider(steps, releaseHeld);
  const idlePath = path.join(home, 'input-idle');
  const env = createTestChildEnv({
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    TERM2_CONFIG_DIR: path.join(home, '.term2'),
    TERM2_CACHE_DIR: path.join(home, '.cache', 'term2'),
    TERM2_CONVERSATIONS_DIR: conversations,
    DISABLE_LOGGING: '1',
    CI: 'false',
    [HARNESS_IDLE_ENV]: idlePath,
  });
  const settingsDir = resolveSettingsDirectory({ homeDir: home, env });
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDir, 'settings.json'),
    JSON.stringify({
      agent: { retryAttempts: 0, disabledProviders: getProviderIds() },
      providers: [{ name: 'mockprov', type: 'openai-compatible', baseUrl, apiKey: 'test-key' }],
      sandbox: { enabled: false },
      shell: { autoApproveMode: 'off' },
    }),
  );
  const start = (args: string[]) =>
    spawnTerminal('node', [builtCli, '--in-process', '-m', 'mockprov/mock-alpha', ...args], {
      cwd: work,
      env,
      cols: 120,
      rows: 40,
    });
  return { conversations, idlePath, start };
}

/** Concise resume of an unobserved tool: failed glyph, unknown label, nothing that still looks live. */
function expectSettledUnknown(row: string | undefined, frame: string): void {
  expect(row, row).toBeDefined();
  expect(row, row).not.toContain('✓');
  expect(row, row).toContain('✗');
  expect(frame).toContain('outcome unknown');
  expect(row).not.toContain('(queued)');
  expect(row).not.toMatch(/\(\d+s\)/);
  expect(frame).not.toContain('Allow this action?');
  expect(frame).not.toContain('(queued)');
}

it('a killed approval prompt resumes as a settled row, not a queued one', { timeout: 120_000 }, async () => {
  const { conversations, idlePath, start } = await launch([{ calls: ['rm -f crash-reopen-marker.txt'] }]);
  session = start([]);
  await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });
  session.write('crash the called tool');
  await waitForHarnessComposerValue(idlePath, 'crash the called tool', { timeoutMs: 60_000 });
  // submit-ok: the turn waits on the approval prompt, so the line is not idle when Enter lands
  session.write('\r');
  await session.waitForOutput('Allow this action?', 60_000);
  await expect.poll(() => fs.existsSync(`${idlePath}.approval`), { timeout: 30_000 }).toBe(true);
  killCliChild(session);
  session.dispose();
  session = null;
  await expect
    .poll(() => {
      try {
        return fs.readFileSync(path.join(conversations, `${conversationId(conversations)}.jsonl`), 'utf8');
      } catch {
        return '';
      }
    })
    .toContain('crash-reopen-marker');
  fs.rmSync(idlePath, { force: true });
  fs.rmSync(`${idlePath}.approval`, { force: true });
  const id = conversationId(conversations);
  session = start(['--resume', id]);
  await session.waitForOutput('crash-reopen-marker', 60_000);
  // Resume of an already-settled turn publishes no idle edge (generation stays 0). The row text is the signal.
  const screen = session.getVisibleOutput();
  const frame = screen.slice(Math.max(0, screen.lastIndexOf('▌ term²')));
  const row = frame.split('\n').find((line) => line.includes('crash-reopen-marker'));
  expectSettledUnknown(row, frame);
});

it('a shell killed while running resumes as unknown, not completed', { timeout: 120_000 }, async () => {
  const { conversations, idlePath, start } = await launch([{ calls: ['sleep 30'] }]);
  session = start([]);
  await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });
  session.write('sleep until killed');
  await waitForHarnessComposerValue(idlePath, 'sleep until killed', { timeoutMs: 60_000 });
  // submit-ok: the turn waits on the approval prompt, so the line is not idle when Enter lands
  session.write('\r');
  await session.waitFor(
    () =>
      (readHarnessApprovalReady(idlePath)?.revision ?? 0) === 1 &&
      session!.getVisibleOutput().includes('Allow this action?'),
    'the one approval for the running shell',
    60_000,
  );
  // submit-ok: y is Allow once; the prompt owns this key, and the shell stays running until it is killed
  session.write('y');
  const tailOf = (screen: string) => screen.split('\n').slice(-18).join('\n');
  await session.waitFor(
    () => {
      const tail = tailOf(session!.getVisibleOutput());
      return tail.includes('sleep 30') && /\(\d+s\)/.test(tail) && !tail.includes('Allow this action?');
    },
    'the running sleep row',
    60_000,
  );
  expect(readHarnessApprovalReady(idlePath)?.revision).toBe(1);
  killCliChild(session);
  session.dispose();
  session = null;
  await expect
    .poll(() => {
      try {
        return fs.readFileSync(path.join(conversations, `${conversationId(conversations)}.jsonl`), 'utf8');
      } catch {
        return '';
      }
    })
    .toContain('sleep 30');
  fs.rmSync(idlePath, { force: true });
  fs.rmSync(`${idlePath}.approval`, { force: true });
  const id = conversationId(conversations);
  session = start(['--resume', id]);
  await session.waitForOutput('sleep 30', 60_000);
  // Resume of an already-settled turn publishes no idle edge (generation stays 0). The row text is the signal.
  const screen = session.getVisibleOutput();
  const frame = screen.slice(Math.max(0, screen.lastIndexOf('▌ term²')));
  const row = frame.split('\n').find((line) => line.includes('sleep 30'));
  expectSettledUnknown(row, frame);
});

it('an earlier approval and a later auto-approved call keep accepted order', { timeout: 120_000 }, async () => {
  // rm is the only approval. echo is drawn while that prompt is up and does not ask.
  // Two shells that both wait on approval are released on one tick, so the old shown-tick sort keeps them.
  const first = 'rm -f ORDER-FIRST.txt';
  const second = 'echo ORDER-SECOND';
  let releaseReply!: () => void;
  const replyHeld = new Promise<void>((resolve) => {
    releaseReply = resolve;
  });
  const { conversations, idlePath, start } = await launch(
    [{ calls: [first, second] }, { text: 'DONE-ORDER', hold: true }],
    replyHeld,
  );
  session = start([]);
  const idle = await waitForHarnessIdleGeneration(idlePath, { timeoutMs: 60_000 });
  session.write('run both');
  await waitForHarnessComposerValue(idlePath, 'run both', { timeoutMs: 60_000 });
  // submit-ok: the earlier call waits on approval, so the line is not idle when Enter lands
  session.write('\r');
  const tailOf = (screen: string) => screen.split('\n').slice(-18).join('\n');
  await session.waitFor(
    () => {
      const screen = session!.getVisibleOutput();
      const tail = tailOf(screen);
      return (
        (readHarnessApprovalReady(idlePath)?.revision ?? 0) === 1 &&
        screen.includes('echo ORDER-SECOND') &&
        tail.includes('rm -f ORDER-FIRST.txt') &&
        tail.includes('Allow this action?')
      );
    },
    'the later call drawn while the earlier waits on approval',
    60_000,
  );
  // runApprovalBatch keeps only the last decision of a pass, so this same rm prompt
  // can come back once. An upstream fix may accept the first answer. Either is enough.
  const orderHeld = (tail: string) => {
    const summaryAt = tail.lastIndexOf('Ran 1 shell command');
    const laterAt = tail.lastIndexOf('ORDER-SECOND');
    return (
      summaryAt >= 0 && laterAt > summaryAt && !tail.includes('ORDER-FIRST') && !tail.includes('Allow this action?')
    );
  };
  const samePromptAgain = (tail: string) =>
    (readHarnessApprovalReady(idlePath)?.revision ?? 0) >= 2 &&
    tail.includes('rm -f ORDER-FIRST.txt') &&
    tail.includes('Allow this action?');
  // submit-ok: y is Allow once; the prompt owns this key. echo does not ask.
  session.write('y');
  await session.waitFor(
    () => {
      const tail = tailOf(session!.getVisibleOutput());
      return orderHeld(tail) || samePromptAgain(tail);
    },
    'the open tool run, or the same approval asked again',
    60_000,
  );
  if (!orderHeld(tailOf(session.getVisibleOutput()))) {
    // submit-ok: the same rm prompt was asked again. One more y. A third prompt is not this pair.
    session.write('y');
  }
  // The reply is held, so the tool run stays open. Concise mode keeps the last call on its own
  // row. The banner is not reprinted, and the approval prompt stays in the cumulative stream, so
  // the live order is the last 18 lines.
  await session.waitFor(
    () => {
      const tail = tailOf(session!.getVisibleOutput());
      const summaryAt = tail.lastIndexOf('Ran 1 shell command');
      const laterAt = tail.lastIndexOf('ORDER-SECOND');
      return (
        summaryAt >= 0 && laterAt > summaryAt && !tail.includes('ORDER-FIRST') && !tail.includes('Allow this action?')
      );
    },
    'the open tool run keeps the later call under the summary',
    60_000,
  );
  const liveTail = tailOf(session.getVisibleOutput());
  const summaryAt = liveTail.lastIndexOf('Ran 1 shell command');
  const laterAt = liveTail.lastIndexOf('ORDER-SECOND');
  expect(summaryAt, liveTail).toBeGreaterThanOrEqual(0);
  expect(laterAt, liveTail).toBeGreaterThan(summaryAt);
  expect(liveTail, liveTail).not.toContain('ORDER-FIRST');
  releaseReply();
  await session.waitForOutput('DONE-ORDER', 60_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  // One answer, or the same prompt asked once more. A further republish is a different batch.
  expect([1, 2]).toContain(readHarnessApprovalReady(idlePath)?.revision);
  killCliChild(session);
  session.dispose();
  session = null;
  fs.rmSync(idlePath, { force: true });
  const id = conversationId(conversations);
  session = start(['--resume', id]);
  await session.waitForOutput('DONE-ORDER', 60_000);
  const resumed = session.getVisibleOutput();
  const resumedFrame = resumed.slice(Math.max(0, resumed.lastIndexOf('▌ term²')));
  // A closed run of two successes folds both commands into one summary, so the names leave the screen.
  // The open frame above is where the paint shows their order. Resume must still not look active.
  expect(resumedFrame).toContain('Ran 2 shell commands');
  expect(resumedFrame).toContain('DONE-ORDER');
  expect(resumedFrame).not.toContain('Allow this action?');
  expect(resumedFrame).not.toContain('(queued)');
  expect(resumedFrame).not.toMatch(/\(\d+s\)/);
});
