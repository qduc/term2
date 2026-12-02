/**
 * What an external writer run changed in its checkout (design §4.4, §5 residual risk 11): `git status` before and
 * after, ignored paths included, plus stamps for agent customisation files. Git status can collapse an ignored
 * subtree to its top directory; a second, path-scoped Git query finds Claude customisation below it. Outside a git
 * checkout nothing is seen.
 */
import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { ExternalLaunchInput } from '../external/external-launch.js';

const GIT_QUERY_TIMEOUT_MS = 10_000;
/** Directory names agents read customisation (hooks, rules, workflows) from, at any depth. */
const CUSTOMISATION = new Set(['.agents', '.agent', '_agents', '_agent']);
const CLAUDE_CUSTOMISATION = new Set(['.claude', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json']);
const CLAUDE_IGNORED_PATHS = [...CLAUDE_CUSTOMISATION].flatMap((name) => [`:(glob)**/${name}`, `:(glob)**/${name}/**`]);
const LISTED = 20;

export type CheckoutSnapshot = {
  /** path → porcelain status (`!!` for an ignored path; an ignored directory is listed once, with a trailing `/`). */
  readonly status: ReadonlyMap<string, string>;
  /** Discovered customisation files (including ignored Claude paths) → size and mtime. */
  readonly stamps: ReadonlyMap<string, string>;
};

type Executor = NonNullable<ExternalLaunchInput['executor']>;
const isCustomisationPath = (file: string, executor: Executor): boolean =>
  file
    .split('/')
    .some((segment) => CUSTOMISATION.has(segment) || (executor === 'claude' && CLAUDE_CUSTOMISATION.has(segment)));

/** The checkout at `root` now; undefined outside a checkout or when git does not answer in time. */
export async function snapshotCheckout(root: string, executor: Executor): Promise<CheckoutSnapshot | undefined> {
  const status = await gitStatus(root);
  if (!status) return undefined;
  const stamps = new Map<string, string>();
  for (const file of status.keys())
    if (isCustomisationPath(file, executor)) await stamp(root, file.replace(/\/$/, ''), stamps);
  if (executor === 'claude' && [...status].some(([file, code]) => code === '!!' && file.endsWith('/'))) {
    const ignored = await gitPaths(root, [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '-z',
      '--',
      ...CLAUDE_IGNORED_PATHS,
    ]);
    for (const file of ignored ?? []) if (file && !stamps.has(file)) await stamp(root, file, stamps);
  }
  return { status, stamps };
}

/**
 * The changed files (ignored ones left out, as native evidence leaves them out) and the changed customisation files
 * (ignored ones included: an ignored `.agents/` is still read by agents).
 */
export function checkoutChanges(
  before: CheckoutSnapshot | undefined,
  after: CheckoutSnapshot | undefined,
  executor: Executor,
): { readonly filesChanged: string[]; readonly customisation: string[] } {
  if (!before || !after) return { filesChanged: [], customisation: [] };
  const moved = [...after.status].filter(([file, code]) => before.status.get(file) !== code);
  const gone = [...before.status.keys()].filter((file) => !after.status.has(file) && before.status.get(file) !== '!!');
  const filesChanged = moved.filter(([, code]) => code !== '!!').map(([file]) => file);
  const restamped = [...new Set([...before.stamps.keys(), ...after.stamps.keys()])].filter(
    (file) => before.stamps.get(file) !== after.stamps.get(file),
  );
  const customisation = new Set([
    ...[...filesChanged, ...gone].filter((file) => isCustomisationPath(file, executor) && !file.endsWith('/')),
    ...restamped,
  ]);
  return { filesChanged, customisation: [...customisation].sort() };
}

/** The prominent warning a run that changed customisation files carries in its result and report. */
export function customisationWarning(agent: string, files: readonly string[]): string | undefined {
  if (files.length === 0) return undefined;
  const listed = files.slice(0, LISTED).join(', ');
  const more = files.length > LISTED ? ` and ${files.length - LISTED} more` : '';
  return (
    `${agent} wrote agent customisation files (hooks, rules or workflows that change how an agent behaves in that ` +
    `directory): ${listed}${more}. They were left in place; review them before running ${agent} or another agent ` +
    'in those directories.'
  );
}

async function stamp(root: string, file: string, stamps: Map<string, string>): Promise<void> {
  const info = await lstat(path.join(root, file)).catch(() => undefined);
  if (!info) return;
  if (!info.isDirectory()) {
    stamps.set(file, `${info.size}:${info.mtimeMs}`);
    return;
  }
  const entries = await readdir(path.join(root, file)).catch(() => [] as string[]);
  for (const entry of entries) await stamp(root, `${file}/${entry}`, stamps);
}

/** Bounded NUL-delimited Git path query; missing on error or outside a Git checkout. */
function gitPaths(cwd: string, args: readonly string[]): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile('git', [...args], { cwd, timeout: GIT_QUERY_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? undefined : String(stdout).split('\0')),
    );
  });
}

/** `git status` as path → status, ignored paths included. */
async function gitStatus(cwd: string): Promise<Map<string, string> | undefined> {
  const parts = await gitPaths(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
  if (!parts) return undefined;
  const entries = new Map<string, string>();
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]!;
    if (entry.length < 4) continue;
    entries.set(entry.slice(3), entry.slice(0, 2));
    // A rename or copy carries its source path next.
    if (entry[0] === 'R' || entry[0] === 'C') index += 1;
  }
  return entries;
}
