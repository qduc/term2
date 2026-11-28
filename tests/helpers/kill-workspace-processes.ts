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
 * A process counts as leaked only when it carries this worker's owner marker and its isolated
 * directory was provably removed: its working directory is a deleted directory under the temp
 * dir, or it is a term2 daemon whose `daemon.lock.sqlite` (held open for the daemon's life, in
 * its state directory) is a deleted file under the temp dir. Absence of a path proves nothing:
 * `describe.concurrent` siblings run CLIs whose HOME is never created, and a first sweep that
 * reaped on a missing HOME killed 17 live ACP children in `acp/v1.integration`. A live
 * workspace, another worker's process, or any term2 process outside the tests is never touched.
 * Linux only: elsewhere there is no /proc and it does nothing.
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
        if (!fs.readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(marker)) continue;
        if (!outlivedWorkspace(entry, tmp)) continue;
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

function outlivedWorkspace(pid: string, tmp: string): boolean {
  const deletedUnderTmp = (target: string) => target.startsWith(tmp) && target.endsWith(' (deleted)');
  if (deletedUnderTmp(fs.readlinkSync(`/proc/${pid}/cwd`))) return true;
  // The CLI auto-starts a daemon as `<node> <cli> daemon --socket ...`, detached into its own
  // session; with the repository as cwd (the provider harness) the cwd rule never sees it.
  const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  if (!argv.includes('daemon')) return false;
  for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
    try {
      const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (deletedUnderTmp(target) && target.includes(`${path.sep}daemon.lock.sqlite`)) return true;
    } catch {
      // closed meanwhile
    }
  }
  return false;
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
