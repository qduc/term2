import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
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
    onData(listener: (data: string) => void): void;
    onExit(listener: (exit: TerminalExit) => void): void;
    write(data: string): void;
    kill(): void;
  };
};

const PROMPT = 'Check the native console input path';
const REPLY = 'term2-console-smoke-reply';
const TIMEOUT_MS = 30_000;

const [installedCli, ptyPrefix] = process.argv.slice(2);
assert(installedCli && ptyPrefix, 'Usage: windows-tui-smoke.ts <installed dist/cli.js> <node-pty npm prefix>');
// Load the native terminal driver from the runner's temporary npm prefix.
const { spawn } = createRequire(join(resolve(ptyPrefix), 'package.json'))('node-pty') as PtyModule;
const world = createWorld('term2-console-smoke');
const provider = await startLoopbackProvider({ turns: [{ text: REPLY }] });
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

try {
  writeWorldSettings(world, provider.baseUrl, {
    agent: { contextCompaction: { enabled: false } },
    sandbox: { enabled: false },
  });
  const terminal = spawn(process.execPath, [resolve(installedCli)], {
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
    await typeLine(PROMPT);
    await waitFor('the rendered assistant reply', () => visibleOutput().includes(REPLY));
    const requests = provider.requests();
    assert.equal(requests.length, 1, 'The interactive turn should make one provider request');
    assert(
      requests[0].messages.some(({ role, content }) => role === 'user' && JSON.stringify(content)?.includes(PROMPT)),
      'The provider should receive the prompt entered in the terminal',
    );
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
    '[windows-tui-smoke] installed Term2 rendered a reply to typed input and exited cleanly\n',
    (error) => (error ? reject(error) : resolve()),
  );
});
process.exit(0);
