/** Bind context leaves to the owning Session's synchronous acceptance boundary. */
import type { TurnId } from '../engine/index.js';
import type { Item, ItemId, ModelRequest } from '../model/index.js';
import type { Tool, ToolRegistry } from '../tools/index.js';
import type { Fact, FactLine } from './facts.js';
import {
  goalEverSet,
  planDirectInstructions,
  startsDirectHumanWindow,
  planDirectHumanContext,
  type DirectContextState,
  type DirectContextFact,
} from './context.js';
import { createDirectGoalCheckTool } from './goals/goal.js';
import { createDirectGoalStopPolicy, type DirectGoalHistoryItem } from './goals/goal-stop.js';
import { createDirectGoalVerifier } from './goals/goal-verification.js';
import type { DirectMemoryCapability, DirectAutomaticMemoryNotice } from './memory.js';
import type { createDirectHooks, DirectHookAcceptedMetadata } from './hooks.js';
import { createDirectRolloverTool, type DirectRolloverRequestOutcome } from './rollover.js';
import { alignTurnEffort } from './effort-timeline.js';
import type { DirectBackgroundTasks } from './background/background.js';
import { assistantFeatureEnabled, type AssistantInstructions } from '../shared/contracts/assistant-instructions.js';

const GOAL_TOOLS: ReadonlySet<string> = new Set(['propose_goal', 'goal_check']);

export type DirectContextPort = {
  readonly sessionId: string;
  /** Live read-only physical identity; sessionId remains the original logical owner. */
  readonly backingSessionId: string;
  read(): DirectContextState;
  /** Generation CAS and candidate reduction occur before the sole writer append. */
  commit(expectedGeneration: number, facts: readonly DirectContextFact[]): boolean;
  readonly tasks: DirectBackgroundTasks;
  configureTaskCheckIn(
    target: string,
    policy: import('./background/background-check-ins.js').DirectBackgroundCheckInPolicy,
  ): ReturnType<import('./background/background-check-ins.js').DirectBackgroundCheckIns['configure']>;
};
export type DirectContextCapabilities = {
  readonly promptRefresh?: import('./prompts/prompt-refresh.js').PromptRefresh;
  readonly memory?: DirectMemoryCapability;
  /** Effective group switch can hide native memory without replacing its session lifetime. */
  readonly memoryEnabled?: boolean;
  readonly assistantInstructions?: AssistantInstructions;
  readonly hooks?: ReturnType<typeof createDirectHooks>;
  readonly verification?: Pick<Parameters<typeof createDirectGoalVerifier>[0], 'operations' | 'limits'>;
  readonly verificationEnabled?: () => boolean;
  readonly unattended?: boolean;
  /** Effective source settings, re-read for each advisory tick. */
  readonly backgroundCheckIns?: () => import('./background/background-check-ins.js').DirectBackgroundCheckInSettings;
  /** Source assembly names before native slots; refreshed on configuration. */
  readonly nativeToolSlots?: {
    readonly beforeMemory: readonly string[];
    readonly beforeRollover: readonly string[];
    readonly beforeGoal: readonly string[];
    readonly sessions: boolean;
  };
  /** Rollover milestone reminders for this session's root turns; a successor session gets fresh ones. */
  readonly contextMilestones?: import('../engine/index.js').TurnDeps['contextMilestones'];
  readonly warn?: import('../engine/index.js').TurnDeps['warn'];
  /** Model-facing rollover availability is distinct from native rollover control. */
  readonly modelRollover?: boolean;
  /** Freehand: the status notice rides the milestone hook, so that hook must run even without rollover. */
  readonly statusLine?: boolean;
  readonly automaticMemory?: (input: {
    readonly admissionId: string;
    readonly text: string;
    readonly images?: readonly unknown[];
  }) => Promise<DirectAutomaticMemoryNotice | undefined>;
};
export type DirectContextFactory = (port: DirectContextPort) => DirectContextCapabilities;

