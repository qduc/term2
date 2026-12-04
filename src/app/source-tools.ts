/** App composition over source definitions, concrete approval owners and native tool capabilities. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTrimConfig } from '../shared/utils/output/output-trim.js';
import { normalizeToolInput, runToolInputDiagnostics } from '../tools/tool-invoke.js';
import { isCancellationError, isHarnessInvariantError } from '../shared/lib/harness-invariant-error.js';
import { modelToolJsonSchema } from '../shared/lib/model-tool-json-schema.js';
import type { ToolApprovalPolicyRegistry } from '../session/approval/tool-approval-policy-registry.js';
import { NestedApprovalOwner, type NestedApprovalSnapshot } from '../session/approval/nested-approval-owner.js';
import { protectedWriteForFileTool } from '../tools/workspace/protected-write-paths.js';
import { SANDBOX_NETWORK_INTERACT } from '../tools/shell/sandbox/sandbox-network-approval.js';
import { APPROVED_SHELL_ESCAPE } from '../tools/system/shell.js';
import { isDockerHostControlShellApproval } from '../session/approval/shell-sandbox-approval.js';
import type { SessionAccessState } from '../session/session/session-access-state.js';
import { DOCKER_HOST_CONTROL_APPROVE_ANSWERS, supportsFolderSessionRead } from '../tools/conversation.js';
import { dockerRuleGrantsForInput } from '../tools/shell/docker-command-rules.js';
import { applyApprovalGrant } from '../session/approval/approval-grant-executor.js';
import { resolveSessionReadFolder } from '../session/approval/session-read-grant-target.js';
import { shouldBypassToolApproval } from '../session/approval/shell-auto-approval-resolver.js';
import type { ISettingsService } from '../shared/service-interfaces.js';
import { ASK_USER_NO_ANSWER_RESULT } from '../shared/tools/agent/ask-user-constants.js';
import { coerceToText, isSuccessOutput } from '../tools/format-helpers.js';
import { getRunCodeExecutionResult } from '../tools/system/run-code/run-code.js';
import { bindRunCodeNestedApprovalOwner } from '../delegation/index.js';
import { isZodToolParameterSchema, type AnyToolDefinition } from '../tools/types.js';
import type { ToolSpec } from '../model/index.js';
import type {
  ApprovalRequirement,
  InteractionDecision,
  Tool,
  ToolContext,
  ToolInteractionRequest,
  ToolRegistry,
  ToolResult,
} from '../tools/index.js';

const DIRECT_CONTEXT = Symbol('directToolContext');
type Invocation = { readonly signal: AbortSignal; readonly [DIRECT_CONTEXT]: ToolContext };

/** Recover only an actual engine-owned invocation; never an ambient tool fallback. */
export function sourceToolContext(invocation: unknown): ToolContext {
  const context = (invocation as Partial<Invocation> | undefined)?.[DIRECT_CONTEXT];
  if (!context) throw new Error('Source leaf has no direct execution context');
  return context;
}

type SourceToolOptions = {
  readonly withWorkspace: <T>(operation: () => T) => T;
  readonly policies: ToolApprovalPolicyRegistry;
  readonly settings: ISettingsService;
  readonly trimConfig?: () => { maxCharacters: number; maxLines: number };
  readonly sessionAccess: SessionAccessState;
  readonly sessionId: string;
  readonly checkInterceptors?: (name: string, input: unknown) => Promise<string | null>;
  readonly shellEscapeCwd?: () => string;
  readonly sandboxedShellFastPath?: boolean;
  readonly confirmSandboxedShell?: (command: string) => boolean;
  readonly withAnswer: <T>(answer: string, operation: () => Promise<T>) => Promise<T>;
  readonly offered?: readonly AnyToolDefinition[];
};

