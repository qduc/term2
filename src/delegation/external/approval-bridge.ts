/**
 * The approval bridge (docs/plans/subagents/acp-external-agents.md §4.4): every permission request an external agent
 * raises goes through Term2's own approval path, so the native floors, the reviewer and routing apply unchanged.
 *
 * For each request, in order:
 *
 * 1. **Floor.** A request whose paths (the agent's reported locations, every path-like key of its input, and for a
 *    command the `rm`/`mv` targets and write redirects Term2's shell parser finds), each as written and with the
 *    symlinks in its existing part resolved, touch a credential path (Term2's credential floor or the agent's own
 *    login files), or whose command names those login files (or could expand to them), is refused; so is, for
 *    anything but a read, a path on Term2's approval floor, the agent's own configuration, or under one of its
 *    customisation roots at any depth. Refused by policy and counted toward the refusal limit, before anything else.
 * 2. **Projection.** A contained run's request whose input is exactly one of the shapes agy was seen to send (E9:
 *    `CommandLine`, `Path`, `Path`+`Content`, `Path`+`Target`+`Replacement`) is recast as the native call it is
 *    (`shell`, `read_file`, `create_file`, `search_replace`), so the native decision, `approval-route.ts` and the
 *    reviewer read tool names and inputs they already know. Any other input (an extra or decoy key included), and
 *    every request of a supervised run, is unprojected: `antigravity.<name>` with `requiresExplicitUser`, which only
 *    a person answers.
 * 3. **Native decision.** A projected request gets the decision the native tool would make for the same call
 *    (`native`: the session tool registry's approval for a read-only role, the native worker's own tools for a
 *    worker; the same parse, policy, Always bypass and `needsApproval` a native call goes through). What native runs
 *    without asking is approved by policy; what native asks about is raised; what native refuses is refused. A
 *    contained `shell` is judged by the native (sandboxed) shell; with the sandbox off native asks for at least as
 *    much.
 * 4. **No native tool.** A projected request the native side has no tool for (or whose input the tool rejects) is
 *    approved only by the Always bypass, as native tool policy would; otherwise it is raised.
 * 5. **Interaction.** Everything else is raised as a task interaction, and the arbiter routes it by mode. The one
 *    exception, after the floor: a call of the Term2 bridge's own tools (`bridgeTool`) is approved by policy.
 * 6. **Gate.** A projected request approved by any of these then meets what the native call meets before it acts
 *    (`gate`: plan mode's interceptor, and a worker tool's own checks such as its write boundary); a message refuses
 *    it by policy, as the native call would have ended with that error.
 *
 * Every request carries `presentation.origin` and `presentation.agentName`, display-only fields, so every surface can
 * say who is asking.
 */
import path from 'node:path';
import { parse } from 'unbash';
import type { InteractionDecision } from '../../engine/index.js';
import type { AutoApproveMode } from '../../session/approval/shell-auto-approval-resolver.js';
import { shouldBypassToolApproval } from '../../session/approval/shell-auto-approval-resolver.js';
import type { DirectTaskInteractionInput } from '../../session/background-types.js';
import type {
  ExternalApproval,
  ExternalApprover,
  ExternalDecision,
} from '../../session/external/external-agent-port.js';
import { expandBraces, pathForms } from '../../shared/lib/path-forms.js';
import { extractWordText } from '../../tools/shell/command-safety/utils.js';
import { agentCredentialPaths } from '../../tools/shell/sandbox/agent-credential-paths.js';
import { protectedWriteForFileTool } from '../../tools/workspace/protected-write-paths.js';
import type { ContainmentProfile } from './containment/containment.js';