/** Small binding, not an engine or a writer: every write passes back to Session. */
export function bindDirectCapabilities(options: {
  readonly sessionId: string;
  readonly read: () => DirectContextState;
  readonly facts: () => readonly Fact[];
  readonly commit: (expectedGeneration: number, facts: readonly DirectContextFact[], turnId?: TurnId) => boolean;
  readonly validTurn: (turnId: TurnId) => boolean;
  readonly baseTools?: ToolRegistry;
  readonly capabilities?: DirectContextCapabilities;
  readonly canRollover?: () => boolean;
  readonly requestRollover?: (
    turnId: TurnId,
    request: import('./commands/command-types.js').DirectRolloverRequest,
  ) => DirectRolloverRequestOutcome;
}) {
  let capabilities = options.capabilities ?? {};
  let baseTools = options.baseTools;
  let hookWork = Promise.resolve();
  let ready: Promise<void> | undefined;
  const hook = (operation: () => Promise<void>): void => {
    hookWork = hookWork.then(operation).catch(() => {});
  };
  const ensureStarted = async (): Promise<void> => {
    ready ??= Promise.resolve()
      .then(() => capabilities.hooks?.start())
      .then(() => {})
      .catch(() => {});
    await ready;
  };
  const write = (turnId: TurnId, generation: number, facts: readonly DirectContextFact[]): boolean =>
    options.validTurn(turnId) && options.commit(generation, facts, turnId);
  const activeMemory = () => (capabilities.memoryEnabled === false ? undefined : capabilities.memory);

  const planRequest = (request: ModelRequest, turnId?: TurnId) => {
    const memory = activeMemory();
    const { instructions, requestGoal } = planDirectInstructions(
      request.instructions,
      options.read(),
      memory,
      capabilities.assistantInstructions,
    );
    const bound: Tool[] = [...(memory?.tools ?? [])];
    // Absent until this session first has a goal, then stable across every later
    // change, including clearing; execution rejects an inactive goal.
    if (assistantFeatureEnabled(capabilities.assistantInstructions, 'goals') && goalEverSet(requestGoal))
      bound.push(createDirectGoalCheckTool({ requestGoal, readGoal: () => options.read().goal }));
    if (
      capabilities.modelRollover !== false &&
      assistantFeatureEnabled(capabilities.assistantInstructions, 'rollover') &&
      options.canRollover?.()
    )
      bound.push(
        createDirectRolloverTool((request) =>
          turnId && options.requestRollover
            ? options.requestRollover(turnId, request)
            : { ok: false, status: 'rollover_blocked', error: 'No live root owns this request.' },
        ),
      );
    const overrides = new Map(bound.map((tool) => [tool.spec.name, tool]));
    // Replace source declarations with Session-owned tools, never their legacy callbacks.
    const specs = request.tools.filter(
      (tool) => !['goal_check', 'propose_goal', 'session_rollover'].includes(tool.name) && !overrides.has(tool.name),
    );
    const tools: ToolRegistry = {
      get: (name) =>
        overrides.get(name) ??
        (['goal_check', 'propose_goal', 'session_rollover'].includes(name) ? undefined : baseTools?.get(name)),
      available: (ctx) => [
        ...(baseTools?.available(ctx) ?? []).filter(
          (tool) =>
            !overrides.has(tool.spec.name) &&
            !['goal_check', 'propose_goal', 'session_rollover'].includes(tool.spec.name),
        ),
        ...bound,
      ],
    };
    const ordered = [...specs];
    const slots = capabilities.nativeToolSlots;
    if (slots) {
      const memory = bound.filter(
        (tool) => !['goal_check', 'propose_goal', 'session_rollover'].includes(tool.spec.name),
      );
      const insertAfter = (names: readonly string[], additions: readonly Tool[]) => {
        const prior = new Set(names);
        const at = ordered.reduce((at, tool, index) => (prior.has(tool.name) ? index + 1 : at), 0);
        ordered.splice(at, 0, ...additions.map((tool) => tool.spec));
      };
      insertAfter(slots.beforeMemory, memory);
      const memoryNames = memory.map((tool) => tool.spec.name);
      const rollover = overrides.get('session_rollover');
      if (rollover) insertAfter([...slots.beforeRollover, ...memoryNames], [rollover]);
    } else ordered.push(...bound.filter((tool) => !GOAL_TOOLS.has(tool.spec.name)).map((tool) => tool.spec));
    // Goal tools go last. goal_check first appears mid-session, when a goal is first set; appending it
    // leaves every earlier tool definition byte-identical, so the provider's cached tool prefix survives.
    ordered.push(...bound.filter((tool) => GOAL_TOOLS.has(tool.spec.name)).map((tool) => tool.spec));
    const input = capabilities.promptRefresh?.project(request.input) ?? request.input;
    return { request: { ...request, input, instructions, tools: ordered }, tools };
  };

  return {
    /** Swap model-bound tools/verifier only; retain the single hooks/memory lifetime. */
    replace(nextTools: ToolRegistry | undefined, next: DirectContextCapabilities) {
      baseTools = nextTools;
      capabilities = next;
    },
    previewRequest: (request: ModelRequest) => planRequest(request).request,
    async prepareRequest(request: ModelRequest, input: { turnId: TurnId; modelStep: number; signal: AbortSignal }) {
      await ensureStarted();
      input.signal.throwIfAborted();
      if (!options.validTurn(input.turnId)) throw new Error('Stale Session request');
      return planRequest(alignTurnEffort(request, options.facts(), input.turnId), input.turnId);
    },
    async normalStop(input: { turnId: TurnId; signal: AbortSignal }) {
      input.signal.throwIfAborted();
      if (!assistantFeatureEnabled(capabilities.assistantInstructions, 'goals')) return { action: 'stop' as const };
      const verify = capabilities.verification
        ? createDirectGoalVerifier({
            sessionId: options.sessionId,
            readAttempts: () => options.read().verification,
            commit: (generation, facts) => write(input.turnId, generation, facts),
            ...capabilities.verification,
          })
        : undefined;
      const policy = createDirectGoalStopPolicy({
        readGoal: () => options.read().goal,
        commitGoal: (generation, facts) => write(input.turnId, generation, facts),
        commitReminder: (fact) => write(input.turnId, options.read().goal.generation, [fact]),
        verificationEnabled: capabilities.verificationEnabled ?? (() => false),
        verify,
      });
      const goal = options.read().goal;
      return policy(
        {
          turnId: input.turnId,
          history: directAcceptedGoalWindow(options.facts()),
          reminders: options.read().goalReminders,
          goalToolAvailable: goal.goal?.status === 'active',
        },
        input.signal,
      );
    },
    humanPlan(admissionId: string, input: readonly Item[]) {
      if (!assistantFeatureEnabled(capabilities.assistantInstructions, 'memory'))
        return { facts: [], modelInput: input };
      const memory = activeMemory();
      if (!memory) return { facts: [], modelInput: input };
      // Global facts are accepted once, not re-admitted on every human input.
      return planDirectHumanContext({
        state: options.read(),
        admissionId,
        input,
        memory: {
          ...memory,
          facts: options.read().memory.globalSnapshot === undefined ? memory.facts : [],
        },
      });
    },
    memoryFacts: () =>
      !assistantFeatureEnabled(capabilities.assistantInstructions, 'memory')
        ? []
        : options.read().memory.globalSnapshot === undefined
        ? activeMemory()?.facts ?? []
        : [],
    get finalizeHuman() {
      return capabilities.memoryEnabled !== false &&
        assistantFeatureEnabled(capabilities.assistantInstructions, 'memory')
        ? capabilities.automaticMemory
        : undefined;
    },
    accepted(line: FactLine) {
      const fact = line.fact;
      const refresh = capabilities.assistantInstructions?.kind === 'custom' ? undefined : capabilities.promptRefresh;
      if (fact.type === 'turn_started' && startsDirectHumanWindow(fact) && fact.input[0])
        refresh?.admit(fact.input[0].id);
      if (fact.type === 'history_replaced' && refresh) {
        // Editing an older turn and retrying a tool can both cut off a later refresh.
        if (fact.editedMessageId) refresh.admit(fact.editedMessageId);
        refresh.rebase(fact.history, fact.reason === 'compaction' || !!fact.editedMessageId);
      }
      if (!capabilities.hooks) return;
      const metadata: DirectHookAcceptedMetadata =
        fact.type === 'interaction_closed'
          ? {
              resolutionSource: fact.resolutionSource ?? 'system',
              automaticApproval: fact.automaticApproval,
            }
          : {};
      hook(async () => {
        await ensureStarted();
        await capabilities.hooks!.accepted(line, metadata);
      });
    },
    status(...args: Parameters<NonNullable<DirectContextCapabilities['hooks']>['status']>) {
      if (capabilities.hooks)
        hook(async () => {
          await ensureStarted();
          await capabilities.hooks!.status(...args);
        });
    },
    async close(failed: boolean) {
      await hookWork;
      if (ready) await ready.catch(() => {});
      await capabilities.hooks?.end(failed ? 'fatal_error' : 'normal');
    },
  };
}

