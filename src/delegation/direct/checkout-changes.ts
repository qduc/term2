/**
 * What an external writer run changed in its checkout (design §4.4, §5 residual risk 11): `git status` before and
 * after, ignored paths included, plus a stamp of every file under an agent customisation directory, so a hook or rule
 * file the agent wrote anywhere in the tree (through a command the floor does not parse) is reported to the parent.
 * Outside a git checkout nothing is seen.
 */
import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

const GIT_STATUS_TIMEOUT_MS = 10_000;
/** Directory names agents read customisation (hooks, rules, workflows) from, at any depth. */
const CUSTOMISATION = new Set(['.agents', '.agent', '_agents', '_agent']);
const LISTED = 20;

export type CheckoutSnapshot = {
  /** path → porcelain status (`!!` for an ignored path; an ignored directory is listed once, with a trailing `/`). */
  readonly status: ReadonlyMap<string, string>;
  /** Every file under a customisation path the status names → size and mtime. */
  readonly stamps: ReadonlyMap<string, string>;
};

export const isCustomisationPath = (file: string): boolean =>
  file.split('/').some((segment) => CUSTOMISATION.has(segment));

/** The checkout at `root` now; undefined outside a checkout or when git does not answer in time. */
export async function snapshotCheckout(root: string): Promise<CheckoutSnapshot | undefined> {
  const status = await gitStatus(root);
  if (!status) return undefined;
  const stamps = new Map<string, string>();
  for (const file of status.keys()) if (isCustomisationPath(file)) await stamp(root, file.replace(/\/$/, ''), stamps);
  return { status, stamps };
}

/**
 * The changed files (ignored ones left out, as native evidence leaves them out) and the changed customisation files
 * (ignored ones included: an ignored `.agents/` is still read by agents).
 */
export function checkoutChanges(
  before: CheckoutSnapshot | undefined,
  after: CheckoutSnapshot | undefined,
): { readonly filesChanged: string[]; readonly customisation: string[] } {
  if (!before || !after) return { filesChanged: [], customisation: [] };
  const moved = [...after.status].filter(([file, code]) => before.status.get(file) !== code);
  const gone = [...before.status.keys()].filter((file) => !after.status.has(file) && before.status.get(file) !== '!!');
  const filesChanged = moved.filter(([, code]) => code !== '!!').map(([file]) => file);
  const restamped = [...new Set([...before.stamps.keys(), ...after.stamps.keys()])].filter(
    (file) => before.stamps.get(file) !== after.stamps.get(file),
  );
  const customisation = new Set([
    ...[...filesChanged, ...gone].filter((file) => isCustomisationPath(file) && !file.endsWith('/')),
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

/** `git status` as path → status, ignored paths included; undefined outside a checkout. */
function gitStatus(cwd: string): Promise<Map<string, string> | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'],
      { cwd, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        const entries = new Map<string, string>();
        const parts = String(stdout).split('\0');
        for (let index = 0; index < parts.length; index += 1) {
          const entry = parts[index]!;
          if (entry.length < 4) continue;
          entries.set(entry.slice(3), entry.slice(0, 2));
          // A rename or copy carries its source path next.
          if (entry[0] === 'R' || entry[0] === 'C') index += 1;
        }
        resolve(entries);
      },
    );
  });
}