/** Gate only scripted physical bodies. The source wrapper retains its raw return value. */
export async function executeSourceChild(
  input: { toolName: string; arguments: unknown; context: unknown; details: unknown },
  operation: () => Promise<unknown>,
): Promise<unknown> {
  const invocation = input.context as Partial<Invocation> | undefined;
  const context = invocation?.[DIRECT_CONTEXT];
  const callId = (input.details as { toolCall?: { callId?: string } } | undefined)?.toolCall?.callId;
  if (!context?.executeChild || !callId) throw new Error('Direct scripted execution capability is unavailable');
  invocation?.signal?.throwIfAborted();
  return context.executeChild({ toolName: input.toolName, input: input.arguments, sourceCallId: callId }, async () => {
    invocation?.signal?.throwIfAborted();
    return operation();
  });
}

/** Preserve provider presentation separately from canonical execution parsing. */
export function sourceToolSpec(definition: AnyToolDefinition): ToolSpec {
  return {
    name: definition.name,
    // run_code derives its catalog from the late-bound, generation-owned graph.
    get description() {
      return definition.description;
    },
    inputSchema: definition.modelTool
      ? {}
      : isZodToolParameterSchema(definition.parameters)
      ? modelToolJsonSchema(definition.parameters)
      : definition.parameters,
    ...(definition.modelTool ? { modelTool: definition.modelTool } : {}),
  };
}

