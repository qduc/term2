/** App composition over source definitions, concrete approval owners and native tool capabilities. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTrimConfig } from '../shared/utils/output/output-trim.js';
import { normalizeToolInput, runToolInputDiagnostics } from '../tools/tool-invoke.js';
import { isCancellationError, isHarnessInvariantError } from '../shared/lib/harness-invariant-error.js';
import { modelToolJsonSchema } from '../shared/lib/model-tool-json-schema.js';
import {
  applyExecutionApprovalGrant,
  consumeShellEscape,
  prepareShellEscape,
  buildQuestionInteractionRequest,
  evaluateToolApproval,
  type ToolApprovalDecisionOptions,
} from '../session/approval/tool-approval-policy-registry.js';
import { NestedApprovalOwner, type NestedApprovalSnapshot } from '../session/approval/nested-approval-owner.js';
import { SANDBOX_NETWORK_INTERACT } from '../tools/shell/sandbox/sandbox-network-approval.js';
import { APPROVED_SHELL_ESCAPE } from '../tools/system/shell.js';
import { DOCKER_HOST_CONTROL_APPROVE_ANSWERS, supportsFolderSessionRead } from '../tools/conversation.js';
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

type SourceToolOptions = ToolApprovalDecisionOptions & {
  readonly withWorkspace: <T>(operation: () => T) => T;
  readonly trimConfig?: () => { maxCharacters: number; maxLines: number };
  readonly checkInterceptors?: (name: string, input: unknown) => Promise<string | null>;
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
  if (snapshot.escape)
    return {
      kind: 'approval' as const,
      toolName: snapshot.toolName,
      input: snapshot.preparedArguments,
      sourceCallId: snapshot.nestedCallId,
      ...snapshot.escape,
      grants: ['unsandboxed-once'],
      risk: 'high' as const,
    };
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
  const owner = new NestedApprovalOwner(options.sessionId, (name, input) => {
    const request = prepareShellEscape(name, input, options);
    if (request?.kind !== 'ask') return request;
    return {
      ...request,
      grant(answer) {
        const cwd = consumeShellEscape(name, input, answer, options);
        if (cwd === undefined) throw new Error('Outside-sandbox approval no longer matches this command.');
        return { [APPROVED_SHELL_ESCAPE]: cwd };
      },
    };
  });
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

async function questionAnswer(definition: AnyToolDefinition, input: unknown, context: ToolContext): Promise<string> {
  if (definition.name !== 'ask_user') return '';
  if (!context.interact) throw new Error('Direct question interaction capability is unavailable');
  const decision = await context.interact(buildQuestionInteractionRequest(definition, input));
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
        : evaluateToolApproval(definition, input, context, invocationFor(context, options.sessionId), options),
    async execute(input, context) {
      context.signal.throwIfAborted();
      const diagnostic = invalidInput(input);
      if (diagnostic !== undefined)
        return { output: diagnostic, isError: true, display: displayFor(definition, input, diagnostic, randomUUID()) };
      const rejection = await options.checkInterceptors?.(definition.name, input);
      if (rejection) return { output: rejection, isError: true };
      const answer = await questionAnswer(definition, input, context);
      context.signal.throwIfAborted();
      const grantResult = applyExecutionApprovalGrant(definition, input, context, options);
      if (!grantResult.ok) return { output: grantResult.error, isError: true };
      const escapeCwd = grantResult.escapeCwd;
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

// The canonical session browser runs over the native store; the app adapts only its storage (native-session-browser*.ts).
export { SessionBrowser } from '../session/browser/session-browser.js';
export type {
  BrowsableConversation,
  SessionBrowserContext,
  SessionBrowserStore,
} from '../session/browser/session-browser.js';
