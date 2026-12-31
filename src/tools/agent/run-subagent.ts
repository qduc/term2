import { z } from 'zod';
import type { DirectToolDefinition, FormatCommandMessage } from '../types.js';
import {
  getOutputText,
  normalizeToolArguments,
  createBaseMessage,
  getCallIdFromItem,
  safeJsonParse,
} from '../format-helpers.js';
import type { NestedSubagentResult, SubagentResult, SubagentRunHandle } from '../subagents/types.js';
import { SUBAGENT_RUN_NAME_PATTERN, SubagentRegistryError } from '../subagents/launch-contract.js';
import { isAbortLike, formatSubagentResult } from '../subagents/utils.js';
import { relaxedNumber } from '../utils.js';
import { AGENT_SPEC_TOOL_NAMES } from './agent-spec-tools.js';
import { checkOneShape, withInterpretation, withRunSubagentShapes } from './run-subagent-shape.js';
import { getRunSubagentDescription } from './run-subagent-description.js';

const FOREGROUND_ROLES = ['explorer', 'worker', 'reviewer', 'librarian'] as const;
/** Foreground roles offered beside background: they write no files, so a wait never holds an edit. */
const WAITABLE_ROLES = ['explorer', 'librarian'] as const;
const BACKGROUND_ROLES = ['explorer', 'worker', 'mentor', 'reviewer', 'librarian'] as const;
const ALL_ROLES = ['explorer', 'worker', 'mentor', 'reviewer', 'librarian'] as const;
// What explorer may and may not be asked is stated once, in the description's explorer bullet.
const SUBAGENT_TASK_DESCRIPTION = 'The delegated unit: one objective, ownership boundary and done condition.';
const AGENT_SPEC_TOOLS_DESCRIPTION = 'Tools to give it; default: read-only workspace tools.';
const AGENT_SPEC_DESCRIPTION = 'A custom agent instead of role and task.';

