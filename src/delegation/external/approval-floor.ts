/**
 * The approval bridge's floor (approval-bridge.ts step 1, docs/plans/subagents/acp-external-agents.md §4.4): a request
 * whose paths (the agent's reported locations, every path-like key of its input, and for a command the `rm`/`mv`
 * targets and write redirects Term2's shell parser finds), each in every form it takes on the way to the file, touch a
 * credential path (Term2's credential floor or the agent's own login files), or whose command names those login files
 * (or could expand to them), is refused; so is a search rooted at or above one, any path through another process's
 * `/proc` view, and, for anything but a read, a path on Term2's approval floor, the agent's own configuration, or under
 * one of its customisation roots at any depth. Nothing here asks: a floor violation is a policy refusal.
 */
import path from 'node:path';
import { parse } from 'unbash';
import type { ExternalApproval } from '../../session/external/external-agent-port.js';
import { expandBraces, pathForms } from '../../shared/lib/path-forms.js';
import { extractWordText } from '../../tools/shell/command-safety/utils.js';
import { agentCredentialPaths } from '../../tools/shell/sandbox/agent-credential-paths.js';
import { protectedWriteForFileTool } from '../../tools/workspace/protected-write-paths.js';
import type { Projection } from './approval-bridge.js';
import type { ContainmentProfile } from './containment/containment.js';

/** What the floor needs of the bridge's options. */
export type FloorOptions = {
  readonly agentName: string;
  readonly profile: ContainmentProfile;
  readonly cwd: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
};

/** A process's root, cwd, open files or mapped files as /proc shows them (any pid, `self`, `thread-self`, a task). */
const PROC_VIEW = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:root|cwd|fd|map_files)(?:\/|$)|^\/dev\/fd(?:\/|$)/;

export function floorViolation(
  approval: ExternalApproval,
  projection: Projection | undefined,
  options: FloorOptions,
): string | undefined {
  const cwd = approval.cwd || options.cwd;
  const commands = [
    ...new Set(
      [approval.command, ...rawStrings(approval.rawInput, COMMAND_KEYS), projectedCommand(projection)].filter(
        (command): command is string => typeof command === 'string' && command.length > 0,
      ),
    ),
  ];
  const credentialText = commands.find((command) => namesAgentCredential(command, options.profile));
  if (credentialText !== undefined)
    return `the command names or could expand to ${options.agentName}'s login files (Term2's credential floor, which no external agent may touch): ${credentialText}`;
  const named = [
    ...approval.paths,
    ...rawStrings(approval.rawInput, PATH_KEYS),
    ...(typeof projection?.input.path === 'string' ? [projection.input.path] : []),
    ...commands.flatMap(commandWriteTargets),
  ];
  // Each target as written and with symlinks in its existing part resolved: a workspace link to a floor is the floor.
  const targets = [
    ...new Set(named.filter(Boolean).flatMap((target) => pathForms(expandUserPath(target, options.home), cwd))),
  ];
  const credentials = [
    ...agentCredentialPaths(options.home, options.env),
    ...(options.profile.ownCredentials ?? []).map((entry) => path.resolve(expandUserPath(entry, options.home))),
  ].flatMap((entry) => pathForms(entry));
  // A search rooted at or above a credential path walks into it (`Grep ~`, `Glob ~/.claude/**`): resolved, not by text.
  const searchRoots =
    approval.kind === 'search'
      ? [...targets, ...globRoot(projection, options.home).flatMap((root) => pathForms(root, cwd))]
      : [];
  // Another process's view of the filesystem cannot be resolved from Term2's process, so no floor can be checked there.
  const viaProc = [...targets, ...searchRoots].find((target) => PROC_VIEW.test(target));
  if (viaProc !== undefined)
    return `${viaProc} reaches files through another process's view (/proc), which Term2's floor cannot check`;
  for (const target of targets) {
    if (credentials.some((entry) => within(target, entry)))
      return `${target} is on Term2's credential floor, which no external agent may touch`;
  }
  for (const root of searchRoots) {
    if (credentials.some((entry) => within(entry, root)))
      return `a search of ${root} reaches Term2's credential floor, which no external agent may touch`;
  }
  if (approval.kind === 'read' || approval.kind === 'search') return undefined;
  const agentFloor = options.profile.protectedWrites
    .map((entry) => path.resolve(expandUserPath(entry, options.home)))
    .flatMap((entry) => pathForms(entry));
  const roots = new Set(options.profile.workspaceRoots);
  for (const target of targets) {
    if (protectedWriteForFileTool('create_file', { path: target }, cwd))
      return `${target} is on Term2's approval floor (hooks, settings, git hooks or config), which only a person may change`;
    // Customisation roots at any depth (a nested package's `.agents/` too), not only the workspace's own.
    if (agentFloor.some((entry) => within(target, entry)) || target.split(path.sep).some((part) => roots.has(part)))
      return `${target} is ${options.agentName}'s own configuration or customisation, which a Term2 run may not change`;
  }
  return undefined;
}

/**
 * Whether a command reaches the agent's login files by text: it names a token file, or names the agent's directory
 * with a glob, an expansion or a recursive or archiving reader. Best-effort, since shell text is not resolvable here;
 * the redaction of token shapes in everything the agent reports is the second line (secret-redaction.ts).
 */
