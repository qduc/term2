/**
 * Placeholder bookkeeping for contained runs (docs/plans/subagents/acp-external-agents.md §4.3, "Placeholders").
 *
 * For a deny path that does not exist under a writable root, `srt` mounts a 0-byte read-only placeholder on its
 * first missing component, which the user sees in the real workspace while the run lasts. `srt` removes them on a
 * clean exit; a SIGKILL of the launcher leaves them behind. Each run therefore records, before launch, every path
 * that was missing and could receive one, and the paths are swept after the launcher exits (or, after a crash, on
 * the next start), only while no other live contained run shares the writable root: removing a placeholder that
 * another live `bwrap` mounted silently disables that run's deny.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';

/** `file`: a leaf deny (srt binds /dev/null on a 0-byte file). `directory`: an ancestor of another deny. */
export type PlaceholderCandidate = { readonly path: string; readonly kind: 'file' | 'directory' };

/**
 * srt 0.0.83's mandatory denies, resolved against the sandboxed command's cwd (`sandbox-utils.js`
 * DANGEROUS_FILES and getDangerousDirectories). Not exported by the package; re-check on an srt upgrade.
 */
const SRT_CWD_DENIES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
  '.vscode',
  '.idea',
  '.claude/commands',
  '.claude/agents',
];

function real(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    const parent = path.dirname(filePath);
    return parent === filePath ? filePath : path.join(real(parent), path.basename(filePath));
  }
}

function isAtOrUnder(target: string, root: string): boolean {
  return target === root || target.startsWith(root === '/' ? '/' : `${root}${path.sep}`);
}

function firstMissing(target: string): string | undefined {
  if (existsSync(target)) return undefined;
  let missing = target;
  for (let parent = path.dirname(missing); parent !== missing && !existsSync(parent); parent = path.dirname(parent))
    missing = parent;
  return missing;
}

/** The writable roots of a policy, by real path. */
export function writableRoots(policy: SandboxRuntimeConfig): string[] {
  return [
    ...new Set(policy.filesystem.allowWrite.map((entry) => real(typeof entry === 'string' ? entry : entry.path))),
  ];
}

/** Every path that is missing now and on which srt could mount a placeholder for this policy and cwd. */
export function placeholderCandidates(policy: SandboxRuntimeConfig, cwd: string): PlaceholderCandidate[] {
  const roots = writableRoots(policy);
  const entry = (value: string | { readonly path: string }) => real(typeof value === 'string' ? value : value.path);
  const denies = [
    ...policy.filesystem.denyWrite.map(entry),
    ...policy.filesystem.denyRead.map(entry),
    ...SRT_CWD_DENIES.map((name) => real(path.resolve(cwd, name))),
  ];
  const ancestors = new Set(denies.flatMap((deny) => properAncestors(deny)));
  const found = new Map<string, PlaceholderCandidate>();
  for (const deny of denies) {
    if (!roots.some((root) => isAtOrUnder(deny, root))) continue;
    const missing = firstMissing(deny);
    if (missing === undefined || found.has(missing)) continue;
    found.set(missing, { path: missing, kind: ancestors.has(missing) ? 'directory' : 'file' });
  }
  return [...found.values()];
}

function properAncestors(target: string): string[] {
  const out: string[] = [];
  for (let parent = path.dirname(target); parent !== target; target = parent, parent = path.dirname(parent))
    out.push(parent);
  return out;
}

/** What a run leaves in its state file while it may hold placeholders. */
export type ContainedRunState = {
  readonly ownerPid: number;
  readonly launcherPid?: number;
  readonly roots: readonly string[];
  readonly candidates: readonly PlaceholderCandidate[];
  /** The run's own TMPDIR (`external-<id>`), removed with the state; a killed run leaves it behind. */
  readonly scratch?: string;
};

/** Whether a process is running; a zombie has exited. */
function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    if (existsSync('/proc/self/stat')) return !/^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A run's state is live while its launcher (or, before the launcher started, its owner) runs. */
function live(state: ContainedRunState): boolean {
  return state.launcherPid !== undefined ? alive(state.launcherPid) : alive(state.ownerPid);
}

export class ContainedRunStates {
  constructor(readonly directory: string) {}

  async record(id: string, state: ContainedRunState): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    // Written aside and renamed, so a reader (or a crash) never sees a torn file, which would be skipped unswept.
    const file = this.#file(id);
    await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  /** Remove this run's state, then sweep its placeholders unless another live run shares a root. */
  async finish(id: string, state: ContainedRunState): Promise<string[]> {
    await rm(this.#file(id), { force: true });
    await removeScratch(state);
    return this.#sweep(state, await this.#others());
  }

  /** Sweep runs whose launcher is gone (a killed Term2), then forget them. */
  async sweepStale(): Promise<string[]> {
    const states = await this.#others();
    const swept: string[] = [];
    for (const [id, state] of states) {
      if (live(state)) continue;
      states.delete(id);
      swept.push(...(await this.#sweep(state, states)));
      await removeScratch(state);
      await rm(this.#file(id), { force: true });
    }
    return swept;
  }

  async #others(): Promise<Map<string, ContainedRunState>> {
    const states = new Map<string, ContainedRunState>();
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch {
      return states;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        states.set(name.slice(0, -5), JSON.parse(await readFile(path.join(this.directory, name), 'utf8')));
      } catch {
        // A state file torn by a crash names nothing it can be trusted for.
      }
    }
    return states;
  }

  async #sweep(state: ContainedRunState, others: ReadonlyMap<string, ContainedRunState>): Promise<string[]> {
    const shared = [...others.values()].filter(live).flatMap((other) => other.roots);
    const removed: string[] = [];
    // Deepest first, so a directory placeholder holding another is emptied before it is checked.
    for (const candidate of [...state.candidates].sort((a, b) => b.path.length - a.path.length)) {
      if (shared.some((root) => isAtOrUnder(candidate.path, root))) continue;
      if (await removePlaceholder(candidate)) removed.push(candidate.path);
    }
    return removed;
  }

  #file(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }
}

/** Only a directory this module's runner named; a state file is never trusted to name anything else. */
async function removeScratch(state: ContainedRunState): Promise<void> {
  if (state.scratch && path.basename(state.scratch).startsWith('external-'))
    await rm(state.scratch, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Remove a recorded path only while it still looks like srt's placeholder: a read-only 0-byte regular file for a
 * leaf, an empty directory for an ancestor. Anything else (a real `.agents` directory the user made, a file with
 * content) is the user's and stays.
 */
async function removePlaceholder(candidate: PlaceholderCandidate): Promise<boolean> {
  try {
    const stat = lstatSync(candidate.path);
    if (candidate.kind === 'file') {
      if (!stat.isFile() || stat.size !== 0 || (stat.mode & 0o222) !== 0) return false;
      await unlink(candidate.path);
      return true;
    }
    if (!stat.isDirectory() || readdirSync(candidate.path).length !== 0) return false;
    await rmdir(candidate.path);
    return true;
  } catch {
    return false;
  }
}