/** Accepted human-window evidence is independent of compacted provider history. */
function directAcceptedGoalWindow(facts: readonly Fact[]): readonly DirectGoalHistoryItem[] {
  let window: DirectGoalHistoryItem[] = [];
  let turnId: TurnId | undefined;
  let stepOffset = 0;
  const partials = new Map<number, { text: string; completed: boolean }>();
  const admissions = new Map<string, import('./queue-types.js').DirectQueueRecord>();
  for (const fact of facts) {
    if (fact.type === 'history_replaced' && fact.editedMessageId) {
      // The previous goal window belongs to a later, now discarded admission.
      window = [];
      partials.clear();
    }
    if (fact.type === 'queue_submitted') admissions.set(fact.record.messageId, fact.record);
    if (fact.type === 'turn_started' || fact.type === 'queue_steered') {
      const human = startsDirectHumanWindow(fact, [...admissions.values()]);
      // An automatic steer is provider context, not a new goal or model-step boundary.
      if (fact.type === 'queue_steered' && !human) continue;
      if (fact.type === 'turn_started' && fact.retryContext) {
        if (fact.retryContext.sourceTurnId !== turnId) throw new Error('Retry goal window has no accepted source turn');
        const through = window.findIndex(({ item }) => item.id === fact.retryContext!.throughItemId);
        window = through < 0 ? [] : window.slice(0, through + 1);
        // Physical modelStep numbering restarts on a new Turn. Goal evidence
        // must not treat the retried step as the old step's parallel calls.
        stepOffset = Math.max(-1, ...window.map(({ modelStep }) => modelStep)) + 1;
      } else if (fact.type === 'turn_started' && !human) {
        stepOffset = Math.max(-1, ...window.map(({ modelStep }) => modelStep)) + 1;
        // A delivered result invalidates an earlier check, not the human-window budgets.
        window.push(...fact.input.map((item) => ({ item, modelStep: stepOffset })));
      } else {
        window = [];
        stepOffset = 0;
      }
      turnId = fact.turnId;
      partials.clear();
    } else if (fact.type === 'item' && fact.turnId === turnId) {
      const modelStep = stepOffset + (fact.modelStep ?? 0);
      if (fact.item.type === 'assistant_message') partials.set(modelStep, { text: '', completed: true });
      window.push({ item: fact.item, modelStep });
    } else if (fact.type === 'text_delta' && fact.turnId === turnId) {
      const step = stepOffset + (fact.modelStep ?? 0);
      const previous = partials.get(step) ?? { text: '', completed: false };
      partials.set(step, { ...previous, text: previous.text + fact.delta });
    } else if (fact.type === 'model_response_completed' && fact.turnId === turnId) {
      const partial = partials.get(stepOffset + fact.modelStep);
      if (partial?.text && !partial.completed)
        window.push({
          modelStep: stepOffset + fact.modelStep,
          item: {
            type: 'assistant_message',
            id: `${turnId}-model-${fact.modelStep}-partial` as ItemId,
            content: [{ type: 'text', text: partial.text }],
          },
        });
    }
  }
  return window;
}
