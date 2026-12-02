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
 * Term2 restores uncontained, so it must never act through a path the run could have redirected. A link's record
 * holds the identity (device, inode) of its writable root and of every directory between the root and the link: a
 * link's mount is at its target, so srt pins none of them, and a run can rename one away and put a directory or a
 * link to anywhere in its place. The restore walks from the root one directory at a time with O_NOFOLLOW, checks
 * each identity, and acts only through the descriptor of the verified parent (`/proc/self/fd/<n>/<name>`, which the
 * kernel resolves to that open directory, not by path again). If anything on the way is not as recorded, it changes
 * nothing there and reports which directory changed; the tampered state is left for a person (`refused`).
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  type Stats,
} from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** A directory's identity, to tell it from another made at the same path. */
export type DirectoryIdentity = { readonly path: string; readonly dev: number; readonly ino: number };

/**
 * A symbolic link a run must leave as it found it: where it is, what it says, its writable root, and the
 * directories from below the root down to the link's parent (all real paths, as recorded before the run).
 */
export type GuardedLink = {
  readonly path: string;
  readonly target: string;
  readonly root: DirectoryIdentity;
  readonly directories: readonly DirectoryIdentity[];
};

type Found = 'directory' | 'file' | 'symlink' | 'missing';

/** A guarded link that was not as recorded after the run, and what Term2 did about it. */
export type RestoredLink = { readonly path: string; readonly target: string } & (
  | { readonly outcome: 'restored'; readonly found: Found; readonly quarantined?: string }
  /** The link's directory was verified, but moving the replacement or re-creating the link failed. */
  | { readonly outcome: 'failed'; readonly found: Found; readonly quarantined?: string; readonly reason: string }
  /** The root or a directory on the way is not the recorded one: nothing was done. */
  | { readonly outcome: 'refused'; readonly changed: string }
);

/** As many links as one deny path is followed through, like the kernel's ELOOP bound. */
const MAX_LINKS = 40;
/** Opens a directory without following a link in its last component (a link fails with ENOTDIR or ELOOP). */
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function isAtOrUnder(target: string, root: string): boolean {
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
      const chain = root === undefined ? undefined : identities(root, directory);
      if (chain) found.set(entry, { path: entry, target: link, ...chain });
      if (followed < MAX_LINKS) walk(path.join(path.resolve(directory, link), ...names.slice(index + 1)), followed + 1);
      return;
    }
  };
  for (const deny of denies) walk(deny, 0);
  return [...found.values()];
}

/** The identities of `root` and of each directory strictly below it down to `directory` (both real paths). */
function identities(
  root: string,
  directory: string,
): { root: DirectoryIdentity; directories: DirectoryIdentity[] } | undefined {
  const identity = (at: string): DirectoryIdentity => {
    const { dev, ino } = lstatSync(at);
    return { path: at, dev, ino };
  };
  try {
    const directories: DirectoryIdentity[] = [];
    for (let current = directory; current !== root; current = path.dirname(current))
      directories.unshift(identity(current));
    return { root: identity(root), directories };
  } catch {
    return undefined;
  }
}

const kindOf = (stat: Stats | undefined): Found =>
  !stat ? 'missing' : stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';

/**
 * Open the link's parent directory by walking from its root with O_NOFOLLOW, checking each directory's identity
 * (`verify`), or only that each is a real directory (no `verify`). Returns its descriptor, or the first path that is
 * not as recorded. The caller closes the descriptor.
 */