export type ApprovalBridgeOptions = {
  /** Display name of the agent ("Antigravity") and its `presentation.origin` ("antigravity"). */
  readonly agentName: string;
  readonly origin: string;
  readonly profile: ContainmentProfile;
  /** The run's workspace or worktree. */
  readonly cwd: string;
  /** Contained: requests are projected. Supervised: every request is unprojected and a person decides. */
  readonly confined: boolean;
  /** The approval mode at the moment of each request (a mode change applies mid-run). */
  readonly mode: () => AutoApproveMode | undefined;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /**
   * The approval the session's own tool would need for a projected call; undefined when the session has no such
   * tool or the input does not parse. Absent: no native decision (step 4 applies).
   */
  readonly native?: (toolName: string, input: Record<string, unknown>) => Promise<NativeApproval | undefined>;
  /**
   * What the native call would meet after approval and before it acts (step 6): plan mode's interceptor and, for a
   * worker, its own tool's gate (the write boundary). A message refuses an approved projected request by policy.
   */
  readonly gate?: (toolName: string, input: Record<string, unknown>) => Promise<string | undefined>;
  /** Info-level record of a request approved without an interaction (by the native decision or the Always bypass). */
  readonly logBypass: (data: Record<string, unknown>) => void;
  /** Warn-level record of an input shape that is not one of E9's, so was not projected; once per shape per run. */
  readonly logUnprojected?: (data: Record<string, unknown>) => void;
  /**
   * The Term2 bridge tool a request calls, if it is one (contained runs with the bridge only). It is approved by policy
   * after the floor: the bridge only shows progress and reads what the session lets it (term2-bridge.ts).
   */
  readonly bridgeTool?: (approval: ExternalApproval) => string | undefined;
  /** The agent's pinned input shapes (step 2); absent: agy's (E9). */
  readonly shapes?: readonly ProjectionShape[];
};

/** The native approval a projected call would need (agent-core's `ApprovalRequirement`, read structurally). */
export type NativeApproval =
  | { readonly kind: 'none' }
  | { readonly kind: 'ask' | 'question' }
  | { readonly kind: 'deny'; readonly reason: string };

/** A native tool call an agent request is equivalent to. */
export type Projection = { readonly toolName: string; readonly input: Record<string, unknown>; readonly what: string };

export function createApprovalBridge(options: ApprovalBridgeOptions): ExternalApprover {
  // Input shapes already logged as unprojected; each is logged once per run.
  const unmatched = new Set<string>();
  return async (approval, context) => {
    const projected = options.confined ? projectRequest(approval, options.shapes ?? SHAPES) : undefined;
    const projection = projected?.projection;
    if (projected?.unmatched && !unmatched.has(projected.unmatched)) {
      unmatched.add(projected.unmatched);
      options.logUnprojected?.({ agentCallId: approval.agentCallId, input: projected.unmatched });
    }
    const interaction = interactionFor(approval, projection, options);
    const floor = floorViolation(approval, projection, options);
    if (floor) return refused(await context.refuse(interaction, floor), floor);
    const bridged = options.bridgeTool?.(approval);
    if (bridged) {
      options.logBypass({ rule: 'bridge', agentCallId: approval.agentCallId, toolName: bridged });
      return { decision: 'approve', by: 'policy' };
    }
    const native = projection ? await nativeDecision(options, projection) : undefined;
    if (native?.kind === 'deny') return refused(await context.refuse(interaction, native.reason), native.reason);
    const mode = options.mode();
    const rule =
      native?.kind === 'none'
        ? 'native'
        : !native && projection && shouldBypassToolApproval(projection.toolName, mode)
        ? 'always'
        : undefined;
    if (projection && rule) {
      const blocked = await gated(options, projection);
      if (blocked) return refused(await context.refuse(interaction, blocked), blocked);
      options.logBypass({
        rule,
        agentCallId: approval.agentCallId,
        toolName: projection.toolName,
        what: projection.what,
      });
      return { decision: 'approve', by: 'policy' };
    }
    const decision = decided(await context.interact(interaction), mode, approval);
    const blocked = decision.decision === 'approve' && projection ? await gated(options, projection) : undefined;
    return blocked ? refused(await context.refuse(interaction, blocked), blocked) : decision;
  };
}

