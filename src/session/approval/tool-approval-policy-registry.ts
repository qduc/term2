import { normalizeObjectParams } from '../../tools/tool-invoke.js';
import { protectedWriteForFileTool } from '../../tools/workspace/protected-write-paths.js';
import { DOCKER_HOST_CONTROL_APPROVE_ANSWERS, supportsFolderSessionRead } from '../../tools/conversation.js';
import { dockerRuleGrantsForInput } from '../../tools/shell/docker-command-rules.js';
import type { AnyToolDefinition } from '../../tools/types.js';
import type { ApprovalRequirement, ToolContext, ToolInteractionRequest } from '../../tools/index.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import type { SessionAccessState } from '../session/session-access-state.js';
import { applyApprovalGrant } from './approval-grant-executor.js';
import { resolveSessionReadFolder } from './session-read-grant-target.js';
import { shouldBypassToolApproval } from './shell-auto-approval-resolver.js';
import { isDockerHostControlShellApproval } from './shell-sandbox-approval.js';

export type ToolApprovalPolicyResult =
  | { kind: 'auto_approve' }
  | { kind: 'prompt' }
  | { kind: 'unknown' }
  | { kind: 'error'; message: string }
  | { kind: 'interceptor_denied' };

export interface ToolApprovalPolicyRegistration {
  toolName: string;
  parameters?: unknown;
  needsApproval: (params: unknown, context?: unknown) => Promise<boolean> | boolean;
  checkInterceptors?: (params: unknown, context?: unknown) => Promise<string | null>;
}

export interface ToolApprovalPolicyEvaluation {
  toolName: string;
  args: unknown;
  context?: unknown;
}

export type ToolApprovalDecision = 'allow' | 'deny';

export class ToolApprovalPolicyRegistry {
  readonly #policies = new Map<string, ToolApprovalPolicyRegistration>();

  /** Number of registered tool policies; used to detect empty-graph miswiring. */
  get size(): number {
    return this.#policies.size;
  }

  register(registration: ToolApprovalPolicyRegistration): void {
    this.#policies.set(registration.toolName, registration);
  }

  clear(): void {
    this.#policies.clear();
  }