function openParent(link: GuardedLink, verify: boolean): { fd: number } | { changed: string; missing?: true } {
  let fd: number | undefined;
  const chain = [link.root, ...link.directories];
  try {
    for (const [index, directory] of chain.entries()) {
      // Each directory is the recorded child of the one before it, which is the only one ever opened by path.
      if (index > 0 && path.dirname(directory.path) !== chain[index - 1]!.path) return { changed: directory.path };
      let next: number;
      try {
        next = openSync(
          index === 0 ? directory.path : `/proc/self/fd/${fd}/${path.basename(directory.path)}`,
          DIRECTORY_FLAGS,
        );
      } catch (error) {
        return {
          changed: directory.path,
          ...((error as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : {}),
        };
      }
      if (fd !== undefined) closeSync(fd);
      fd = next;
      const stat = fstatSync(fd);
      if (verify && (stat.dev !== directory.dev || stat.ino !== directory.ino)) return { changed: directory.path };
    }
    if (path.dirname(link.path) !== chain.at(-1)!.path) return { changed: path.dirname(link.path) };
    const opened = fd!;
    fd = undefined;
    return { fd: opened };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Whether a link that could not be restored needs watching no longer: walked from its root through real directories
 * only, it reads its recorded target again, or its name (or a directory on the way) is simply gone, which leaves
 * nothing a later run could take for the original. A link or a non-directory on the way, or a different link at the
 * name, is still tampered.
 */
function linkSettled(link: GuardedLink): boolean {
  const parent = openParent(link, false);
  if (!('fd' in parent)) return parent.missing === true;
  try {
    return readlinkSync(`/proc/self/fd/${parent.fd}/${path.basename(link.path)}`) === link.target;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  } finally {
    closeSync(parent.fd);
  }
}

/**
 * Check each guarded link after the run's processes are gone; put back any the run replaced. Only a link whose root
 * is one of `roots` (the run's writable roots, from its own state) is touched. A replacement is moved, never deleted:
 * into `quarantine` when it can be renamed there (same filesystem), else beside the link as
 * `.<name>.term2-quarantine-<time>`, a name no agent loads. Nothing is written anywhere but the verified directory
 * and the quarantine.
 */
async function restoreLinks(
  links: readonly GuardedLink[],
  roots: readonly string[],
  quarantine: () => Promise<string>,
): Promise<RestoredLink[]> {
  const restored: RestoredLink[] = [];
  for (const link of links) {
    if (!roots.includes(link.root.path) || !isAtOrUnder(link.path, link.root.path)) continue;
    const { path: linkPath, target } = link;
    const parent = openParent(link, true);
    if (!('fd' in parent)) {
      restored.push({ path: linkPath, target, outcome: 'refused', changed: parent.changed });
      continue;
    }
    const name = path.basename(linkPath);
    const entry = `/proc/self/fd/${parent.fd}/${name}`;
    let stat: Stats | undefined;
    let quarantined: string | undefined;
    try {
      stat = lstatSync(entry, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink() && readlinkSync(entry) === target) continue;
      if (stat) quarantined = await moveAside(entry, parent.fd, name, quarantine);
      symlinkSync(target, entry);
      restored.push({
        path: linkPath,
        target,
        outcome: 'restored',
        found: kindOf(stat),
        ...(quarantined ? { quarantined } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      restored.push({
        path: linkPath,
        target,
        outcome: 'failed',
        found: kindOf(stat),
        reason,
        ...(quarantined ? { quarantined } : {}),
      });
    } finally {
      closeSync(parent.fd);
    }
  }
  return restored;
}

async function moveAside(
  entry: string,
  parent: number,
  name: string,
  quarantine: () => Promise<string>,
): Promise<string> {
  const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  try {
    const destination = path.join(await quarantine(), `${stamp}-${name}`);
    renameSync(entry, destination);
    return destination;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EACCES' && code !== 'EPERM') throw error;
  }
  const beside = `.${name}.term2-quarantine-${stamp}`;
  renameSync(entry, `/proc/self/fd/${parent}/${beside}`);
  return path.join(fdPath(parent), beside);
}

/** Where an open directory is now, for the report (the descriptor's own target). */
function fdPath(fd: number): string {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return `/proc/self/fd/${fd}`;
  }
}

/**
 * Drop from `own` every link at, under or above a path that one of `truth` names (its link or a directory on its
 * way): `truth` is the older record there, and this run's own look could be the tampered state.
 */
export function withoutCovered(own: readonly GuardedLink[], truth: readonly GuardedLink[]): GuardedLink[] {
  const named = truth.flatMap((link) => [link.path, ...link.directories.map((directory) => directory.path)]);
  return own.filter((link) => !named.some((at) => isAtOrUnder(link.path, at) || isAtOrUnder(at, link.path)));
}

/** One line per link that was not as recorded, for the run's report and Term2's log. */
export function describeRestoredLink(link: RestoredLink): string {
  const what = `protected path ${link.path} (a symbolic link to ${link.target})`;
  if (link.outcome === 'refused')
    return (
      `Protected ${link.path} (a symbolic link to ${link.target}) was not checked or restored: ${link.changed} is not ` +
      'the directory recorded before the contained run (it was renamed away, replaced or made a link), so Term2 ' +
      `changed nothing there. Inspect ${link.changed} and the link by hand before running the agent outside Term2.`
    );
  const done =
    link.found === 'missing'
      ? `The contained run removed ${what}`
      : `The contained run replaced ${what} with ${link.found === 'symlink' ? 'a link elsewhere' : `a ${link.found}`}`;
  const moved = link.quarantined ? ` and moved the replacement to ${link.quarantined}` : '';
  return link.outcome === 'restored'
    ? `${done}; Term2 restored the link${moved}.`
    : `${done}; Term2 could not restore the link (${link.reason})${
        link.quarantined ? `; the replacement is at ${link.quarantined}` : ''
      }; restore it by hand: ln -s '${link.target}' '${link.path}'.`;
}

/**
 * The links a restore could not put back (refused or failed), kept in the state directory until each is settled
 * (`linkSettled`: back at its path, reading its target, through real directories under its root). While one is
 * kept it is the truth for every run that starts under its root, so a tampered state never becomes a run's original;
 * each such run checks it again when it ends and warns again. Every method runs under the caller's admission lock.
 * The file has no `.json` suffix: those are run states.
 */
export class LinkLedger {
  readonly #file: string;

  constructor(readonly directory: string, readonly makeDirectory: (directory: string) => Promise<void>) {
    this.#file = path.join(directory, 'unrestored-links.list');
  }

  /** The kept links that are still not settled; settled ones are forgotten. */
  async unsettled(): Promise<GuardedLink[]> {
    const kept = await this.#read();
    const open = kept.filter((link) => !linkSettled(link));
    if (open.length !== kept.length) await this.#write(open);
    return open;
  }

  /**
   * Check and restore a finished run's links. A kept link that has since settled is forgotten, not restored; a link
   * that was not put back is kept.
   */
  async restore(links: readonly GuardedLink[], roots: readonly string[]): Promise<RestoredLink[]> {
    if (!links.length) return [];
    const kept = new Map((await this.#read()).map((link) => [link.path, link]));
    const settled = links.filter((link) => kept.has(link.path) && linkSettled(link));
    for (const link of settled) kept.delete(link.path);
    const quarantine = path.join(this.directory, 'quarantine');
    const results = await restoreLinks(
      links.filter((link) => !settled.includes(link)),
      roots,
      async () => {
        await this.makeDirectory(quarantine);
        return quarantine;
      },
    );
    const byPath = new Map(links.map((link) => [link.path, link]));
    for (const result of results)
      if (result.outcome === 'restored') kept.delete(result.path);
      else kept.set(result.path, kept.get(result.path) ?? byPath.get(result.path)!);
    await this.#write([...kept.values()]);
    return results;
  }

  async #read(): Promise<GuardedLink[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#file, 'utf8'));
      return Array.isArray(parsed) ? (parsed as GuardedLink[]) : [];
    } catch {
      return [];
    }
  }

  async #write(links: readonly GuardedLink[]): Promise<void> {
    if (!links.length) return rm(this.#file, { force: true });
    await this.makeDirectory(this.directory);
    await writeFile(`${this.#file}.tmp`, JSON.stringify(links), { mode: 0o600 });
    await rename(`${this.#file}.tmp`, this.#file);
  }
}