/** The native call's checks after approval; a failure to check refuses, as a throwing native execute fails. */
async function gated(options: ApprovalBridgeOptions, projection: Projection): Promise<string | undefined> {
  try {
    return await options.gate?.(projection.toolName, projection.input);
  } catch (error) {
    return `Term2 could not check ${projection.what}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function refused(decision: InteractionDecision, reason: string): ExternalDecision {
  return { decision: 'reject', by: 'policy', reason, ...(stopped(decision) ? { stop: true as const } : {}) };
}

/** The native decision; a failure to decide raises the request, as a native approval error would ask. */
async function nativeDecision(
  options: ApprovalBridgeOptions,
  projection: Projection,
): Promise<NativeApproval | undefined> {
  if (!options.native) return undefined;
  try {
    return (await options.native(projection.toolName, projection.input)) ?? undefined;
  } catch {
    return { kind: 'ask' };
  }
}

function stopped(decision: InteractionDecision): boolean {
  return decision.stopAfterApprovalResolution === true;
}

/**
 * Who answered. Outside Unattended only a person can deny a foreground request (Assisted's reviewer only approves; a
 * failed review falls back to a person); in Unattended the reviewer or the route's policy did.
 */
function decided(decision: InteractionDecision, mode: AutoApproveMode | undefined, approval: ExternalApproval) {
  const by: ExternalDecision['by'] = mode === 'unattended' ? 'reviewer' : 'person';
  if (decision.kind === 'allow') return { decision: 'approve', by } satisfies ExternalDecision;
  const reason = decision.kind === 'deny' && decision.reason ? decision.reason : `${approval.name} was not approved`;
  return {
    decision: 'reject',
    by,
    reason,
    ...(stopped(decision) ? { stop: true as const } : {}),
  } satisfies ExternalDecision;
}

function interactionFor(
  approval: ExternalApproval,
  projection: Projection | undefined,
  options: ApprovalBridgeOptions,
): DirectTaskInteractionInput {
  const origin = { origin: options.origin, agentName: options.agentName };
  if (projection)
    return {
      kind: 'approval',
      toolName: projection.toolName,
      input: projection.input,
      summary: `${options.agentName} wants to ${projection.what}`,
      presentation: origin,
    };
  return {
    kind: 'approval',
    toolName: `${options.origin}.${toolSlug(approval.name)}`,
    input: approval.rawInput ?? { title: approval.name, paths: approval.paths },
    summary: `${options.agentName} wants to use ${approval.name}`,
    ...(approval.command ? { detail: approval.command } : {}),
    presentation: { ...origin, requiresExplicitUser: true },
  };
}

function toolSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'tool'
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Floor

/** A process's root, cwd, open files or mapped files as /proc shows them (any pid, `self`, `thread-self`, a task). */
const PROC_VIEW = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:root|cwd|fd|map_files)(?:\/|$)|^\/dev\/fd(?:\/|$)/;

function floorViolation(
  approval: ExternalApproval,
  projection: Projection | undefined,
  options: ApprovalBridgeOptions,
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
 * per brace alternative (`{/a/*,b}` searches `/a` and `.`); too many alternatives search `/`, which the floor refuses.
 */
function globRoot(projection: Projection | undefined, home: string): string[] {
  const pattern = projection?.toolName === 'glob' ? projection.input.pattern : undefined;
  if (typeof pattern !== 'string') return [];
  const base = typeof projection?.input.path === 'string' ? expandUserPath(projection.input.path, home) : '.';
  return (expandBraces(pattern) ?? ['/']).map((alternative) => {
    const parts = expandUserPath(alternative, home).split('/');
    const firstGlob = parts.findIndex((part) => /[*?[{]/.test(part));
    const literal = parts.slice(0, firstGlob === -1 ? parts.length - 1 : firstGlob).join('/');
    // Unnormalised, so the floor walks `link/..` as the kernel does.
    return path.isAbsolute(literal) ? literal : `${base}/${literal || '.'}`;
  });
}

function within(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function expandUserPath(target: string, home: string): string {
  if (target === '~' || target === '$HOME' || target === '${HOME}') return home;
  for (const prefix of ['~/', '$HOME/', '${HOME}/'])
    if (target.startsWith(prefix)) return path.join(home, target.slice(prefix.length));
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

// ---------------------------------------------------------------------------------------------------------------
// Projection

type FieldType = 'string' | 'number' | 'boolean';
/**
 * One input shape an agent was seen to send for a request kind. `name`, when set, must equal the tool name (Claude
 * Code's are exact; agy's titles are free text); `accepts` refines a value a type cannot pin (`run_in_background`).
 */
export type ProjectionShape = {
  readonly kind: ExternalApproval['kind'];
  readonly name?: string;
  readonly required: Readonly<Record<string, FieldType>>;
  readonly optional: Readonly<Record<string, FieldType>>;
  readonly accepts?: (raw: Record<string, unknown>) => boolean;
  readonly project: (raw: Record<string, unknown>) => Projection;
};

/**
 * The input shapes agy 1.5.21 sends (E9, pinned live): only a request of that kind whose keys are exactly a shape's
 * required keys plus any of its optional ones, with those value types, is projected. Anything else (an extra key, a
 * second spelling of the path or command, a kind agy was not seen to send) is unprojected, which only a person answers:
 * a decoy key must not let the native decision judge one call while the agent runs another.
 */
const SHAPES: readonly ProjectionShape[] = [
  {
    kind: 'execute',
    required: { CommandLine: 'string' },
    // An asynchronous command also carries NotificationTimeoutSeconds and IsDaemon (agy 1.5.21, live in Phase 3). A
    // daemon still runs inside the contained run, whose PID namespace ends with it; the decision is the command's.
    optional: {
      WaitMsBeforeAsync: 'number',
      NotificationTimeoutSeconds: 'number',
      IsDaemon: 'boolean',
      toolSummary: 'string',
    },
    project: (raw) => {
      const command = raw.CommandLine as string;
      return { toolName: 'shell', input: { command }, what: `run: ${command}` };
    },
  },
  {
    kind: 'read',
    required: { Path: 'string' },
    optional: {},
    project: (raw) => ({ toolName: 'read_file', input: { path: raw.Path as string }, what: `read ${raw.Path}` }),
  },
  {
    kind: 'edit',
    required: { Path: 'string', Content: 'string' },
    optional: { Overwrite: 'boolean' },
    project: (raw) => ({
      toolName: 'create_file',
      input: { path: raw.Path as string, content: raw.Content as string },
      what: `write ${raw.Path}`,
    }),
  },
  {
    kind: 'edit',
    required: { Path: 'string', Target: 'string', Replacement: 'string' },
    optional: {},
    project: (raw) => ({
      toolName: 'search_replace',
      input: {
        path: raw.Path as string,
        replacements: [{ search_content: raw.Target as string, replace_content: raw.Replacement as string }],
      },
      what: `edit ${raw.Path}`,
    }),
  },
];

function matches(shape: ProjectionShape, approval: ExternalApproval, raw: Record<string, unknown>): boolean {
  if (shape.kind !== approval.kind || (shape.name !== undefined && shape.name !== approval.name)) return false;
  const keys = Object.keys(raw);
  const typed = (name: string, type: FieldType) => typeof raw[name] === type;
  return (
    Object.entries(shape.required).every(([name, type]) => typed(name, type)) &&
    keys.every((name) => (shape.required[name] ?? shape.optional[name]) !== undefined) &&
    keys.every((name) => typed(name, (shape.required[name] ?? shape.optional[name])!)) &&
    (shape.accepts?.(raw) ?? true)
  );
}

/** The projection, or why there is none (the input's kind and keys, which the caller logs once per shape). */
function projectRequest(
  approval: ExternalApproval,
  shapes: readonly ProjectionShape[],
): { projection?: Projection; unmatched?: string } {
  const raw = approval.rawInput;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const shape = shapes.find((candidate) => matches(candidate, approval, record));
    if (shape) {
      const projection = shape.project(record);
      // A command the request states twice must agree; ACP's own `command` field is read from the input.
      if (approval.command === undefined || approval.command === projection.input.command) return { projection };
    }
    const keys = Object.keys(record).sort();
    return {
      unmatched: `${approval.kind}: ${keys.map((key) => `${key}:${typeof record[key]}`).join(', ') || '(no keys)'}`,
    };
  }
  return { unmatched: `${approval.kind}: (no input)` };
}
