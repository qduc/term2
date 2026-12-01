/**
 * CLI runner for `term2 daemon [start|status|stop]`.
 */
import { connectOrStartDaemon, sendSingleRpc } from './daemon-bootstrap.js';
import type { DaemonCliArgs } from './daemon-args.js';
import { anchorDaemonEnvironmentPaths } from './launches/launch-environment.js';
import { resolvedStorePath } from './store-paths.js';

export async function launchDirectDaemon(args: DaemonCliArgs): Promise<number> {
  if (args.action === 'status' || args.action === 'stop') {
    const connected = await connectOrStartDaemon({
      clientKind: 'daemon_cli',
      allowAutoStart: false,
      allowIdleUpgrade: false,
      ...(args.socketPath ? { socketPath: args.socketPath } : {}),
      ...(args.stateDir ? { stateDir: args.stateDir } : {}),
    }).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
      process.stderr.write(`term2 daemon ${args.action}: no term2 daemon is running\n`);
      return null;
    });
    if (!connected) return 1;
    try {
      const response =
        args.action === 'status'
          ? await sendSingleRpc(connected.socket, 'cli-status-1', 'daemon.status', {})
          : await sendSingleRpc(connected.socket, 'cli-stop-1', 'daemon.shutdown', {
              mode: args.force ? 'immediate' : 'graceful',
            });
      if (!response.ok) {
        process.stderr.write(`term2 daemon ${args.action}: ${response.error.message}\n`);
        return 1;
      }
      process.stdout.write(`${JSON.stringify(response.result, null, 2)}\n`);
      return 0;
    } finally {
      connected.socket.destroy();
    }
  }

  const socketPath = args.socketPath && resolvedStorePath(args.socketPath);
  const stateDir = args.stateDir && resolvedStorePath(args.stateDir);
  anchorDaemonEnvironmentPaths(process.env, process.cwd());
  try {
    process.chdir(process.env.HOME || '/');
  } catch (error) {
    // A valid launch may have an isolated HOME that does not exist yet.
    if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    process.chdir('/');
  }

  const { startTerm2Daemon } = await import('./daemon.js');
  const handle = await startTerm2Daemon({
    socketPath,
    stateDir,
    ...(args.idleExitMs ? { idleExitMs: args.idleExitMs } : {}),
  });
  if (handle.kind === 'already_running') {
    return 0;
  }

  let signalCount = 0;
  const onSignal = (): void => {
    signalCount += 1;
    void handle.shutdown({ mode: signalCount > 1 ? 'immediate' : 'graceful' });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await handle.closed;
    return 0;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
