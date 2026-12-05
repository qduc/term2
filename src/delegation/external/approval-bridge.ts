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
 *    customisation roots at any depth. Refused by policy and counted toward the refusal limit, before anything else
 *    (approval-floor.ts).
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
 *    approved only by the Always bypass, as native tool policy would; otherwise it is raised. A search (`glob`,
 *    `grep`) in a session whose own search runs through the shell gets instead the native `read_file` decision for
 *    every directory it walks, in every form on the way (`searchedRoots`): a native subagent's search tools keep the
 *    same workspace boundary, so a workspace search passes and one outside asks, as native's would.
 * 5. **Interaction.** Everything else is raised as a task interaction, and the arbiter routes it by mode. Two
 *    exceptions, both after the floor: a call the agent's own policy refuses (`policyRefusal`) is refused by policy,
 *    and a call of the Term2 bridge's own tools (`bridgeTool`) is approved by policy.
 * 6. **Gate.** A projected request approved by any of these then meets what the native call meets before it acts
 *    (`gate`: plan mode's interceptor, and a worker tool's own checks such as its write boundary); a message refuses
 *    it by policy, as the native call would have ended with that error.
 *
 * Every request carries `presentation.origin` and `presentation.agentName`, display-only fields, so every surface can
 * say who is asking.
 */
import type { InteractionDecision } from '../../engine/index.js';
import type { AutoApproveMode } from '../../session/approval/shell-auto-approval-resolver.js';
import { shouldBypassToolApproval } from '../../session/approval/shell-auto-approval-resolver.js';
import type { DirectTaskInteractionInput } from '../../session/background/background-types.js';
import type {
  ExternalApproval,
  ExternalApprover,
  ExternalDecision,
} from '../../session/external/external-agent-port.js';
import { floorViolation, searchedRoots } from './approval-floor.js';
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
  /** Why the agent's own policy refuses a request (step 5), after the floor and before anything else; undefined: no. */
  readonly policyRefusal?: (approval: ExternalApproval) => string | undefined;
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
    const policy = options.policyRefusal?.(approval);
    if (policy) return refused(await context.refuse(interaction, policy), policy);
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
    const own = await options.native(projection.toolName, projection.input);
    if (own || !SEARCH_TOOLS.has(projection.toolName)) return own ?? undefined;
    return combined(
      await Promise.all(
        searchedRoots(projection, options.home, options.cwd).map((root) =>
          options.native!('read_file', { path: root }),
        ),
      ),
    );
  } catch {
    return { kind: 'ask' };
  }
}

const SEARCH_TOOLS = new Set(['glob', 'grep']);

/** One decision for several reads: a refusal wins, then asking; all without asking is none; any undecided, none at all. */
function combined(decisions: readonly (NativeApproval | undefined)[]): NativeApproval | undefined {
  if (!decisions.length || decisions.some((decision) => decision === undefined)) return undefined;
  return (
    decisions.find((decision) => decision!.kind === 'deny') ??
    decisions.find((decision) => decision!.kind !== 'none') ?? { kind: 'none' }
  );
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
// Projection

type FieldType = 'string' | 'number' | 'boolean' | 'strings';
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
  const typed = (name: string, type: FieldType) => {
    const value = raw[name];
    return type === 'strings'
      ? Array.isArray(value) && value.every((item) => typeof item === 'string')
      : typeof value === type;
  };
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
