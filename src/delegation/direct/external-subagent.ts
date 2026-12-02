/**
 * An external agent runs a Term2 role (docs/plans/subagents/acp-external-agents.md §4.5, §4.6): the direct launcher's
 * half of an external launch. It owns what is Term2's rather than the agent's: a continuation's
 * task and agent session, a worker's pinned worktree and plan-mode refusal, and the native decisions its projected
 * requests get. A worker's are its own native tools' (built here as a native background worker's are, never run),
 * so an external worker is asked, refused and allowed exactly where a native worker would be; a read-only role's are the
 * session's tools'. The executor (external/external-launch.ts) builds the run itself.
 */
import { resolveActiveEnforcement } from '../../config/profiles/active-profile.js';
import { ToolApprovalPolicyRegistry } from '../../session/approval/tool-approval-policy-registry.js';
import type { ExecutionContext } from '../../tools/execution-context.js';
import type { ToolContext, Workspace } from '../../tools/index.js';
import type { ISessionContextService, ILoggingService, ISettingsService } from '../../shared/service-interfaces.js';
import type { ExternalExecutor, ExternalLaunchInput } from '../external/external-launch.js';
import type { NativeApproval } from '../external/approval-bridge.js';
import { loadRoleDefinition, resolveSubagentSearchViaShell } from '../subagents/role-loader.js';
import type { ISubagentClient } from '../subagents/subagent-client-types.js';
import { SubagentToolFactory, SubagentToolPolicy } from '../subagents/tool-policy.js';
import type { SubagentDefinition } from '../subagents/types.js';
import { SUBAGENT_ROLES } from '../../tools/subagents/types.js';
import { isExternalAgentEntry } from '../../config/settings/model-selection.js';
import type { SubagentRolePoolSelector } from '../subagents/subagent-role-pool-selector.js';
import { deriveAuthorizedWorktreeScope, pinWorkerWorktree } from '../subagents/worker-worktree.js';
import type { AnyToolDefinition, ToolRegistry } from '../../tools/types.js';
import { checkoutChanges, customisationWarning, snapshotCheckout } from './checkout-changes.js';
import { backgroundReport, type ExecutionEvidence, type Launch } from './subagent-callbacks.js';
import type { PriorSession } from './subagent-sessions.js';

/** A source tool registry, as app/source-tools.ts builds it: the native decision and gate for a call. */
export type DecidingRegistry = {
  nativeApproval(name: string, input: unknown, context: ToolContext): Promise<NativeApproval | undefined>;
  nativeGate(name: string, input: unknown, context: ToolContext): Promise<string | undefined>;
  dispose(): void;
};

export type ExternalSubagentDeps = {
  readonly settings: ISettingsService;
  readonly logger: ILoggingService;
  readonly sessionContext: ISessionContextService;
  readonly workspace: Workspace;
  readonly executionContext: ExecutionContext;
  readonly readOnly: boolean;
  readonly shellWithheld?: boolean;
  readonly external: ExternalExecutor;
  readonly current: () => ToolContext;
  /** The session tools' own decision and gate for a call: a read-only role's. */
  readonly sessionDecisions?: () => Pick<DecidingRegistry, 'nativeApproval' | 'nativeGate'>;
  readonly createExecutionContext: (root: string) => ExecutionContext;
  readonly createRegistry: (
    definitions: ToolRegistry,
    binding: { executionContext: ExecutionContext; policies: ToolApprovalPolicyRegistry },
  ) => DecidingRegistry;
  readonly advisoryClient?: ISubagentClient;
  /** Keeps a worker's native tools until the surface is disposed. */
  readonly retain: (registry: DecidingRegistry, policies: ToolApprovalPolicyRegistry) => void;
};

/**
 * A role's tier pool draw (design §4.5, D4). An external agent's entry is offered only when its executor may take this
 * spawn (`routable`: enabled, the role, the mode, no quota cool-down, contained), so whenever it cannot, the pool
 * falls back to its native entries, or the role's own model. A drawn external entry keeps its provider
 * (`isPooledExternal`); the caller then passes it to `prepareExternalSubagent` as `pooled`.
 */
