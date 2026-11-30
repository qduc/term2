import { testCliPath } from '../tests/helpers/terminal-e2e.js';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { listControlAdvertisements } from '../src/clients/control-socket/control-socket.js';
import {
  HANG_BACKSTOP_MS,
  READINESS_TIMEOUT_MS,
  createIsolatedWorkspaceLease,
  writePtyTextAndSubmit,
} from './provider-black-box/provider-test-harness.js';

const productionEnv = {
  NODE_ENV: 'production',
  VITEST: undefined,
  AVA_PATH: undefined,
  JEST_WORKER_ID: undefined,
  TERM2_TEST_MODE: undefined,
  NODE_OPTIONS: undefined,
};
const reply = (content: string, tool?: Record<string, unknown>) =>
  `data: ${JSON.stringify({
    id: 'fixture',
    object: 'chat.completion.chunk',
    model: 'fixture',
    choices: [
      {
        index: 0,
        delta: tool ? { role: 'assistant', tool_calls: [tool] } : { role: 'assistant', content },
        finish_reason: tool ? 'tool_calls' : 'stop',
      },
    ],
  })}\n\ndata: [DONE]\n\n`;

async function rpc(socketPath: string, method: string, params?: unknown): Promise<any> {
  const socket = connect(socketPath);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  try {
    socket.write(JSON.stringify({ v: 1, id: 'hello', method: 'hello' }) + '\n');
    await lines.next();
    socket.write(JSON.stringify({ v: 1, id: 'call', method, params }) + '\n');
    return JSON.parse((await lines.next()).value!);
  } finally {
    socket.destroy();
  }
}

async function restartOwnership(mode: 'foreground' | 'background'): Promise<void> {
  let requests = 0;
  let finishForeground: (() => void) | undefined;
  let work = '';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
        return;
      }
      requests++;
      res.setHeader('Content-Type', 'text/event-stream');
      if (mode === 'foreground' && requests === 1) {
        finishForeground = () => res.end(reply('foreground-finished'));
        return;
      }
      if (mode === 'background' && requests === 1) {
        res.end(
          reply('', {
            index: 0,
            id: 'bg-call',
            type: 'function',
            function: {
              name: 'shell',
              arguments: JSON.stringify({
                command: `'${process.execPath}' -e ${JSON.stringify(
                  `require('node:fs').writeFileSync(${JSON.stringify(
                    join(work, 'owned-child.pid'),
                  )}, String(process.pid)); setTimeout(() => {}, 60000)`,
                )}`,
                background: true,
                timeout_ms: 90000,
              }),
            },
          }),
        );
        return;
      }
      res.end(reply('work-fixture-ready'));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const workspace = await createIsolatedWorkspaceLease({
    env: productionEnv,
    prepare: async (root, paths) => {
      work = join(root, 'work');
      await mkdir(work);
      await mkdir(join(root, 'runtime'), { mode: 0o700 });
      await mkdir(paths.logDir, { recursive: true });
      await writeFile(
        join(paths.logDir, 'settings.json'),
        JSON.stringify({
          providers: [
            {
              id: 'fixture-provider',
              name: 'Fixture',
              type: 'openai-compatible',
              baseUrl: `http://127.0.0.1:${address.port}`,
              apiKey: 'fixture-key',
            },
          ],
          agent: {
            modelSelection: { model: 'fixture', provider: 'fixture-provider' },
            completionVerification: false,
          },
          // This journey tests ownership, not sandbox availability or approval.
          shell: { autoApproveMode: 'always' },
          sandbox: { enabled: false },
          memory: { enabled: false },
        }),
      );
    },
  });
  try {
    const runtimeDir = join(workspace.root, 'runtime');
    const child = await workspace.start({
      command: process.execPath,
      args: [testCliPath(resolve('dist/cli.js')), '--profile', 'bare', '--control-socket=restart-work'],
      cwd: work,
      env: { ...productionEnv, XDG_RUNTIME_DIR: runtimeDir },
      cols: 180,
      rows: 50,
    });
    await child.waitForIdleInput();
    const socketPath = () => listControlAdvertisements(runtimeDir)[0]!.socketPath;
    const idle = child.readIdleGeneration();
    // submit-ok: the foreground turn stays open until the test calls finishForeground, so it never goes quiet
    await writePtyTextAndSubmit(child, 'start owned work');
    await expect.poll(() => requests, { timeout: READINESS_TIMEOUT_MS }).toBeGreaterThan(0);
    if (mode === 'foreground') {
      // submit-ok: /restart stop is sent while the foreground operation still runs, so the test steers mid-turn
      await writePtyTextAndSubmit(child, '/restart stop');
      await child.waitForVisibleOutput('Finish or stop the current foreground operation');
      expect(requests).toBe(1);
      finishForeground!();
      await child.waitForIdleInput({ after: idle });
    } else {
      await child.waitForVisibleOutput('work-fixture-ready');
      await child.waitForIdleInput({ after: idle });
      const tasks = async () => (await rpc(socketPath(), 'get', { topic: 'background' })).result.tasks;
      expect((await tasks()).some((task: any) => task.status === 'running')).toBe(true);
      // A running task only means the shell started; the node child writes its pid once it has booted, which
      // under load can lag the task's running status.
      const readPid = async () =>
        Number((await readFile(join(work, 'owned-child.pid'), 'utf8').catch(() => '')).trim());
      await expect.poll(readPid, { timeout: 30_000 }).toBeGreaterThan(0);
      const ownedPid = await readPid();
      expect(ownedPid).toBeGreaterThan(0);
      // submit-ok: /restart replaces the process; the test reads the new process output instead
      await writePtyTextAndSubmit(child, '/restart');
      await child.waitForVisibleOutput('Live background work:');
      expect((await tasks()).some((task: any) => task.status === 'running')).toBe(true);
      expect(ownedPid).toBeGreaterThan(0);
      // submit-ok: /restart stop replaces the process; the test waits for the resumed conversation
      await writePtyTextAndSubmit(child, '/restart stop');
      await child.waitForVisibleOutput('Resumed conversation:');
      const logs = (await readdir(workspace.paths.conversationsDir)).filter((file) => file.endsWith('.jsonl'));
      const log = await readFile(join(workspace.paths.conversationsDir, logs[0]!), 'utf8');
      const records = log
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      // Native persistence records facts, not legacy events. Observe the same
      // shell completion contract without requiring the legacy storage format.
      const shellTasks = new Set(
        records
          .filter(({ fact }) => fact?.type === 'task_started' && fact.task.kind === 'shell')
          .map(({ fact }) => fact.task.taskId),
      );
      const events = records.map(({ event, fact }) =>
        fact?.type === 'task_finished' && shellTasks.has(fact.taskId)
          ? { type: 'background_shell_completed', status: fact.result.kind }
          : event ?? fact,
      );
      expect(events.filter((event) => event.type === 'background_shell_completed')).toEqual([
        expect.objectContaining({ status: 'cancelled' }),
      ]);
    }
    if (mode === 'background')
      await expect.poll(() => child.readComposerRevision(), { timeout: READINESS_TIMEOUT_MS }).toBe(1);
    // submit-ok: /quit ends the process; the test waits for its exit
    await writePtyTextAndSubmit(child, '/quit');
    await child.waitForExit();
  } finally {
    finishForeground?.();
    await workspace.cleanup();
    await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())));
  }
}

const restartable = process.platform === 'linux' && Boolean(process.execve);
const name = 'restart handles real %s ownership without discarding or automatically running retained input';
it.skipIf(!restartable).each(['foreground', 'background'] as const)(name, restartOwnership, HANG_BACKSTOP_MS);
