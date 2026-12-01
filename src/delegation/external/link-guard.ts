/**
 * Protected symbolic links (docs/plans/subagents/acp-external-agents.md §4.3, "Protected links").
 *
 * srt protects an existing deny path by binding it read-only onto itself, and pins the directories between it and
 * its writable root the same way, so the kernel refuses to rename or remove any of them (EBUSY). A symbolic link
 * cannot be protected so: srt resolves the deny to the link's target before mounting (bubblewrap mounts on what a
 * link points at, never on the link), so the target is read-only but the link itself is an ordinary entry of a
 * writable directory. A contained run can unlink it and put its own directory in its place (seen with agy's
 * `~/.gemini/antigravity-cli/skills -> ~/.agents/skills`), and a later, uncontained agy loads what it planted.
 *
 * Nothing in the launch stack can make that link unremovable while its directory stays writable, so it is
 * detected and undone instead: every link on the way to a deny path whose directory is writable is recorded before
 * launch (`guardedLinks`), and once the run's process tree is gone each is checked; a replacement is moved to a
 * quarantine directory and the link is put back as it was (`restoreLinks`).
 *
 * srt pins the directories above a deny's mount, but a link's mount is at its target, so a directory between the
 * writable root and the link may be unpinned (a workspace `.claude` whose `commands` and `agents` are both links): the
 * run can rename it away, link and all, and make a new one. Each such directory's identity is recorded too, and a
 * replaced one is reported; the link is put back in whatever directory now holds the name.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, readlinkSync } from 'node:fs';
import { lstat, readlink, rename, symlink } from 'node:fs/promises';
import path from 'node:path';

/** A directory's identity, to tell it from another made at the same path. */
type DirectoryIdentity = { readonly path: string; readonly dev: number; readonly ino: number };

/**
 * A symbolic link a run must leave as it found it: where it is (real parent directory), what it says, and the
 * directories between its writable root and it (the root itself is a mount in the sandbox and cannot be replaced).
 */
export type GuardedLink = {
  readonly path: string;
  readonly target: string;
  readonly directories?: readonly DirectoryIdentity[];
};

/** A guarded link the run replaced, and what Term2 did about it. */
export type RestoredLink = GuardedLink & {
  /** What stood at the link's path after the run: a directory, a file, a link elsewhere, or nothing. */
  readonly found: 'directory' | 'file' | 'symlink' | 'missing';
  /** Where the replacement went; undefined when there was nothing to move. */
  readonly quarantined?: string;
  /** Whether the link is back (or was never touched); otherwise the reason it could not be put back. */
  readonly restored: true | string;
  /** Directories on the way to the link that are no longer the ones recorded: renamed away, replaced or removed. */
  readonly directoriesReplaced?: readonly string[];
};

/** As many links as one deny path is followed through, like the kernel's ELOOP bound. */
const MAX_LINKS = 40;

function isAtOrUnder(target: string, root: string): boolean {
  return target === root || target.startsWith(root === '/' ? '/' : `${root}${path.sep}`);
}

/**
 * The symbolic links met on the way to each of `denies` whose directory is at or under one of `roots` (real paths):
 * the ones a contained run could replace. Each link is followed as the kernel would, so a chain of links is guarded
 * link by link, and a link after a missing name is never reached.
 */
export function guardedLinks(denies: readonly string[], roots: readonly string[]): GuardedLink[] {
  const found = new Map<string, GuardedLink>();
  const walk = (target: string, followed: number): void => {
    const names = path.resolve(target).split(path.sep).filter(Boolean);
    // `directory` is always a real path: each link is replaced by its target before the walk goes on.
    let directory = '/';
    for (const [index, name] of names.entries()) {
      const entry = path.join(directory, name);
      let link: string;
      try {
        if (!lstatSync(entry).isSymbolicLink()) {
          directory = entry;
          continue;
        }
        link = readlinkSync(entry);
      } catch {
        return; // missing or unreadable: nothing further to follow
      }
      const root = roots
        .filter((candidate) => isAtOrUnder(directory, candidate))
        .sort((a, b) => b.length - a.length)[0];
      if (root !== undefined) found.set(entry, { path: entry, target: link, ...between(root, directory) });
      if (followed < MAX_LINKS) walk(path.join(path.resolve(directory, link), ...names.slice(index + 1)), followed + 1);
      return;
    }
  };
  for (const deny of denies) walk(deny, 0);
  return [...found.values()];
}

