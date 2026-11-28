import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Set in each test worker and inherited by every CLI, shell and fixture process it starts. */
export const TEST_OWNER_ENV = 'TERM2_TEST_OWNER';

/**
 * SIGKILL processes this worker started that outlived their test workspace.
 *
 * The CLI runs shell calls in their own process group, so killing the CLI's group leaves a
 * background fixture command (a `while [ ! -e release ]` loop) running. Once the test removes the
 * workspace, the loop can never finish. Likewise a daemon the CLI auto-starts under
 * `TERM2_DAEMON_MODE=1` is detached into its own session and never exits on its own; the provider
 * harness runs clients with the repository as cwd, so a cwd rule alone never saw those daemons
 * (83 of them once reached 13 GB and got a run OOM-killed).
 *
 * A process counts as leaked only when it carries this worker's owner marker and the isolated
 * directory it ran against is gone: its working directory is a deleted directory under the temp
 * dir, or its `HOME` (or the `--socket` / `--state-dir` a daemon was started with) was a path
 * under the temp dir that no longer exists. A live workspace, another worker's process, or any
 * term2 process outside the tests is never touched. Linux only: elsewhere there is no /proc and
 * it does nothing.
 */
export function killLeakedWorkspaceProcesses(owner = process.env[TEST_OWNER_ENV]): number {
  if (process.platform !== 'linux' || !owner) return 0;
  const tmp = fs.realpathSync(os.tmpdir()) + path.sep;
  const marker = `${TEST_OWNER_ENV}=${owner}`;
  let killed = 0;
  // A second pass catches a child forked between reading and killing its parent.
  for (let pass = 0; pass < 3; pass += 1) {
    let found = 0;
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      try {
        const environ = fs.readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0');
        if (!environ.includes(marker)) continue;
        if (!outlivedWorkspace(entry, environ, tmp)) continue;
        process.kill(Number(entry), 'SIGKILL');
        found += 1;
      } catch {
        // exited meanwhile, or not ours to inspect
      }
    }
    killed += found;
    if (found === 0) break;
  }
  return killed;
}

function outlivedWorkspace(pid: string, environ: readonly string[], tmp: string): boolean {
  const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
  if (cwd.startsWith(tmp) && cwd.endsWith(' (deleted)')) return true;
  const home = environ.find((pair) => pair.startsWith('HOME='))?.slice('HOME='.length);
  if (home && removedTempPath(home, tmp)) return true;
  const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  for (const flag of ['--socket', '--state-dir']) {
    const value = argv[argv.indexOf(flag) + 1];
    if (argv.includes(flag) && value && removedTempPath(flag === '--socket' ? path.dirname(value) : value, tmp))
      return true;
  }
  return false;
}

/** An absolute path under the temp dir that no longer exists: its test removed it. */
function removedTempPath(candidate: string, tmp: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  let resolved = candidate;
  try {
    // Compare canonical paths: the temp dir itself may be a symlink (macOS-style /tmp).
    resolved = fs.realpathSync(path.dirname(candidate)) + path.sep + path.basename(candidate);
  } catch {
    // The parent is gone too; compare as given.
  }
  return (resolved + path.sep).startsWith(tmp) && resolved + path.sep !== tmp && !fs.existsSync(candidate);
}

/**
 * SIGKILL every process this worker started whose `HOME` is `home`: an isolated root the caller
 * is about to remove. Run it after the root's own children were stopped, so what is left is a
 * detached descendant such as an auto-started daemon, which would otherwise keep writing under
 * the root while it is removed and then idle forever. Linux only, like the sweep above.
 */
export function killProcessesWithHome(home: string, owner = process.env[TEST_OWNER_ENV]): number {
  if (process.platform !== 'linux' || !owner || !path.isAbsolute(home)) return 0;
  const wanted = [`${TEST_OWNER_ENV}=${owner}`, `HOME=${home}`];
  let killed = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    let found = 0;
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      try {
        const environ = fs.readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0');
        if (!wanted.every((pair) => environ.includes(pair))) continue;
        process.kill(Number(entry), 'SIGKILL');
        found += 1;
      } catch {
        // exited meanwhile, or not ours to inspect
      }
    }
    killed += found;
    if (found === 0) break;
  }
  return killed;
}