export async function drawFromPool(
  deps: {
    readonly pool: SubagentRolePoolSelector;
    readonly external: ExternalExecutor;
    readonly executionContext: ExecutionContext;
    readonly workspace: Workspace;
  },
  params: Launch,
  mode: 'foreground' | 'background',
  loaded: SubagentDefinition,
): Promise<SubagentDefinition> {
  const role = SUBAGENT_ROLES.find((candidate) => candidate === params.role);
  if (!role) return loaded;
  const providers = params.executor === 'native' ? [] : deps.pool.externalProviders(role);
  if (!providers.length) return deps.pool.resolveForSpawn(role, loaded);
  const remote = deps.executionContext.isRemote();
  const ready = await Promise.all(
    providers.map(async (provider) => {
      const getCwd = async () => {
        if (provider !== 'claude' || role !== 'worker') return deps.executionContext.getCwd();
        if (!params.worktree) return undefined;
        const pin = await pinWorkerWorktree({
          name: params.worktree,
          role,
          homeRoot: deps.workspace.root,
          isRemote: remote,
          authorizedPath: params.authorizedWorktreePath,
        });
        return pin.ok ? pin.worktreePath : undefined;
      };
      return (await deps.external.routable(provider, { role, mode, remote, getCwd })) ? provider : undefined;
    }),
  );
  return deps.pool.resolveForSpawn(
    role,
    loaded,
    (entry) => isExternalAgentEntry(entry) && ready.includes(entry.provider),
  );
}

export { isExternalAgentEntry as isPooledExternal };

