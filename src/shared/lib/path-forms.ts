/**
 * The names a path goes by on the way to its file, for checks that must match every spelling of a protected path,
 * not only the final one: the path as written (normalised), each rewrite after following one symbolic link, and the
 * fully resolved path. A link that cannot be followed from this process (a `/proc/<pid>/root` of another namespace,
 * a missing target) still contributes its rewritten form, so a check sees where it points.
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

const MAX_LINKS = 40;

/**
 * `target` as written (relative ones against `cwd`, not yet normalised: `link/..` must climb from the link's target,
 * as the kernel does). Every returned form is absolute and normalised (`..`, `.` and repeated `/` removed).
 */
export function pathForms(target: string, cwd = process.cwd()): string[] {
  let current = path.isAbsolute(target) ? target : `${cwd}/${target}`;
  const forms = new Set([path.resolve(current)]);
  for (let links = 0; links < MAX_LINKS; links++) {
    const next = followFirstLink(current);
    if (next === undefined) break;
    forms.add(path.resolve(next));
    current = next;
  }
  const real = resolvedExistingPart(path.resolve(current));
  if (real) forms.add(real);
  return [...forms];
}

/**
 * Walks `target` from the root as the kernel does (`..` climbs the real directory reached so far) and returns it with
 * the first symbolic link met replaced by the link's text; undefined when no link is met or the walk cannot go on.
 */
function followFirstLink(target: string): string | undefined {
  const parts = target.split('/');
  let parent: string = path.sep;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      parent = path.dirname(parent);
      continue;
    }
    const here = path.join(parent, part);
    let link: string;
    try {
      if (!lstatSync(here).isSymbolicLink()) {
        parent = here;
        continue;
      }
      link = readlinkSync(here);
    } catch {
      return undefined;
    }
    return [path.isAbsolute(link) ? link : `${parent}/${link}`, ...parts.slice(index + 1)].join('/');
  }
  return undefined;
}

/** The deepest existing ancestor resolved by the system, with the rest appended; undefined when nothing changes. */
function resolvedExistingPart(target: string): string | undefined {
  const tail: string[] = [];
  for (let existing = target; ; ) {
    try {
      const real = path.join(realpathSync(existing), ...tail);
      return real === target ? undefined : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return undefined;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * Shell-style brace expansion of a glob (`{a,b}/x` → `a/x`, `b/x`; nested groups too). Over `limit` results, or with an
 * unbalanced group, returns undefined so a caller can refuse rather than check a partial list.
 */
export function expandBraces(pattern: string, limit = 64): string[] | undefined {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  let depth = 0;
  const commas: number[] = [];
  let close = -1;
  for (let index = open; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '\\') index++;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      close = index;
      break;
    } else if (char === ',' && depth === 1) commas.push(index);
  }
  if (close === -1) return undefined;
  const bounds = [open, ...commas, close];
  const results: string[] = [];
  for (let index = 0; index < bounds.length - 1; index++) {
    const alternative =
      pattern.slice(0, open) + pattern.slice(bounds[index]! + 1, bounds[index + 1]) + pattern.slice(close + 1);
    const expanded = expandBraces(alternative, limit);
    if (expanded === undefined) return undefined;
    results.push(...expanded);
    if (results.length > limit) return undefined;
  }
  return results;
}