  async evaluate(evaluation: ToolApprovalPolicyEvaluation): Promise<ToolApprovalPolicyResult> {
    const policy = this.#policies.get(evaluation.toolName);
    if (!policy) {
      return { kind: 'unknown' };
    }

    try {
      const normalized = normalizeObjectParams(evaluation.args, policy.parameters as any);
      if (policy.checkInterceptors && (await policy.checkInterceptors(normalized, evaluation.context))) {
        return { kind: 'interceptor_denied' };
      }
      const requiresApproval = await policy.needsApproval(normalized, evaluation.context);
      return requiresApproval ? { kind: 'prompt' } : { kind: 'auto_approve' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const singleLine = message.replace(/[\r\n\t]+/g, ' ').slice(0, 300);
      return { kind: 'error', message: singleLine || 'Unknown approval policy error' };
    }
  }

  /**
   * Resolves the raw policy for a caller that cannot suspend for interactive
   * approval. Only an explicit auto-approval is executable out of band.
   */
  async decide(evaluation: ToolApprovalPolicyEvaluation): Promise<ToolApprovalDecision> {
    const result = await this.evaluate(evaluation);
    return result.kind === 'auto_approve' ? 'allow' : 'deny';
  }
}

export const toolApprovalPolicyRegistry = new ToolApprovalPolicyRegistry();

export interface ToolApprovalDecisionOptions {
  readonly policies: ToolApprovalPolicyRegistry;
  readonly settings: ISettingsService;
  readonly sessionAccess: SessionAccessState;
  readonly sessionId: string;
  readonly shellEscapeCwd?: () => string;
  readonly sandboxedShellFastPath?: boolean;
  readonly confirmSandboxedShell?: (command: string) => boolean;
}

const shellEscapes = new WeakMap<object, { cwd: string; command: string; background: boolean }>();

export function buildQuestionInteractionRequest(definition: AnyToolDefinition, input: unknown): ToolInteractionRequest {
  return {
    kind: 'question',
    toolName: definition.name,
    input,
    summary: 'Answer the model’s questions',
    detail: JSON.stringify(input),
    presentation: { questions: (input as { questions: unknown }).questions },
  };
}

function isDockerApproval(name: string, input: unknown, options: ToolApprovalDecisionOptions): boolean {
  return isDockerHostControlShellApproval(name, input, options.sessionId, options.sessionAccess);
}

function isDockerApprovalRequired(
  name: string,
  input: unknown,
  context: ToolContext,
  options: ToolApprovalDecisionOptions,
): boolean {
  if (!isDockerApproval(name, input, options)) return false;
  const cwd = context.app.workspace.root;
  const { command } = input as { command: string };
  const access = options.sessionAccess;
  return !access.hasDockerProject(cwd) && !access.hasDockerSessionGrant(cwd) && !access.hasDockerRules(command, cwd);
}

function isShellEscapeRequest(
  toolName: string,
  input: unknown,
  options: ToolApprovalDecisionOptions,
): input is { command: string; sandbox: 'unsandboxed'; background?: boolean } {
  return (
    options.shellEscapeCwd !== undefined &&
    toolName === 'shell' &&
    input !== null &&
    typeof input === 'object' &&
    'command' in input &&
    typeof input.command === 'string' &&
    'sandbox' in input &&
    input.sandbox === 'unsandboxed'
  );
}

/** Both root and scripted calls must consume their own grant before launching. */
export function prepareShellEscape(name: string, input: unknown, options: ToolApprovalDecisionOptions) {
  if (!isShellEscapeRequest(name, input, options)) return;
  if (isDockerApproval(name, input, options))
    return { kind: 'deny' as const, reason: 'Outside-sandbox requests cannot include Docker host control.' };
  const cwd = options.shellEscapeCwd!();
  shellEscapes.set(input, { cwd, command: input.command, background: !!input.background });
  const mode = input.background ? ' in the background' : '';
  return {
    kind: 'ask' as const,
    summary: `Run shell command${mode} outside sandbox once`,
    detail: `Run outside sandbox once${mode} in ${cwd}: ${input.command}`,
    risk: 'high' as const,
    grants: ['unsandboxed-once'],
  };
}

export function consumeShellEscape(
  name: string,
  input: unknown,
  grant: string | undefined,
  options: ToolApprovalDecisionOptions,
) {
  if (!isShellEscapeRequest(name, input, options)) return;
  const approved = shellEscapes.get(input);
  shellEscapes.delete(input);
  if (
    grant === 'unsandboxed-once' &&
    approved &&
    approved.cwd === options.shellEscapeCwd?.() &&
    approved.command === input.command &&
    approved.background === !!input.background &&
    !isDockerApproval(name, input, options)
  )
    return approved.cwd;
  return undefined;
}

/**
 * Evaluate whether a parsed tool call needs human approval, a question prompt,
 * denial, or can proceed directly (preserving approval floors and bypass rules).
 */
export async function evaluateToolApproval(
  definition: AnyToolDefinition,
  input: unknown,
  context: ToolContext,
  invocation: unknown,
  options: ToolApprovalDecisionOptions,
): Promise<ApprovalRequirement> {
  const policy = await options.policies.evaluate({
    toolName: definition.name,
    args: input,
    context: invocation,
  });
  if (policy.kind === 'error') return { kind: 'deny', reason: `Approval policy failed: ${policy.message}` };
  if (policy.kind === 'unknown')
    return { kind: 'deny', reason: `No approval policy registered for ${definition.name}` };
  if (policy.kind === 'interceptor_denied')
    return { kind: 'deny', reason: `Tool ${definition.name} was refused by an approval interceptor` };
  if (definition.name === 'ask_user') {
    return { kind: 'question', request: buildQuestionInteractionRequest(definition, input) };
  }
  const escape = prepareShellEscape(definition.name, input, options);
  if (escape) return escape;
  const docker = isDockerApprovalRequired(definition.name, input, context, options);
  if (options.shellEscapeCwd && options.sandboxedShellFastPath && definition.name === 'shell' && !docker) {
    if (
      input !== null &&
      typeof input === 'object' &&
      'command' in input &&
      typeof input.command === 'string' &&
      options.confirmSandboxedShell?.(input.command)
    )
      return { kind: 'ask', summary: 'Review sandboxed shell command', detail: input.command };
    return { kind: 'none' };
  }
  // The floor holds in off/auto/unattended; `always` (YOLO) bypasses all permission gates.
  // Protected-write checks inspect the local filesystem and apply only to local workspaces.
  const bypass = shouldBypassToolApproval(definition.name, options.settings.get('shell.autoApproveMode'));
  const protectedWrite =
    bypass || options.sessionAccess.isRemote ? undefined : protectedWriteForFileTool(definition.name, input);
  if (bypass || (!protectedWrite && !docker && policy.kind === 'auto_approve')) {
    if (!(await definition.needsApproval(input, invocation))) return { kind: 'none' };
    const safe = definition.parallelSafe as boolean | ((p: unknown, c: unknown) => unknown) | undefined;
    const parallel = await Promise.resolve()
      .then(() => (typeof safe === 'function' ? safe(input, invocation) : safe))
      .catch(() => false);
    return parallel === true ? { kind: 'none' } : { kind: 'none', batched: true };
  }
  return {
    kind: 'ask',
    summary: docker
      ? `${definition.name}: Docker host control (this call only)`
      : `${definition.name} (this call only)`,
    detail: JSON.stringify(input),
    ...(docker
      ? { grants: [...DOCKER_HOST_CONTROL_APPROVE_ANSWERS, ...dockerRuleGrantsForInput(input)] }
      : supportsFolderSessionRead(definition.name) && resolveSessionReadFolder(definition.name, input)
      ? { grants: ['allow-folder-session'] }
      : {}),
  };
}

/**
 * Validate and apply any approval grant (shell escape, session grant, or one-off Docker grant)
 * immediately before a tool executes.
 */
export function applyExecutionApprovalGrant(
  definition: AnyToolDefinition,
  input: unknown,
  context: ToolContext,
  options: ToolApprovalDecisionOptions,
): { readonly ok: true; readonly escapeCwd?: string } | { readonly ok: false; readonly error: string } {
  const grant = context.approvalGrant;
  if (isShellEscapeRequest(definition.name, input, options)) {
    const escapeCwd = consumeShellEscape(definition.name, input, grant, options);
    if (escapeCwd === undefined) {
      return {
        ok: false,
        error: 'An explicit outside-sandbox grant for the current working directory is required.',
      };
    }
    return { ok: true, escapeCwd };
  }
  if (grant) {
    const access = { sessionId: options.sessionId, sessionAccess: options.sessionAccess };
    applyApprovalGrant(access, { answer: grant, toolName: definition.name, rawArguments: input });
  } else if (isDockerApprovalRequired(definition.name, input, context, options)) {
    const command = (input as { command: string }).command;
    options.sessionAccess.grantDocker(command, context.app.workspace.root, 'once');
  }
  return { ok: true };
}
