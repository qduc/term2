/**
 * The approval bridge (docs/plans/subagents/acp-external-agents.md §4.4): every permission request an external agent
 * raises goes through Term2's own approval path, so the native floors, the reviewer and routing apply unchanged.
 *
 * For each request, in order:
 *
 * 1. **Floor.** A request whose paths (the agent's reported locations, the paths its input names, and for a command
 *    the `rm`/`mv` targets and write redirects Term2's shell parser finds) touch a credential path (Term2's credential floor or the agent's own login files), or, for anything
 *    but a read, Term2's approval floor or the agent's own configuration and customisation roots, is refused by
 *    policy and counted toward the refusal limit. This runs before the Always bypass, which never sees it.
 * 2. **Projection.** A contained run's request is recast as the native call it is equivalent to (`shell`,
 *    `create_file`, `search_replace`, `apply_patch`, `read_file`, `grep`), so `approval-route.ts` and the reviewer
 *    read tool names and inputs they already know. A request that does not parse into one, and every request of a
 *    supervised run, is unprojected: `antigravity.<name>` with `requiresExplicitUser`, which only a person answers.
 * 3. **Native decision.** A projected request gets the decision the session's own tool would make for the same call
 *    (`native`, the session tool registry's approval: the same parse, policy, Always bypass and `needsApproval` a
 *    native call goes through). What native runs without asking is approved by policy; what native asks about is
 *    raised; what native refuses is refused. A contained `shell` is judged by the session's shell, sandboxed when the
 *    session's sandbox is on; with it off the native decision asks for at least as much.
 * 4. **No native tool.** A projected request the session has no tool for (or whose input the tool rejects) is
 *    approved only by the Always bypass, as native tool policy would; otherwise it is raised.
 * 5. **Interaction.** Everything else is raised as a task interaction, and the arbiter routes it by mode.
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
import { extractWordText } from '../../tools/shell/command-safety/utils.js';
import { agentCredentialPaths } from '../../tools/shell/sandbox/agent-credential-paths.js';
import { protectedWriteForFileTool } from '../../tools/workspace/protected-write-paths.js';
import type { ContainmentProfile } from './containment.js';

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
  /** Info-level record of a request approved without an interaction (by the native decision or the Always bypass). */
  readonly logBypass: (data: Record<string, unknown>) => void;
};

/** The native approval a projected call would need (agent-core's `ApprovalRequirement`, read structurally). */
export type NativeApproval =
  | { readonly kind: 'none' }
  | { readonly kind: 'ask' | 'question' }
  | { readonly kind: 'deny'; readonly reason: string };

/** A native tool call an agent request is equivalent to. */
export type Projection = { readonly toolName: string; readonly input: Record<string, unknown>; readonly what: string };

