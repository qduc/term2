// Must stay first: hides the developer's home and secrets from the run.
import '../tests/helpers/isolate-test-env.js';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { displaySessionId } from '../src/protocol/session-id.js';
import {
  createWorld,
  removeWorld,
  startLoopbackProvider,
  writeWorldSettings,
} from '../tests/helpers/loopback-chat-world.js';

type TerminalExit = { exitCode: number; signal?: number };
type PtyModule = {
  spawn(
    file: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
  ): {
    readonly pid: number;
    onData(listener: (data: string) => void): void;
    onExit(listener: (exit: TerminalExit) => void): void;
    write(data: string): void;
    kill(): void;
  };
};

const PROMPT = 'Check the native console input path';
const REPLY = 'term2-console-smoke-reply';
const FOLLOW_UP = 'Check the same session after two restarts';
const FOLLOW_UP_REPLY = 'term2-console-restart-reply';
const TIMEOUT_MS = 30_000;

const [installedCli, ptyPrefix] = process.argv.slice(2);
assert(installedCli && ptyPrefix, 'Usage: windows-tui-smoke.ts <installed dist/cli.js> <node-pty npm prefix>');
const windows = process.platform === 'win32';
// Load the native terminal driver from the runner's temporary npm prefix.
const { spawn } = createRequire(join(resolve(ptyPrefix), 'package.json'))('node-pty') as PtyModule;
const world = createWorld('term2-console-smoke');
const provider = await startLoopbackProvider({ turns: [{ text: REPLY }, { text: FOLLOW_UP_REPLY }] });
let output = '';
let exit: TerminalExit | undefined;

function visibleOutput(): string {
  return stripVTControlCharacters(output);
}

async function waitFor(description: string, ready: () => boolean, whileRunning = true): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    if (whileRunning && exit) throw new Error(`Term2 exited (${exit.exitCode}) while waiting for ${description}`);
    await delay(25);
  }
}

function windowsWorker(supervisorPid: number): number {
  const pids = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${supervisorPid}').ProcessId`,
    ],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true },
  )
    .trim()
    .split(/\s+/u)
    .map(Number)
    .filter((pid) => pid > 0);
  assert.equal(pids.length, 1, `Expected one worker under Windows TUI supervisor ${supervisorPid}; found ${pids}`);
  return pids[0];
}

try {
  writeWorldSettings(world, provider.baseUrl, {
    agent: { contextCompaction: { enabled: false } },
    sandbox: { enabled: false },
  });
  const terminal = spawn(process.execPath, [resolve(installedCli), ...(windows ? ['-i', PROMPT] : [])], {
    cwd: world.workspace,
    env: world.env,
    cols: 120,
    rows: 36,
  });
  terminal.onData((data) => {
    output += data;
  });
  terminal.onExit((result) => {
    exit = result;
  });
  try {
    const typeLine = async (text: string): Promise<void> => {
      const offset = visibleOutput().length;
      terminal.write(text);
      await waitFor(`composer text ${JSON.stringify(text)}`, () => visibleOutput().slice(offset).includes(text));
      terminal.write('\r');
    };
    await waitFor('the configured model in the terminal', () => visibleOutput().includes('mock-alpha'));
    if (!windows) await typeLine(PROMPT);
    await waitFor('the rendered assistant reply', () => visibleOutput().includes(REPLY));
    const requests = provider.requests();
    assert.equal(requests.length, 1, 'The interactive turn should make one provider request');
    assert(
      requests[0].messages.some(({ role, content }) => role === 'user' && JSON.stringify(content)?.includes(PROMPT)),
      'The provider should receive the initial interactive prompt',
    );
    if (windows) {
      const logs = readdirSync(world.conversations).filter((name) => name.endsWith('.jsonl'));
      assert.equal(logs.length, 1, 'Expected one persisted conversation before the first restart');
      const sessionId = displaySessionId(logs[0].slice(0, -'.jsonl'.length));
      let worker = windowsWorker(terminal.pid);
      for (let restart = 0; restart < 2; restart += 1) {
        const offset = visibleOutput().length;
        const resumed = () => /Resumed conversation: (\S+)[\r\n]/u.exec(visibleOutput().slice(offset));
        await typeLine('/restart');
        await waitFor('a resumed conversation with the configured model', () => {
          const match = resumed();
          return (
            !!match &&
            visibleOutput()
              .slice(offset + match.index + match[0].length)
              .includes('mock-alpha')
          );
        });
        const resumedId = resumed()?.[1];
        assert.equal(resumedId, sessionId, 'Each restart must resume the original logical session');
        const successor = windowsWorker(terminal.pid);
        assert.notEqual(successor, worker, 'Restart must load a new worker process');
        assert.throws(() => process.kill(worker, 0), { code: 'ESRCH' }, 'The previous worker must have exited');
        worker = successor;
        assert.equal(provider.requests().length, 1, 'Restart must not replay the prompt');
      }
      await typeLine(FOLLOW_UP);
      await waitFor('the rendered reply after restart', () => visibleOutput().includes(FOLLOW_UP_REPLY));
      const afterRestart = provider.requests();
      assert.equal(afterRestart.length, 2, 'Only the newly typed prompt should run after restart');
      assert(
        afterRestart[1].messages.some(
          ({ role, content }) => role === 'assistant' && JSON.stringify(content)?.includes(REPLY),
        ),
        'The post-restart turn should include the earlier assistant reply',
      );
    }
    await typeLine('/quit');
    await waitFor('a clean exit after /quit', () => exit !== undefined, false);
    assert.equal(exit?.exitCode, 0, `Term2 exited with ${JSON.stringify(exit)}`);
    assert(
      visibleOutput().includes('To resume this conversation:'),
      'Term2 should finish and save the interactive turn',
    );
  } finally {
    if (!exit) terminal.kill();
  }
} catch (error) {
  console.error(`[windows-tui-smoke] terminal output (tail):\n${visibleOutput().slice(-8000)}`);
  throw error;
} finally {
  await provider.close();
  removeWorld(world);
}

// The Windows terminal driver can keep the probe process alive after the
// actual Term2 process and fixture server have both exited. Flush the success
// message and finish this standalone probe only after assertions and cleanup.
await new Promise<void>((resolve, reject) => {
  process.stdout.write(
    `[windows-tui-smoke] installed Term2 ${
      windows
        ? 'restarted twice without replaying its launch prompt, rendered a reply to typed input'
        : 'rendered a reply to typed input'
    } and exited cleanly\n`,
    (error) => (error ? reject(error) : resolve()),
  );
});
process.exit(0);
