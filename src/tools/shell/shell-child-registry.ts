import { execFileSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { terminateWindowsShellJob } from './windows-shell-job.js';

const processChildren = new Set<ChildProcess>();

/** Win32 has no group signal. Return false if only the root could be targeted. */
export function stopWindowsShellTree(child: ChildProcess): boolean {
  const managedResult = terminateWindowsShellJob(child);
  if (managedResult === true) return true;
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
  if (managedResult === false) {
    // The bootstrap exit will close the job, but killing the bootstrap alone
    // does not confirm that Windows already stopped its descendants.
    child.kill('SIGKILL');
    return false;
  }
  const systemRoot = process.env.SystemRoot;
  if (systemRoot && path.isAbsolute(systemRoot)) {
    try {
      // Use the system executable, never one found in the command's cwd/PATH.
      execFileSync(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 1_000,
      });
      return true;
    } catch {
      // The child may have just exited, or tree termination may be unavailable.
    }
  }
  child.kill('SIGKILL');
  return false;
}

const signalChild = (child: ChildProcess): void => {
  try {
    if (process.platform === 'win32') {
      stopWindowsShellTree(child);
    } else if (child.pid) {
      process.kill(-child.pid, 'SIGKILL');
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    /* already gone */
  }
};

/** Per-session children with a process-wide union for final process teardown. */
export class ShellChildRegistry {
  readonly #children = new Set<ChildProcess>();

  assertAvailable(): void {}

  add(child: ChildProcess): void {
    this.#children.add(child);
    processChildren.add(child);
  }

  delete(child: ChildProcess): void {
    this.#children.delete(child);
    processChildren.delete(child);
  }

  killAll(): void {
    for (const child of this.#children) signalChild(child);
    for (const child of this.#children) processChildren.delete(child);
    this.#children.clear();
  }
}

/** A failed graph capability rejects children registered after invalidation. */
export class InvalidatableShellChildRegistry extends ShellChildRegistry {
  #invalid = false;

  override assertAvailable(): void {
    if (this.#invalid) throw new Error('Sandbox execution capability is no longer available');
  }

  override add(child: ChildProcess): void {
    super.add(child);
    if (this.#invalid) super.killAll();
  }

  invalidate(): void {
    this.#invalid = true;
    super.killAll();
  }
}

/** Process-exit cleanup retains the union of every session registry. */
export function killAllShellChildrenAtProcessExit(): void {
  for (const child of processChildren) signalChild(child);
  processChildren.clear();
}