export function createApprovalBridge(options: ApprovalBridgeOptions): ExternalApprover {
  return async (approval, context) => {
    const projection = options.confined ? projectRequest(approval) : undefined;
    const interaction = interactionFor(approval, projection, options);
    const floor = floorViolation(approval, projection, options);
    if (floor) {
      const decision = await context.refuse(interaction, floor);
      return { decision: 'reject', by: 'policy', reason: floor, ...(stopped(decision) ? { stop: true as const } : {}) };
    }
    const native = projection ? await nativeDecision(options, projection) : undefined;
    if (native?.kind === 'deny') {
      const decision = await context.refuse(interaction, native.reason);
      return {
        decision: 'reject',
        by: 'policy',
        reason: native.reason,
        ...(stopped(decision) ? { stop: true as const } : {}),
      };
    }
    const mode = options.mode();
    const rule =
      native?.kind === 'none'
        ? 'native'
        : !native && projection && shouldBypassToolApproval(projection.toolName, mode)
        ? 'always'
        : undefined;
    if (projection && rule) {
      options.logBypass({
        rule,
        agentCallId: approval.agentCallId,
        toolName: projection.toolName,
        what: projection.what,
      });
      return { decision: 'approve', by: 'policy' };
    }
    return decided(await context.interact(interaction), mode, approval);
  };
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

function floorViolation(
  approval: ExternalApproval,
  projection: Projection | undefined,
  options: ApprovalBridgeOptions,
): string | undefined {
  const cwd = approval.cwd || options.cwd;
  const resolve = (target: string) => path.resolve(cwd, expandUserPath(target, options.home));
  const named = [...approval.paths, ...inputPaths(projection, approval)];
  const command =
    approval.command ??
    (projection?.toolName === 'shell' && typeof projection.input.command === 'string'
      ? projection.input.command
      : undefined);
  const commandTargets = command ? commandWriteTargets(command) : [];
  const targets = [...new Set([...named, ...commandTargets].filter(Boolean).map(resolve))];
  const credentials = [
    ...agentCredentialPaths(options.home, options.env),
    ...(options.profile.ownCredentials ?? []).map((entry) => path.resolve(expandUserPath(entry, options.home))),
  ];
  for (const target of targets) {
    const credential = credentials.find((entry) => within(target, entry));
    if (credential) return `${target} is on Term2's credential floor, which no external agent may touch`;
  }
  if (approval.kind === 'read' || approval.kind === 'search') return undefined;
  const agentFloor = [
    ...options.profile.protectedWrites.map((entry) => expandUserPath(entry, options.home)),
    ...options.profile.workspaceRoots.map((name) => path.join(options.cwd, name)),
  ].map((entry) => path.resolve(entry));
  for (const target of targets) {
    if (protectedWriteForFileTool('create_file', { path: target }, cwd))
      return `${target} is on Term2's approval floor (hooks, settings, git hooks or config), which only a person may change`;
    const agent = agentFloor.find((entry) => within(target, entry));
    if (agent)
      return `${target} is ${options.agentName}'s own configuration or customisation, which a Term2 run may not change`;
  }
  return undefined;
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

function inputPaths(projection: Projection | undefined, approval: ExternalApproval): string[] {
  const input = projection?.input;
  if (input && typeof input.path === 'string') return [input.path];
  const raw = approval.rawInput;
  return raw && typeof raw === 'object'
    ? PATH_KEYS.flatMap((key) => {
        const value = field(raw, key);
        return typeof value === 'string' ? [value] : [];
      })
    : [];
}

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
// Projection (E9 pins the input shapes agy actually sends; anything that does not parse stays unprojected)

const PATH_KEYS = ['path', 'targetfile', 'absolutepath', 'filepath', 'file', 'directorypath', 'searchpath'];
const COMMAND_KEYS = ['command', 'commandline', 'cmd'];
const CONTENT_KEYS = ['content', 'codecontent', 'filecontent'];
const SEARCH_KEYS = ['target', 'targetcontent', 'searchcontent', 'oldstring', 'oldtext', 'search', 'old'];
const REPLACE_KEYS = ['replacementcontent', 'replacecontent', 'newstring', 'newtext', 'replacement', 'replace', 'new'];
const CHUNK_KEYS = ['replacementchunks', 'replacements', 'chunks', 'edits'];
const PATTERN_KEYS = ['pattern', 'query', 'searchpattern', 'regex'];

/** A key of the agent's input, matched without case or underscores (agy's inputs are `Path`, `CommandLine` …). */
function field(raw: unknown, ...keys: string[]): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  for (const key of keys) {
    const hit = entries.find(([name]) => name.toLowerCase().replace(/[_-]/g, '') === key);
    if (hit) return hit[1];
  }
  return undefined;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const quote = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

function projectRequest(approval: ExternalApproval): Projection | undefined {
  const raw = approval.rawInput;
  const target = text(field(raw, ...PATH_KEYS)) ?? (approval.paths.length === 1 ? approval.paths[0] : undefined);
  switch (approval.kind) {
    case 'execute': {
      const command = approval.command ?? text(field(raw, ...COMMAND_KEYS));
      return command ? { toolName: 'shell', input: { command }, what: `run: ${command}` } : undefined;
    }
    case 'delete': {
      const paths = target ? [target] : approval.paths;
      if (!paths.length) return undefined;
      const command = `rm -- ${paths.map(quote).join(' ')}`;
      return { toolName: 'shell', input: { command }, what: `run: ${command}` };
    }
    case 'move': {
      const from = text(field(raw, 'source', 'sourcepath', 'from', 'oldpath')) ?? approval.paths[0];
      const to = text(field(raw, 'destination', 'destinationpath', 'to', 'newpath')) ?? approval.paths[1];
      if (!from || !to) return undefined;
      const command = `mv -- ${quote(from)} ${quote(to)}`;
      return { toolName: 'shell', input: { command }, what: `run: ${command}` };
    }
    case 'edit':
      return target ? projectEdit(raw, target) : undefined;
    case 'read':
      return target ? { toolName: 'read_file', input: { path: target }, what: `read ${target}` } : undefined;
    case 'search': {
      const pattern = text(field(raw, ...PATTERN_KEYS));
      return target && pattern !== undefined
        ? { toolName: 'grep', input: { path: target, pattern }, what: `search ${target} for ${pattern}` }
        : undefined;
    }
    default:
      return undefined;
  }
}

function projectEdit(raw: unknown, target: string): Projection | undefined {
  const patch = text(field(raw, 'patch', 'diff'));
  if (patch?.trimStart().startsWith('*** Begin Patch'))
    return { toolName: 'apply_patch', input: { patch }, what: `patch ${target}` };
  const chunks = field(raw, ...CHUNK_KEYS);
  const pairs = Array.isArray(chunks) ? chunks : field(raw, ...SEARCH_KEYS) !== undefined ? [raw] : [];
  const replacements = pairs.map((chunk) => ({
    search_content: text(field(chunk, ...SEARCH_KEYS)),
    replace_content: text(field(chunk, ...REPLACE_KEYS)),
  }));
  if (replacements.length && replacements.every((pair) => pair.search_content && pair.replace_content !== undefined))
    return { toolName: 'search_replace', input: { path: target, replacements }, what: `edit ${target}` };
  const content = text(field(raw, ...CONTENT_KEYS));
  if (content !== undefined && !pairs.length)
    return { toolName: 'create_file', input: { path: target, content }, what: `write ${target}` };
  return undefined;
}
