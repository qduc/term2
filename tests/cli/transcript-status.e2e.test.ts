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
 * Built CLI in a real PTY. A tool still waiting on approval is only `called`. Killing the CLI
 * (not the PTY bridge) leaves that fact and no recovery `turn_ended`. Resume must paint the row
 * settled: the command is still there, without a queued badge, a live timer, or the approval prompt.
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
  expect(row, frame).toBeDefined();
  expect(row).not.toContain('(queued)');
  expect(row).not.toMatch(/\(\d+s\)/);
  expect(frame).not.toContain('Allow this action?');
  expect(frame).not.toContain('(queued)');
});

it('two calls keep accepted order on the live frame and after resume', { timeout: 120_000 }, async () => {
  // Both fail so the closed concise group names them, in member order, on the settled frame.
  // A successful pair collapses to "Ran 2 shell commands" and the commands leave the screen.
  const first = "printf '%s\\n' ORDER-FIRST; exit 1";
  const second = "printf '%s\\n' ORDER-SECOND; exit 1";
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
  // submit-ok: the first call waits on approval, so the line is not idle when Enter lands
  session.write('\r');
  // A batch of staged calls asks every one, then asks the earlier ones again: only the last
  // answer of a pass is kept (agent-core runApprovalBatch). Answer each prompt the turn opens.
  let seenApproval = 0;
  const tailOf = (screen: string) => screen.split('\n').slice(-18).join('\n');
  const toolsSettled = () => tailOf(session!.getVisibleOutput()).includes('Ran 1 shell command');
  for (
    let attempt = 0;
    attempt < 4 && !session.getVisibleOutput().includes('DONE-ORDER') && !toolsSettled();
    attempt++
  ) {
    await session.waitFor(
      () => {
        const screen = session!.getVisibleOutput();
        if (screen.includes('DONE-ORDER') || toolsSettled()) return true;
        const revision = readHarnessApprovalReady(idlePath)?.revision ?? 0;
        return revision > seenApproval && screen.includes('Allow this action?');
      },
      'the next approval prompt or the settled tool run',
      30_000,
    );
    if (session.getVisibleOutput().includes('DONE-ORDER') || toolsSettled()) break;
    seenApproval = readHarnessApprovalReady(idlePath)?.revision ?? seenApproval;
    // submit-ok: y is Allow once; the prompt owns this key, and the turn stays open until it is answered
    session.write('y');
  }
  // The reply is held, so the tool run stays open. Concise mode keeps the last call on its own
  // row. The banner is not reprinted, so the live order is the tail, after the approval dialog.
  await session.waitFor(
    () => {
      const tail = tailOf(session!.getVisibleOutput());
      return tail.includes('ORDER-SECOND') && !tail.includes('Allow this action?');
    },
    'the open tool run to show the later call',
    30_000,
  );
  const liveTail = tailOf(session.getVisibleOutput());
  // The earlier call is the folded one. The later call is the row kept under the summary.
  const summaryAt = liveTail.lastIndexOf('Ran 1 shell command');
  const laterAt = liveTail.lastIndexOf('ORDER-SECOND');
  expect(summaryAt, liveTail).toBeGreaterThanOrEqual(0);
  expect(laterAt, liveTail).toBeGreaterThan(summaryAt);
  expect(liveTail, liveTail).not.toContain('ORDER-FIRST');
  releaseReply();
  await session.waitForOutput('DONE-ORDER', 60_000);
  await waitForHarnessIdleGeneration(idlePath, { after: idle, timeoutMs: 60_000 });
  killCliChild(session);
  session.dispose();
  session = null;
  fs.rmSync(idlePath, { force: true });
  const id = conversationId(conversations);
  session = start(['--resume', id]);
  await session.waitForOutput('DONE-ORDER', 60_000);
  const resumed = session.getVisibleOutput();
  const resumedFrame = resumed.slice(Math.max(0, resumed.lastIndexOf('▌ term²')));
  // A closed run folds both commands into one summary, so the names are not on the resumed screen.
  // The open frame above is where the paint shows their order. Resume must still not look active.
  expect(resumedFrame).toContain('Ran 2 shell commands');
  expect(resumedFrame).toContain('DONE-ORDER');
  expect(resumedFrame).not.toContain('Allow this action?');
  expect(resumedFrame).not.toContain('(queued)');
  expect(resumedFrame).not.toMatch(/\(\d+s\)/);
});