function parseInput(definition: AnyToolDefinition, raw: unknown, offered?: readonly AnyToolDefinition[]): unknown {
  const schema =
    definition.canonicalParameters ??
    (isZodToolParameterSchema(definition.parameters) ? definition.parameters : undefined);
  let parsed: unknown = raw;
  try {
    parsed =
      typeof raw === 'string' && definition.parseModelArguments
        ? definition.parseModelArguments(raw)
        : (JSON.parse(normalizeToolInput(raw, schema, definition.argumentParsing ?? 'repair')) as unknown);
    return schema ? schema.parse(parsed) : parsed;
  } catch (error) {
    if (!schema || !(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
    // Legacy wrapToolInvoke: invalid input never asks for approval; execute returns the schema diagnostic,
    // which the tool's own formatter draws as a failed row. Keep the arguments for that row.
    const diagnostic = runToolInputDiagnostics(definition.name, schema, parsed, offered);
    const input = parsed && typeof parsed === 'object' ? parsed : { input: parsed };
    invalidInputs.set(input, diagnostic);
    return input;
  }
}

/** Parsed-but-invalid inputs and their legacy diagnostic, between parse and execute of the same call. */
const invalidInputs = new WeakMap<object, string>();
const invalidInput = (input: unknown): string | undefined =>
  input && typeof input === 'object' ? invalidInputs.get(input) : undefined;

function invocationFor(context: ToolContext, sessionId: string): Invocation & { context: { sessionId: string } } {
  return { context: { sessionId }, signal: context.signal, [DIRECT_CONTEXT]: context };
}

function dockerApproval(name: string, input: unknown, options: SourceToolOptions): boolean {
  return isDockerHostControlShellApproval(name, input, options.sessionId, options.sessionAccess);
}

function dockerApprovalRequired(
  name: string,
  input: unknown,
  context: ToolContext,
  options: SourceToolOptions,
): boolean {
  if (!dockerApproval(name, input, options)) return false;
  const cwd = context.app.workspace.root;
  const { command } = input as { command: string };
  const access = options.sessionAccess;
  return !access.hasDockerProject(cwd) && !access.hasDockerSessionGrant(cwd) && !access.hasDockerRules(command, cwd);
}

const shellEscapeCwds = new WeakMap<object, string>();

function shellEscape(
  toolName: string,
  input: unknown,
  options: SourceToolOptions,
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

async function approvalFor(
  definition: AnyToolDefinition,
  input: unknown,
  context: ToolContext,
  options: SourceToolOptions,
): Promise<ApprovalRequirement> {
  const policy = await options.policies.evaluate({
    toolName: definition.name,
    args: input,
    context: invocationFor(context, options.sessionId),
  });
  if (policy.kind === 'error') return { kind: 'deny', reason: `Approval policy failed: ${policy.message}` };
  if (policy.kind === 'unknown')
    return { kind: 'deny', reason: `No approval policy registered for ${definition.name}` };
  if (policy.kind === 'interceptor_denied')
    return { kind: 'deny', reason: `Tool ${definition.name} was refused by an approval interceptor` };
  // ask_user is a question, not consent to execute. Legacy asks it with the
  // response's other approvals; execute() then reads that answer.
  if (definition.name === 'ask_user') return { kind: 'question', request: questionRequest(definition, input) };
  const dockerRequest = dockerApproval(definition.name, input, options);
  const docker = dockerApprovalRequired(definition.name, input, context, options);
  if (shellEscape(definition.name, input, options)) {
    if (input.background || dockerRequest) {
      return {
        kind: 'deny',
        reason: 'Outside-sandbox requests require a foreground shell without Docker host control.',
      };
    }
    const cwd = options.shellEscapeCwd!();
    shellEscapeCwds.set(input, cwd);
    return {
      kind: 'ask',
      summary: 'Run shell command outside sandbox once',
      detail: `Run outside sandbox once in ${cwd}: ${input.command}`,
      risk: 'high',
      grants: ['unsandboxed-once'],
    };
  }
  // The sandbox runner fails closed when it cannot confine a default command.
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
  // The floor holds in `always` too: the bypass below would skip the tool's own check (decision 3).
  // Protected-write checks inspect the local filesystem and apply only to local workspaces (matching tool-surface.ts).
  const protectedWrite = options.sessionAccess.isRemote ? undefined : protectedWriteForFileTool(definition.name, input);
  if (
    !protectedWrite &&
    !docker &&
    (policy.kind === 'auto_approve' ||
      shouldBypassToolApproval(definition.name, options.settings.get('shell.autoApproveMode')))
  ) {
    // Legacy stages every call whose definition needs approval (with a policy registry, every valid call) even
    // when policy approves it; the engine never groups a staged call, so a parallel-safe one leaves the batch.
    const invocation = invocationFor(context, options.sessionId);
    if (!(await definition.needsApproval(input, invocation))) return { kind: 'none' };
    // Read as the engine reads it: only a literal true is parallel-safe, and a throw means serial.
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
    // The session grants legacy's prompt offers for this call (ApprovalPrompt's folder and Docker options).
    ...(docker
      ? { grants: [...DOCKER_HOST_CONTROL_APPROVE_ANSWERS, ...dockerRuleGrantsForInput(input)] }
      : supportsFolderSessionRead(definition.name) && resolveSessionReadFolder(definition.name, input)
      ? { grants: ['allow-folder-session'] }
      : {}),
  };
}

/** The session grants legacy's prompt offers for a script child's request (its answer strings). */
function nestedGrants(snapshot: NestedApprovalSnapshot): string[] {
  const { approval, toolName } = snapshot;
  if (approval.dockerHostControl) return [...DOCKER_HOST_CONTROL_APPROVE_ANSWERS];
  if (approval.outsideWorkspaceEdit) return ['allow-edit-file-session', 'allow-edit-folder-session'];
  return approval.deniedRead && supportsFolderSessionRead(toolName) ? ['allow-folder-session'] : [];
}

function approvalAnswer(decision: InteractionDecision, snapshot: NestedApprovalSnapshot): string {
  if (decision.kind !== 'allow') return 'n';
  // Legacy's child approval owner applies (or, for edit grants, refuses) the session grant itself.
  if (decision.grant) return decision.grant;
  if (snapshot.approval.deniedRead) return 'allow-once';
  return snapshot.approval.dockerHostControl ? 'docker-allow-once' : 'y';
}

function nestedInteraction(snapshot: NestedApprovalSnapshot) {
  return {
    kind: 'approval' as const,
    toolName: snapshot.toolName,
    input: snapshot.preparedArguments,
    sourceCallId: snapshot.nestedCallId,
    summary: snapshot.approval.dockerHostControl
      ? `${snapshot.toolName}: Docker host control (this call only)`
      : `${snapshot.toolName} (this call only)`,
    detail: snapshot.approval.argumentsText,
    grants: nestedGrants(snapshot),
    presentation: {
      scope: 'once',
      workspaceRoot: snapshot.approval.workspaceRoot,
      ...(snapshot.approval.deniedRead ? { deniedRead: snapshot.approval.deniedRead } : {}),
      ...(snapshot.approval.outsideWorkspaceEdit
        ? { outsideWorkspaceEdit: snapshot.approval.outsideWorkspaceEdit }
        : {}),
      dockerHostControl: snapshot.approval.dockerHostControl === true,
    },
  };
}

/** Bind a fresh promise/grant helper to this invocation, never a source Session or loop. */
async function withNestedApprovals(
  definition: AnyToolDefinition,
  context: ToolContext,
  options: SourceToolOptions,
  owners: Set<NestedApprovalOwner>,
  execute: () => Promise<unknown>,
): Promise<unknown> {
  if (definition.name !== 'run_code') return execute();
  const owner = new NestedApprovalOwner(options.sessionId);
  owners.add(owner);
  bindRunCodeNestedApprovalOwner([definition], owner);
  let failure: unknown;
  const seen = new Set<string>();
  const unsubscribe = owner.subscribe((snapshot) => {
    if (!snapshot || seen.has(snapshot.requestId)) return;
    seen.add(snapshot.requestId);
    const answer = async () => {
      if (!context.interact) throw new Error('Direct tool interaction capability is unavailable');
      const decision = await context.interact(nestedInteraction(snapshot));
      await owner.decide(snapshot.requestId, {
        answer: approvalAnswer(decision, snapshot),
        ...(decision.kind === 'deny' && decision.reason ? { rejectionReason: decision.reason } : {}),
      });
    };
    void answer().catch((error: unknown) => {
      failure = error;
      void owner.decide(snapshot.requestId, { answer: 'n' });
    });
  });
  try {
    const result = await execute();
    if (failure !== undefined) throw failure;
    return result;
  } finally {
    unsubscribe();
    owner.close();
    owners.delete(owner);
  }
}

function displayFor(definition: AnyToolDefinition, input: unknown, result: unknown, callId: string): unknown {
  try {
    const messages = definition.formatCommandMessage(
      {
        type: 'function_call_output',
        toolName: definition.name,
        callId,
        arguments: input,
        output: resultText(result),
      },
      0,
      new Map([[callId, input]]),
    );
    return definition.approvalPresentation
      ? { messages, approvalPresentation: definition.approvalPresentation }
      : messages;
  } catch {
    // Presentation is passive; it cannot turn a completed effect into a retry.
    return undefined;
  }
}

function resultText(result: unknown): string {
  return result instanceof String ? String(result) : coerceToText(result);
}

function providerOutput(result: unknown): ToolResult['providerOutput'] {
  if (!Array.isArray(result) || result.length === 0) return undefined;
  return result.every((part: unknown) => {
    if (!part || typeof part !== 'object') return false;
    const item = part as Record<string, unknown>;
    return item.type === 'text'
      ? typeof item.text === 'string'
      : item.type === 'image'
      ? 'image' in item
      : item.type === 'file' && 'file' in item;
  })
    ? result
    : undefined;
}

function questionRequest(definition: AnyToolDefinition, input: unknown): ToolInteractionRequest {
  return {
    kind: 'question',
    toolName: definition.name,
    input,
    summary: 'Answer the model’s questions',
    detail: JSON.stringify(input),
    presentation: { questions: (input as { questions: unknown }).questions },
  };
}

async function questionAnswer(definition: AnyToolDefinition, input: unknown, context: ToolContext): Promise<string> {
  if (definition.name !== 'ask_user') return '';
  if (!context.interact) throw new Error('Direct question interaction capability is unavailable');
  const decision = await context.interact(questionRequest(definition, input));
  return decision.kind === 'answer' ? decision.answer : ASK_USER_NO_ANSWER_RESULT;
}

function adaptTool(definition: AnyToolDefinition, options: SourceToolOptions, owners: Set<NestedApprovalOwner>): Tool {
  const tool: Tool = {
    spec: sourceToolSpec(definition),
    parallelSafe:
      typeof definition.parallelSafe === 'function'
        ? (input, context) =>
            invalidInput(input) === undefined &&
            (definition.parallelSafe as (p: unknown, c: unknown) => boolean | Promise<boolean>)(
              input,
              invocationFor(context, options.sessionId),
            )
        : definition.parallelSafe,
    parse: (raw) => parseInput(definition, raw, options.offered),
    approval: (input, context) =>
      invalidInput(input) !== undefined
        ? Promise.resolve({ kind: 'none' })
        : approvalFor(definition, input, context, options),
    async execute(input, context) {
      context.signal.throwIfAborted();
      const diagnostic = invalidInput(input);
      if (diagnostic !== undefined)
        return { output: diagnostic, isError: true, display: displayFor(definition, input, diagnostic, randomUUID()) };
      const rejection = await options.checkInterceptors?.(definition.name, input);
      if (rejection) return { output: rejection, isError: true };
      const answer = await questionAnswer(definition, input, context);
      context.signal.throwIfAborted();
      // A chosen session grant is applied by legacy's own grant executor; a plain allow means one execution
      // only, including the separate Docker capability.
      const grant = context.approvalGrant;
      let escapeCwd: string | undefined;
      if (shellEscape(definition.name, input, options)) {
        escapeCwd = shellEscapeCwds.get(input);
        shellEscapeCwds.delete(input);
        if (
          grant !== 'unsandboxed-once' ||
          escapeCwd === undefined ||
          escapeCwd !== options.shellEscapeCwd?.() ||
          dockerApproval(definition.name, input, options)
        ) {
          return {
            output: 'An explicit outside-sandbox grant for the current working directory is required.',
            isError: true,
          };
        }
      } else if (grant) {
        const access = { sessionId: options.sessionId, sessionAccess: options.sessionAccess };
        applyApprovalGrant(access, { answer: grant, toolName: definition.name, rawArguments: input });
      } else if (dockerApprovalRequired(definition.name, input, context, options)) {
        const command = (input as { command: string }).command;
        options.sessionAccess.grantDocker(command, context.app.workspace.root, 'once');
      }
      const callId = `direct:${randomUUID()}`;
      const invocation = {
        ...invocationFor(context, options.sessionId),
        ...(context.interact ? { [SANDBOX_NETWORK_INTERACT]: context.interact } : {}),
        ...(escapeCwd === undefined ? {} : { [APPROVED_SHELL_ESCAPE]: escapeCwd }),
      };
      let result: unknown;
      try {
        result = await withNestedApprovals(definition, context, options, owners, () =>
          withTrimConfig(
            () => options.trimConfig?.() ?? { maxLines: 1_000, maxCharacters: 20_000 },
            () =>
              options.withAnswer(answer, async () => definition.execute(input, invocation, { toolCall: { callId } })),
          ),
        );
      } catch (error) {
        if (context.signal.aborted || isCancellationError(error) || isHarnessInvariantError(error)) throw error;
        return {
          output: `Error: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
          display: displayFor(definition, input, error, callId),
        };
      }
      const execution = getRunCodeExecutionResult(result);
      const output = resultText(result);
      const media = providerOutput(result);
      const explicitError =
        result && typeof result === 'object' && 'isError' in result && typeof result.isError === 'boolean'
          ? result.isError
          : undefined;
      return {
        output,
        isError: explicitError ?? (execution ? execution.script.status === 'failed' : !isSuccessOutput(output)),
        ...(media ? { providerOutput: media } : {}),
        display: displayFor(definition, input, result, callId),
      };
    },
  };
  const parallelSafe = tool.parallelSafe;
  return {
    ...tool,
    parallelSafe:
      typeof parallelSafe === 'function'
        ? (input, context) => options.withWorkspace(() => parallelSafe(input, context))
        : parallelSafe,
    approval: (input, context) => options.withWorkspace(() => tool.approval(input, context)),
    execute: (input, context) => options.withWorkspace(() => tool.execute(input, context)),
  };
}

/** Adapt only the directly offered definitions. run_code already retains the complete wrapped graph. */
export function createSourceToolRegistry(
  definitions: readonly AnyToolDefinition[],
  base: Omit<SourceToolOptions, 'offered'>,
): ToolRegistry & {
  adaptTool(definition: AnyToolDefinition): Tool;
  nativeApproval(name: string, raw: unknown, context: ToolContext): Promise<ApprovalRequirement | undefined>;
  nativeGate(name: string, raw: unknown, context: ToolContext): Promise<string | undefined>;
  dispose(): void;
} {
  const owners = new Set<NestedApprovalOwner>();
  const tools = new Map<string, Tool>();
  const options: SourceToolOptions = { ...base, offered: definitions };
  for (const definition of definitions) {
    if (tools.has(definition.name)) throw new Error(`Duplicate offered tool: ${definition.name}`);
    tools.set(definition.name, adaptTool(definition, options, owners));
  }
  return {
    get: (name) => tools.get(name),
    available: () => [...tools.values()],
    adaptTool(definition) {
      // buildAgentTools already registered the raw policy and interceptors.
      // The wrapped predicate is an interrupt marker, not that policy; replacing
      // the registration with it would make even reads and auto-mode writes ask.
      // Adaptation does not add authority to the fixed base offering. The native
      // request capability owns which of these tools enters its actual registry.
      return adaptTool(definition, options, owners);
    },
    // An external agent's projected call gets this session's decision (approval-bridge.ts); no tool or input
    // that does not parse is no decision, never the `none` an invalid native call gets before execute fails.
    async nativeApproval(name, raw, context) {
      const tool = tools.get(name);
      const input = tool?.parse(raw);
      return tool && invalidInput(input) === undefined ? tool.approval(input, context) : undefined;
    },
    // What the call meets after approval and before it acts, in execute's order: the interceptors (plan mode), then
    // the definition's own gate (a worker's write boundary). A message blocks it; an approved projected call gets it.
    async nativeGate(name, raw, context) {
      const tool = tools.get(name);
      const input = tool?.parse(raw);
      if (!tool || invalidInput(input) !== undefined) return undefined;
      const gate = definitions.find((definition) => definition.name === name)?.executeGate;
      const invocation = invocationFor(context, options.sessionId);
      return options.withWorkspace(
        async () =>
          ((await options.checkInterceptors?.(name, input)) || (await gate?.(input, invocation))) ?? undefined,
      );
    },
    dispose() {
      for (const owner of owners) owner.close();
      owners.clear();
    },
  };
}

// Legacy's session browser runs over the native store; the app adapts only its storage (native-session-browser*.ts).
export { SessionBrowser } from '../session/conversation/session-browser.js';
export type { SessionBrowserContext, SessionBrowserStore } from '../session/conversation/session-browser.js';
export { extractDisplayOutput, INTERRUPTED_SYSTEM_MESSAGE } from '../session/conversation/conversation-replay.js';
export { RESTART_UNOBSERVED_TOOL_RESULT } from '../session/tool-execution-ledger.js';
export type { RestoredState } from '../session/conversation/conversation-replay.js';
