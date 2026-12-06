import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { stderr } from 'node:process';
import { exitCodeForSignal } from '../../shared/lib/exit-on-closed-pipe.js';
import type { DirectRestartPlan } from './launch-tui-restart.js';

const WORKER_PARENT = 'TERM2_INTERNAL_TUI_SUPERVISOR_PID';
let worker: boolean | undefined;

export function isWindowsTuiWorker(): boolean {
  if (process.platform !== 'win32') return false;
  if (worker === undefined) {
    worker = process.connected === true && process.env[WORKER_PARENT] === String(process.ppid);
    delete process.env[WORKER_PARENT];
  }
  return worker;
}

export function canSuperviseWindowsTui(entry: string | undefined): entry is string {
  return Boolean(
    entry &&
      process.execArgv.length === 0 &&
      !process.env.NODE_OPTIONS?.trim() &&
      statSync(entry, { throwIfNoEntry: false })?.isFile(),
  );
}

type WorkerLaunch = { args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string };
type Replacement = WorkerLaunch & { manualCommand: string; type: 'restart-ready' };

function isReplacement(message: unknown, entry: string): message is Replacement {
  if (!message || typeof message !== 'object') return false;
  const { type, args, cwd, env, manualCommand } = message as Partial<Replacement>;
  return (
    type === 'restart-ready' &&
    Array.isArray(args) &&
    args[0] === entry &&
    args[1] === '--resume' &&
    args.length >= 3 &&
    args.every((arg) => typeof arg === 'string') &&
    typeof cwd === 'string' &&
    typeof manualCommand === 'string' &&
    Boolean(env && typeof env === 'object' && Object.values(env).every((value) => typeof value === 'string'))
  );
}

/** Stage only after the old worker has closed terminal input as well as the writer. */
export async function sendWindowsRestart(plan: DirectRestartPlan): Promise<void> {
  if (!isWindowsTuiWorker() || !process.connected || !process.send) {
    throw new Error('The Windows TUI restart supervisor is no longer connected.');
  }
  const { args, env, manualCommand } = plan;
  const message: Replacement = { type: 'restart-ready', args, env, manualCommand, cwd: process.cwd() };
  await new Promise<void>((resolve, reject) => {
    process.send!(message, undefined, undefined, (error) => (error ? reject(error) : resolve()));
  });
}

/** Keep one wait target for the original shell; workers never spawn their successors. */
export async function superviseWindowsTui(entry: string, initialArgs: readonly string[]): Promise<number> {
  let replacement: Replacement | undefined;
  let readyForHandoff = false;
  let interruptHandoff = false;
  // In cooked mode the console delivers Ctrl+C to both processes. The worker
  // owns the interrupt while running; a handoff itself must not reopen the UI.
  const onInterrupt = () => {
    if (readyForHandoff) interruptHandoff = true;
  };
  process.on('SIGINT', onInterrupt);
  try {
    for (;;) {
      const launch: WorkerLaunch = replacement ?? {
        args: [entry, ...initialArgs],
        env: process.env,
        cwd: process.cwd(),
      };
      const recovery = replacement?.manualCommand;
      replacement = undefined;
      let invalidMessage = false;
      let code: number;
      try {
        code = await new Promise<number>((resolve, reject) => {
          const child = spawn(process.execPath, launch.args, {
            cwd: launch.cwd,
            env: { ...launch.env, [WORKER_PARENT]: String(process.pid) },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
          });
          child.on('message', (message) => {
            if (replacement || !isReplacement(message, entry)) {
              invalidMessage = true;
            } else {
              readyForHandoff = true;
              replacement = message;
            }
          });
          child.once('error', reject);
          child.once('close', (status, signal) => resolve(status ?? (signal ? exitCodeForSignal(signal) : 1)));
        });
      } catch (error) {
        stderr.write(`Could not start the Windows TUI: ${error instanceof Error ? error.message : String(error)}\n`);
        if (recovery) stderr.write(`Restart recovery command: ${recovery}\n`);
        return 1;
      }
      if (invalidMessage) {
        stderr.write('Invalid Windows restart handoff; no replacement started.\n');
        return 1;
      }
      if (code !== 0 || !replacement) return code;
      if (interruptHandoff) return 130;
      readyForHandoff = false;
    }
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}