export async function prepareExternalSubagent(
  deps: ExternalSubagentDeps,
  params: Launch,
  mode: 'foreground' | 'background',
  prior: PriorSession<SubagentDefinition> | undefined,
) {
  const { pooled } = params;
  const { settings } = deps;
  const context = deps.current();
  const remote = deps.executionContext.isRemote();
  const role = params.role ?? 'agent';
  const writer = role === 'worker';
  // A continuation stays on the agent it ran on, whatever the call names.
  const explicit = params.executor !== 'native' ? params.executor : undefined;
  const selected = prior?.external?.agentId ?? explicit ?? pooled?.provider;
  const executor = selected === 'claude' ? 'claude' : 'antigravity';
  if (writer && (deps.readOnly || resolveActiveEnforcement(settings).denials.has('filesystem-mutation')))
    throw new Error('This session cannot delegate writes');
  let root = deps.executionContext.getCwd();
  let executionContext = deps.executionContext;
  let resume: ExternalLaunchInput['resume'];
  let failure: string | undefined;
  let worktreePath: string | undefined;
  if (params.continue_run_id) {
    if (!prior?.external)
      throw new Error(`Run ${params.continue_run_id} did not run on an external agent; continue it without executor.`);
    if (params.worktree) throw new Error('A continued run keeps its own workspace; omit worktree.');
    resume = { runId: params.continue_run_id, externalSessionId: prior.external.externalSessionId };
    // The agent's session remembers its workspace; the continuation runs where the run ran (a worker's worktree).
    const priorRoot = context.app.subagents?.get(params.continue_run_id)?.workspace?.root;
    if (writer && executor === 'claude') {
      const scope = deriveAuthorizedWorktreeScope({ homeRoot: deps.workspace.root, isRemote: remote });
      if (!priorRoot || !Object.values(scope.authorizedPaths ?? {}).includes(priorRoot))
        throw new Error('The Claude worker’s pinned worktree is unavailable; start a new run with worktree.');
      worktreePath = priorRoot;
    }
    root = priorRoot ?? root;
  } else if (params.worktree) {
    const pinned = await pinWorkerWorktree({
      name: params.worktree,
      role,
      homeRoot: deps.workspace.root,
      isRemote: remote,
      authorizedPath: params.authorizedWorktreePath,
    });
    if (!pinned.ok) failure = pinned.error;
    else {
      ({ worktreePath, executionContext } = pinned);
      root = pinned.worktreePath;
    }
  }
  if (root !== executionContext.getCwd()) executionContext = deps.createExecutionContext(root);
  // Built on the first request, so a launch refused below leaves no native tools behind.
  const local = writer && !remote;
  let decider: Pick<DecidingRegistry, 'nativeApproval' | 'nativeGate'> | undefined;
  const decide = () =>
    (decider ??= local ? workerDecider(deps, executor, params.task ?? '', executionContext) : deps.sessionDecisions!());
  const evidence: { -readonly [K in keyof ExecutionEvidence]: ExecutionEvidence[K] } = {
    filesChanged: [],
    toolCounts: new Map(),
    ...(worktreePath ? { worktreePath } : {}),
  };
  const scansCheckout = writer && !failure && (executor !== 'claude' || (mode === 'background' && worktreePath));
  const baseline = scansCheckout ? await snapshotCheckout(root, executor) : undefined;
  const report =
    mode === 'background'
      ? async (result: Parameters<NonNullable<ExternalLaunchInput['report']>>[0]) => {
          // The agent's calls are not Term2 tool executions; its accepted starts are the run's own counts. A worker's
          // changed files are what its run changed in the checkout, shell edits included.
          for (const { toolName, count } of result.toolUseCounts ?? []) evidence.toolCounts.set(toolName, count);
          if (baseline) {
            const changes = checkoutChanges(baseline, await snapshotCheckout(root, executor), executor);
            evidence.filesChanged = changes.filesChanged;
            // Not reverted: the parent decides; the sandbox guards only the top-level roots (§5 residual risk 11).
            const warning = customisationWarning(
              executor === 'claude' ? 'Claude Code' : 'Antigravity',
              changes.customisation,
            );
            if (warning) evidence.warning = warning;
          }
          return backgroundReport(role, evidence)(result);
        }
      : undefined;
  const prepared = await deps.external.prepare({
    executor,
    launch: params,
    mode,
    workspace: Object.freeze({ ...deps.workspace, root }),
    ...(worktreePath ? { pinnedWorktree: worktreePath } : {}),
    remote,
    ...(local || deps.sessionDecisions
      ? {
          native: (name: string, input: unknown) => decide().nativeApproval(name, input, context),
          gate: (name: string, input: unknown) => decide().nativeGate(name, input, context),
        }
      : {}),
    ...(resume ? { resume } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(report ? { report } : {}),
    ...(pooled ? { pooled: { model: pooled.model, reasoningEffort: pooled.reasoningEffort } } : {}),
  });
  evidence.maxTurns = prepared.definition.maxTurns;
  return { ...prepared, evidence: evidence as ExecutionEvidence };
}

/**
 * A native background worker's own tools for `executionContext`, built as the native launcher builds them and never
 * run: their approval is the external worker's native decision, their pre-execution checks its gate. The editing
 * tools are the search/replace and create pair its requests project onto (a patch-editing model would get
 * apply_patch instead), so the definition carries the executor's model.
 */
function workerDecider(
  deps: ExternalSubagentDeps,
  executor: NonNullable<ExternalLaunchInput['executor']>,
  task: string,
  executionContext: ExecutionContext,
): DecidingRegistry {
  const { settings, logger } = deps;
  let definition: SubagentDefinition = {
    ...loadRoleDefinition('worker', settings),
    provider: executor,
    model: settings.get(`externalAgents.${executor}.defaultModel`),
  };
  if (deps.shellWithheld && definition.canRunShell) definition = { ...definition, canRunShell: false };
  const policies = new ToolApprovalPolicyRegistry();
  const toolPolicy = new SubagentToolPolicy({
    settings,
    logger,
    sessionContextService: deps.sessionContext,
    executionContext,
    ...(deps.advisoryClient ? { agentClient: deps.advisoryClient } : {}),
  });
  const factory = new SubagentToolFactory({
    settings,
    logger,
    executionContext,
    toolPolicy,
    readOnly: false,
    readSession: deps.readOnly,
  });
  // Background: a background child's tools never ask on their own (legacy execution-runner).
  const offered: AnyToolDefinition[] = factory.buildToolDefinitions(
    definition,
    [],
    task,
    resolveSubagentSearchViaShell(settings, definition.canRunShell),
    false,
  );
  const wrapped = factory.buildAgentTools(offered, {
    providerId: definition.provider,
    approvalPolicyRegistry: policies,
  });
  const registry = deps.createRegistry(wrapped, { executionContext, policies });
  deps.retain(registry, policies);
  return registry;
}