export const agentSpecSchema = z
  .object({
    goal: z.string(),
    context: z.record(z.string(), z.unknown()).optional(),
    tools: z.array(z.enum(AGENT_SPEC_TOOL_NAMES)).readonly().optional().describe(AGENT_SPEC_TOOLS_DESCRIPTION),
    permissions: z
      .object({
        tools: z.array(z.enum(AGENT_SPEC_TOOL_NAMES)).readonly().optional(),
        filesystem: z
          .object({ read: z.array(z.string()).optional(), write: z.array(z.string()).optional() })
          .optional(),
        network: z.object({ hosts: z.array(z.string()).optional() }).optional(),
        agents: z.object({ create: z.boolean().optional(), maxDepth: z.number().optional() }).optional(),
      })
      .optional(),
    constraints: z.array(z.string()).optional(),
    doneWhen: z.string().optional(),
    model: z
      .union([z.enum(['efficient', 'balanced', 'capable']), z.object({ provider: z.string(), model: z.string() })])
      .optional(),
    budget: z
      .object({
        maxTurns: z.number().int().positive().optional().describe('Default 200.'),
        maxTokens: z.number().int().positive().optional().describe('Output-token cap per response.'),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * The agent spec the model is shown. `permissions.tools` only narrows `tools`, which the
 * model writes itself, so it is left out, and the arrays drop `.readonly()`, which renders
 * as a `readOnly` annotation. Validation still uses the full {@link agentSpecSchema}.
 */
const presentedAgentSpecField = agentSpecSchema
  .extend({
    tools: z.array(z.enum(AGENT_SPEC_TOOL_NAMES)).optional().describe(AGENT_SPEC_TOOLS_DESCRIPTION),
    permissions: agentSpecSchema.shape.permissions.unwrap().omit({ tools: true }).optional(),
  })
  .optional()
  .describe(AGENT_SPEC_DESCRIPTION);

/** Input contract for the injected launcher; runtime resolution stays host-side. */
type AgentSpec = z.infer<typeof agentSpecSchema>;

const backgroundFields = {
  name: z.string().regex(SUBAGENT_RUN_NAME_PATTERN).optional().describe('Background run alias.'),
  continue_run_id: z
    .string()
    .optional()
    .describe('Continue a completed background run by runId (not workers or writable runs).'),
  check_in: z
    .object({
      enabled: z.boolean().optional().describe('Default true.'),
      interval_seconds: relaxedNumber.int().positive().optional(),
    })
    .optional()
    .describe('Background check-in settings.'),
};

// Creating the worktree first, and not re-rooting this session, is stated once, in the tool description.
const worktreeField = {
  worktree: z.string().optional().describe('Existing git worktree (basename or branch) to pin a writable child into.'),
};

const runSubagentSchema = z
  .object({
    execution: z
      .enum(['foreground', 'background'])
      .describe('"foreground" returns the result in this turn; "background" returns a running handle immediately.'),
    role: z.enum(ALL_ROLES).optional().describe('Preset role; omit with agent_spec.'),
    task: z.string().optional().describe(SUBAGENT_TASK_DESCRIPTION),
    agent_spec: agentSpecSchema.optional().describe(AGENT_SPEC_DESCRIPTION),
    ...worktreeField,
    ...backgroundFields,
  })
  .strict()
  .superRefine(checkOneShape);

export type ForegroundRunSubagentParams = {
  role?: (typeof FOREGROUND_ROLES)[number] | 'agent';
  task?: string;
  agent_spec?: AgentSpec;
  worktree?: string;
  /** Offered only with an external executor; absent means native. */
  executor?: 'native' | ExternalExecutorId;
};
/** The external agents `run_subagent` can offer as `executor`; with only Antigravity, its description is unchanged. */
export type ExternalExecutorId = 'antigravity' | 'claude';
const EXECUTOR_PARTS: Readonly<Record<ExternalExecutorId, string>> = {
  antigravity: '"antigravity" runs explorer, reviewer or worker (background only) on Google Antigravity',
  claude: '"claude" runs explorer, reviewer or worker (background only, pinned worktree) on Claude Code',
};
const executorDescription = (offered: readonly ExternalExecutorId[]): string =>
  `${offered.map((id) => EXECUTOR_PARTS[id]).join('; ')}; default "native".`;
export type RunSubagentParams =
  | ({ execution: 'foreground' } & ForegroundRunSubagentParams & {
        name?: string;
        continue_run_id?: string;
        check_in?: { enabled?: boolean; interval_seconds?: number };
      })
  | {
      execution: 'background';
      role?: (typeof BACKGROUND_ROLES)[number] | 'agent';
      task?: string;
      agent_spec?: AgentSpec;
      executor?: 'native' | ExternalExecutorId;
      name?: string;
      continue_run_id?: string;
      worktree?: string;
      check_in?: { enabled?: boolean; interval_seconds?: number };
    };

export type RunSubagentToolCallbacks = {
  delegateFirst?: boolean;
  runSubagent?: (
    params: ForegroundRunSubagentParams,
    context?: unknown,
    details?: unknown,
  ) => Promise<NestedSubagentResult>;
  runSubagentAsync?: (
    params: {
      role?: (typeof BACKGROUND_ROLES)[number] | 'agent';
      task?: string;
      agent_spec?: AgentSpec;
      name?: string;
      continue_run_id?: string;
      worktree?: string;
      executor?: 'native' | ExternalExecutorId;
    },
    context?: unknown,
    details?: unknown,
  ) => Promise<SubagentRunHandle>;
  configureCheckIn?: (
    target: { kind: 'shell' | 'subagent'; id: string },
    options: { enabled?: boolean; intervalMs?: number },
  ) => void;
  /** External executors this session offers; absent or empty leaves the schema and description unchanged. */
  externalExecutors?: readonly ExternalExecutorId[];
};

function createRunSubagentSchema(
  { runSubagent, runSubagentAsync, externalExecutors }: RunSubagentToolCallbacks,
  agentSpecField: z.ZodTypeAny = runSubagentSchema.shape.agent_spec,
) {
  // Offered only with an enabled external executor, so a session without one sees exactly the native schema.
  const executorField: Record<string, z.ZodTypeAny> =
    runSubagent && externalExecutors?.length
      ? {
          executor: z
            .enum(['native', ...externalExecutors])
            .optional()
            .describe(executorDescription(externalExecutors)),
        }
      : {};
  if (runSubagentAsync) {
    return z
      .object({
        execution: z.enum(['foreground', 'background']).describe('"foreground" (explorer, librarian) or "background".'),
        role: z.enum(BACKGROUND_ROLES).optional().describe('Preset role.'),
        task: z.string().optional().describe(SUBAGENT_TASK_DESCRIPTION),
        agent_spec: agentSpecField,
        ...worktreeField,
        ...backgroundFields,
        ...executorField,
      })
      .strict()
      .superRefine(checkOneShape);
  }

  if (runSubagent && !runSubagentAsync) {
    return z
      .object({
        execution: z.literal('foreground').describe('Only foreground execution is available in this session.'),
        role: z.enum(FOREGROUND_ROLES).optional().describe('Preset role.'),
        task: z.string().optional().describe(SUBAGENT_TASK_DESCRIPTION),
        agent_spec: agentSpecField,
        ...worktreeField,
        ...executorField,
      })
      .strict()
      .superRefine(checkOneShape);
  }

  return runSubagentSchema;
}

const MAX_PREVIEW_LENGTH = 300;

function truncatePreview(text: unknown): string {
  if (typeof text !== 'string') {
    return '';
  }

  const firstParagraph =
    text
      .split(/\n\s*\n/)[0]
      ?.replace(/\s+/g, ' ')
      .trim() || '';
  if (!firstParagraph) {
    return '';
  }

  if (firstParagraph.length <= MAX_PREVIEW_LENGTH) {
    return firstParagraph;
  }

  return `${firstParagraph.slice(0, MAX_PREVIEW_LENGTH - 3)}...`;
}

const formatRunSubagentCommandMessage: FormatCommandMessage = (item, index, toolCallArgumentsById) => {
  const callId = getCallIdFromItem(item);
  const fallbackArgs = callId && toolCallArgumentsById.has(callId) ? toolCallArgumentsById.get(callId) : null;
  const normalizedArgs = item?.rawItem?.arguments ?? item?.arguments;
  const args = normalizeToolArguments(normalizedArgs) ?? normalizeToolArguments(fallbackArgs) ?? {};

  const role = args?.role ?? 'subagent';
  const rawOutput = getOutputText(item);
  const execution = args?.execution;
  const parsed = safeJsonParse(rawOutput) as {
    status?: SubagentResult['status'] | 'running';
    runId?: string;
    name?: string;
    finalText?: string;
    filesChanged?: SubagentResult['filesChanged'];
    toolsUsed?: SubagentResult['toolsUsed'];
    error?: string | { code?: string; message?: string };
  } | null;

  const taskPreview = truncatePreview(args?.task);
  let command = taskPreview
    ? `run_subagent [${execution === 'background' ? `background:${role}` : role}] ${taskPreview}`
    : `run_subagent [${execution === 'background' ? `background:${role}` : role}]`;
  let output = rawOutput || 'No response';
  let success = true;

  if (execution === 'background') {
    const launched = parsed?.status === 'running' && typeof parsed.runId === 'string';
    success = launched;
    if (launched) {
      command += ` — runId: ${parsed.runId}`;
      if (parsed.name) command += ` — name: ${parsed.name}`;
    } else {
      command += ' — failed';
      output =
        typeof parsed?.error === 'string'
          ? parsed.error
          : parsed?.error?.message ?? rawOutput ?? 'Background subagent launch failed';
    }
    return [
      createBaseMessage(item, index, 0, false, {
        command,
        output,
        success,
        toolName: 'run_subagent',
        toolArgs: args,
      }),
    ];
  }

  if (parsed) {
    success = parsed.status === 'completed';
    const toolsUsed = parsed.toolsUsed ?? [];
    const filesChanged = parsed.filesChanged ?? [];
    const toolsSummary =
      toolsUsed.length > 0 ? `Tools: ${toolsUsed.map((t) => `${t.toolName}(${t.count})`).join(', ')}` : '';
    const filesSummary = filesChanged.length > 0 ? `Files changed: ${filesChanged.join(', ')}` : '';

    const outputPreview = truncatePreview(parsed.finalText || parsed.error || 'No output');
    const parts = [outputPreview];
    if (toolsSummary) parts.push(toolsSummary);
    if (filesSummary) parts.push(filesSummary);
    output = parts.filter(Boolean).join('\n');

    if (parsed.status === 'cancelled') {
      command = taskPreview
        ? `run_subagent [${role}] ${taskPreview} — cancelled`
        : `run_subagent [${role}] — cancelled`;
    } else if (parsed.error) {
      command = taskPreview ? `run_subagent [${role}] ${taskPreview} — failed` : `run_subagent [${role}] — failed`;
    }
  } else if (rawOutput?.includes('Status: failed')) {
    success = false;
    command = taskPreview ? `run_subagent [${role}] ${taskPreview} — failed` : `run_subagent [${role}] — failed`;
  } else if (rawOutput?.includes('Status: cancelled')) {
    success = false;
    command = taskPreview ? `run_subagent [${role}] ${taskPreview} — cancelled` : `run_subagent [${role}] — cancelled`;
  }

  return [
    createBaseMessage(item, index, 0, false, {
      command,
      output,
      success,
      toolName: 'run_subagent',
      toolArgs: args,
    }),
  ];
};

function formatBackgroundHandle(handle: SubagentRunHandle): string {
  const output: Record<string, string> = { runId: handle.runId, status: handle.status };
  if (handle.name) output.name = handle.name;
  output.hint =
    'Background run launched — do NOT call get_subagent_result now. Say what you are waiting for and end your turn; the completion notification will inline the full result.';
  return JSON.stringify(output);
}

function failedForegroundResult(role: string, error: unknown): string {
  return formatSubagentResult({
    agentId: 'error',
    role,
    status: 'failed',
    finalText: '',
    filesChanged: [],
    toolsUsed: [],
    error: error instanceof Error ? error.message : String(error),
  });
}

export function createRunSubagentToolDefinition(
  callbacks:
    | RunSubagentToolCallbacks
    | ((params: ForegroundRunSubagentParams, context?: unknown, details?: unknown) => Promise<NestedSubagentResult>),
): DirectToolDefinition<'run_subagent'> {
  // Keep the factory's direct-test call shape temporarily compatible. The
  // model-facing schema always requires execution; only legacy direct callers
  // bypass schema normalization and take this foreground fallback.
  const legacyForegroundOnly = typeof callbacks === 'function';
  const resolvedCallbacks: RunSubagentToolCallbacks = legacyForegroundOnly ? { runSubagent: callbacks } : callbacks;
  // The model is shown a compact agent spec; the canonical schema keeps the full one
  // and first rewrites recoverable mixed shapes.
  const parameters = createRunSubagentSchema(resolvedCallbacks, presentedAgentSpecField);
  const shapes = withRunSubagentShapes(createRunSubagentSchema(resolvedCallbacks));

  return {
    name: 'run_subagent',
    description: getRunSubagentDescription(
      Boolean(resolvedCallbacks.runSubagentAsync),
      resolvedCallbacks.runSubagent ? resolvedCallbacks.externalExecutors : undefined,
      resolvedCallbacks.delegateFirst,
    ),
    parameters,
    canonicalParameters: shapes.schema,
    parallelSafe: (params: unknown) => {
      const candidate = shapes.resolve(params).params as Partial<RunSubagentParams>;
      return candidate.execution === 'foreground' && (candidate.role === 'explorer' || candidate.role === 'librarian');
    },
    needsApproval: () => false,
    execute: async (rawParams: unknown, context, details) => {
      const resolved = shapes.resolve(rawParams);
      const launch = { started: false };
      const output = await executeRunSubagent(resolved.params as RunSubagentParams, context, details, launch);
      // The line describes a launch; a refused or failed launch says nothing about how the call was read.
      return resolved.interpretation && launch.started ? withInterpretation(output, resolved.interpretation) : output;
    },
    formatCommandMessage: formatRunSubagentCommandMessage,
  };

  async function executeRunSubagent(
    params: RunSubagentParams,
    context: unknown,
    details: unknown,
    launch: { started: boolean },
  ): Promise<string> {
    // The external launcher refuses what its agent cannot run (a foreground worker, an unsupported role) with the reason.
    const external = params.executor !== undefined && params.executor !== 'native' ? params.executor : undefined;
    // Beside background, foreground is offered only to roles that cannot write files (an external read-only role).
    if (
      !external &&
      resolvedCallbacks.runSubagentAsync &&
      params.execution === 'foreground' &&
      (params.agent_spec || !WAITABLE_ROLES.includes(params.role as (typeof WAITABLE_ROLES)[number]))
    ) {
      return JSON.stringify({
        status: 'failed',
        error: {
          code: 'foreground_unavailable',
          message: 'Foreground execution is available only for explorer and librarian; use execution: "background".',
        },
      });
    }
    if (params.execution === 'foreground' || (legacyForegroundOnly && params.execution === undefined)) {
      if (params.name != null || params.continue_run_id != null) {
        return failedForegroundResult(
          params.role ?? 'agent',
          'Background-only inputs name and continue_run_id cannot be used with execution: "foreground".',
        );
      }
      if (!resolvedCallbacks.runSubagent) {
        return failedForegroundResult(params.role ?? 'agent', 'Foreground execution is unavailable in this session.');
      }
      if (!params.agent_spec && !FOREGROUND_ROLES.includes(params.role as (typeof FOREGROUND_ROLES)[number])) {
        return failedForegroundResult(
          params.role ?? 'agent',
          `Role "${params.role}" is unavailable for foreground execution.`,
        );
      }
      try {
        const result = await resolvedCallbacks.runSubagent(
          {
            role: params.agent_spec ? 'agent' : (params.role as (typeof FOREGROUND_ROLES)[number]),
            task: params.agent_spec?.goal ?? params.task,
            ...(params.agent_spec ? { agent_spec: params.agent_spec } : {}),
            ...(params.worktree ? { worktree: params.worktree } : {}),
            ...(params.executor ? { executor: params.executor } : {}),
          },
          context,
          details,
        );
        launch.started = true;
        // The user moved the live child to the background; its completion arrives as a notification.
        if (result.status === 'running')
          return formatBackgroundHandle({
            runId: result.agentId,
            role: result.role,
            status: 'running',
            task: params.task ?? '',
          });
        return formatSubagentResult(result as SubagentResult);
      } catch (error: unknown) {
        if (isAbortLike(error instanceof Error ? error.message : undefined, error)) {
          throw error;
        }
        return failedForegroundResult(params.role ?? 'agent', error);
      }
    }

    if (!resolvedCallbacks.runSubagentAsync) {
      return JSON.stringify({
        status: 'failed',
        error: { code: 'background_unavailable', message: 'Background execution is unavailable in this session.' },
      });
    }
    try {
      const handle = await resolvedCallbacks.runSubagentAsync(
        {
          role: params.agent_spec ? 'agent' : params.role,
          task: params.agent_spec?.goal ?? params.task,
          ...(params.agent_spec ? { agent_spec: params.agent_spec } : {}),
          name: params.name ?? undefined,
          continue_run_id: params.continue_run_id ?? undefined,
          ...(params.worktree ? { worktree: params.worktree } : {}),
          ...(params.executor ? { executor: params.executor } : {}),
        },
        context,
        details,
      );
      launch.started = true;
      if (params.check_in !== undefined && resolvedCallbacks.configureCheckIn) {
        resolvedCallbacks.configureCheckIn(
          { kind: 'subagent', id: handle.runId },
          {
            enabled: params.check_in.enabled,
            intervalMs:
              params.check_in.interval_seconds !== undefined ? params.check_in.interval_seconds * 1000 : undefined,
          },
        );
      }
      return formatBackgroundHandle(handle);
    } catch (error: unknown) {
      if (isAbortLike(error instanceof Error ? error.message : undefined, error)) {
        throw error;
      }
      if (error instanceof SubagentRegistryError) {
        return JSON.stringify({ status: 'failed', error: { code: error.code, message: error.message } });
      }
      return JSON.stringify({
        status: 'failed',
        error: { code: 'execution_failed', message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}