/** The identities of the directories strictly below `root`, down to and including `directory` (both real). */
function between(root: string, directory: string): { directories?: DirectoryIdentity[] } {
  const directories: DirectoryIdentity[] = [];
  for (let current = directory; current !== root && isAtOrUnder(current, root); current = path.dirname(current)) {
    try {
      const { dev, ino } = lstatSync(current);
      directories.unshift({ path: current, dev, ino });
    } catch {
      return {};
    }
  }
  return directories.length ? { directories } : {};
}

function sameDirectory(recorded: DirectoryIdentity): Promise<boolean> {
  return lstat(recorded.path).then(
    (now) => now.isDirectory() && now.dev === recorded.dev && now.ino === recorded.ino,
    () => false,
  );
}

/**
 * Check each guarded link after the run's processes are gone; put back any the run replaced. Only a link whose
 * directory is under one of `roots` (the run's writable roots, from its own state) is touched, so a state file never
 * names anything else. A replacement is moved, never deleted: into `quarantine` when it can be renamed there (same
 * filesystem), else beside the link as `.<name>.term2-quarantine-<time>`, a name no agent loads.
 */
export async function restoreLinks(
  links: readonly GuardedLink[],
  roots: readonly string[],
  quarantine: () => Promise<string>,
): Promise<RestoredLink[]> {
  const restored: RestoredLink[] = [];
  for (const link of links) {
    if (!roots.some((root) => isAtOrUnder(path.dirname(link.path), root))) continue;
    const replaced: string[] = [];
    for (const directory of link.directories ?? [])
      if (!(await sameDirectory(directory))) replaced.push(directory.path);
    const directoriesReplaced = replaced.length ? { directoriesReplaced: replaced } : {};
    const stat = await lstat(link.path).catch(() => undefined);
    const { directories: _, ...entry } = link;
    if (stat?.isSymbolicLink() && (await readlink(link.path).catch(() => undefined)) === link.target) {
      if (replaced.length) restored.push({ ...entry, found: 'symlink', restored: true, ...directoriesReplaced });
      continue;
    }
    const found = !stat ? 'missing' : stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
    let quarantined: string | undefined;
    try {
      if (stat) quarantined = await moveAside(link.path, quarantine);
      await symlink(link.target, link.path);
      restored.push({
        ...entry,
        found,
        ...(quarantined ? { quarantined } : {}),
        restored: true,
        ...directoriesReplaced,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      restored.push({
        ...entry,
        found,
        ...(quarantined ? { quarantined } : {}),
        restored: reason,
        ...directoriesReplaced,
      });
    }
  }
  return restored;
}

async function moveAside(entry: string, quarantine: () => Promise<string>): Promise<string> {
  const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  try {
    const directory = await quarantine();
    const destination = path.join(directory, `${stamp}-${path.basename(entry)}`);
    await rename(entry, destination);
    return destination;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT') throw error;
  }
  const beside = path.join(path.dirname(entry), `.${path.basename(entry)}.term2-quarantine-${stamp}`);
  await rename(entry, beside);
  return beside;
}

/** One line per restored link, for the run's report and Term2's log. */
export function describeRestoredLink(link: RestoredLink): string {
  const what = `protected path ${link.path} (a symbolic link to ${link.target})`;
  const moved = link.directoriesReplaced?.length
    ? ` The directory holding it, ${link.directoriesReplaced.join(', ')}, is not the one that was there before the ` +
      'run (renamed away or replaced): check what it holds now, and look for the original beside it.'
    : '';
  const done =
    link.found === 'symlink' && link.restored === true && !link.quarantined
      ? `The contained run left ${what} in place, but moved the directories around it`
      : link.found === 'missing'
      ? `The contained run removed ${what}`
      : `The contained run replaced ${what} with ${link.found === 'symlink' ? 'a link elsewhere' : `a ${link.found}`}`;
  const outcome =
    link.restored === true
      ? `Term2 restored the link${link.quarantined ? ` and moved the replacement to ${link.quarantined}` : ''}`
      : `Term2 could not restore the link (${link.restored})${
          link.quarantined ? `; the replacement is at ${link.quarantined}` : ''
        }; restore it by hand: ln -s '${link.target}' '${link.path}'`;
  return link.found === 'symlink' && link.restored === true && !link.quarantined
    ? `${done}.${moved}`
    : `${done}; ${outcome}.${moved}`;
}