function namesAgentCredential(command: string, profile: ContainmentProfile): boolean {
  const text = profile.ownCredentialText;
  if (!text) return false;
  const lower = command.toLowerCase();
  if (text.names.some((name) => lower.includes(name.toLowerCase()))) return true;
  return (
    text.roots.some((root) => lower.includes(root.toLowerCase())) &&
    (/[*?[{$`]/.test(command) ||
      /(^|[\s;&|(])(find|grep|egrep|rg|ag|tar|zip|rsync|cp|scp|base64|xxd|od|strings)\b/.test(command) ||
      /\s(-[A-Za-z]*[rR][A-Za-z]*|--recursive)\b/.test(command))
  );
}

/**
 * A projected glob's fixed leading directories (`~/.claude/**` searches `~/.claude`), resolved against its path, one
 * per brace alternative (`{/a/*,b}` searches `/a` and `.`). Too many alternatives or traversal beyond a wildcard
 * can't be bounded by a literal prefix; treat them as a search of `/`, which the floor refuses.
 */
function globRoot(projection: Projection | undefined, home: string): string[] {
  const pattern = projection?.toolName === 'glob' ? projection.input.pattern : undefined;
  if (typeof pattern !== 'string') return [];
  const base = typeof projection?.input.path === 'string' ? expandUserPath(projection.input.path, home) : '.';
  return (expandBraces(pattern) ?? ['/']).map((alternative) => {
    const expanded = expandUserPath(alternative, home);
    const parts = expanded.split('/');
    const firstGlob = parts.findIndex((part) => /[*?[{]/.test(part));
    // Don't depend on the agent's glob engine's escape rules: a '..' suffix with either dot escaped
    // may be traversal, even in the wildcard segment itself (e.g. `*\..`).
    if (
      firstGlob !== -1 &&
      parts.slice(firstGlob).some((part) => part === '..' || /(?:\\+\.(?:\\+)?\.|\.\\+\.)$/.test(part))
    )
      return '/';
    const literal = parts.slice(0, firstGlob === -1 ? parts.length - 1 : firstGlob).join('/');
    // Unnormalised, so the floor walks `link/..` as the kernel does.
    return path.isAbsolute(expanded) ? literal || '/' : `${base}/${literal || '.'}`;
  });
}

/**
 * Every directory a projected search may walk, in every form on the way to it (approval-bridge.ts step 4): its path,
 * and a glob's fixed leading directories per brace alternative (an absolute pattern's own root too, whichever of the
 * two the agent searches). A search the session has no native tool for gets the native read decision for each.
 */
export function searchedRoots(projection: Projection, home: string, cwd: string): string[] {
  const roots = [
    ...(typeof projection.input.path === 'string' ? [expandUserPath(projection.input.path, home)] : []),
    ...globRoot(projection, home),
  ];
  return [...new Set(roots.flatMap((root) => pathForms(root, cwd)))];
}

function within(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function expandUserPath(target: string, home: string): string {
  if (target === '~' || target === '$HOME' || target === '${HOME}') return home;
  for (const prefix of ['~/', '$HOME/', '${HOME}/'])
    if (target.startsWith(prefix)) return `${home}/${target.slice(prefix.length)}`;
  return target;
}

function projectedCommand(projection: Projection | undefined): string | undefined {
  return projection?.toolName === 'shell' && typeof projection.input.command === 'string'
    ? projection.input.command
    : undefined;
}

/** Every string under one of `keys` (matched without case or `_`/`-`) at the top of the agent's input. */
function rawStrings(raw: unknown, keys: readonly string[]): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>).flatMap(([name, value]) =>
    typeof value === 'string' && keys.includes(name.toLowerCase().replace(/[_-]/g, '')) ? [value] : [],
  );
}

// The floor reads every path- or command-like key, not only the one a projection uses, so a decoy cannot hide a target.
const PATH_KEYS = [
  'path',
  'targetfile',
  'absolutepath',
  'filepath',
  'notebookpath',
  'file',
  'directorypath',
  'searchpath',
  'source',
  'sourcepath',
  'destination',
  'destinationpath',
  'from',
  'to',
  'oldpath',
  'newpath',
  'cwd',
];
const COMMAND_KEYS = ['command', 'commandline', 'cmd'];

const DESTRUCTIVE_COMMANDS = new Set(['rm', 'rmdir', 'unlink', 'mv']);
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);

/**
 * The paths a command removes, moves or writes through a redirect, read by Term2's shell parser (`unbash`). A command
 * the parser cannot read yields nothing; containment still refuses the write.
 */
function commandWriteTargets(command: string): string[] {
  let script: unknown;
  try {
    script = parse(command);
  } catch {
    return [];
  }
  const targets: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.type === 'Command') {
      const name = extractWordText(record.name as never);
      if (name && DESTRUCTIVE_COMMANDS.has(path.basename(name)))
        for (const arg of (record.suffix as unknown[] | undefined) ?? []) {
          const text = extractWordText(arg as never);
          if (text && !text.startsWith('-')) targets.push(text);
        }
    }
    if (typeof record.operator === 'string' && WRITE_REDIRECTS.has(record.operator) && record.target) {
      const text = extractWordText(record.target as never);
      if (text && !text.startsWith('&')) targets.push(text);
    }
    for (const [key, value] of Object.entries(record)) if (key !== 'parent') visit(value);
  };
  visit(script);
  return targets;
}
