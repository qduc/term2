/** Context planning and pure replay projection. This is not a Session or a writer. */
import { z } from 'zod';
import { proposalSchema, decisionSchema, reportSchema } from './completion-verification/contracts.js';
import { directRolloverFactSchema, type DirectRolloverFact } from './rollover.js';
import { directSessionRotationSchema, type DirectSessionRotationFact } from './session-rotation.js';
import type { Fact } from './facts.js';
import type { Item, ItemId } from '../model/index.js';
import type { DirectQueueRecord } from './queue-types.js';
import { isDirectHumanOrigin } from './origin.js';
import { planDirectTiming } from './time-gap.js';
import {
  renderDurableGoalContext,
  MAX_GOAL_FIELD_LENGTH,
  reduceDirectGoal,
  type DirectGoalFact,
  type DirectGoalState,
} from './goals/goal.js';
import { type DirectGoalReminderFact } from './goals/goal-stop.js';
import { DIRECT_MEMORY_GUIDANCE_MARKER } from './prompts/memory-prompt-marker.js';
import {
  reduceDirectVerification,
  directVerificationLimitsSchema,
  type DirectVerificationFact,
  type DirectVerificationAttempt,
} from './goals/goal-verification.js';
import {
  planDirectPersonalMemory,
  directPersonalMemoryItem,
  reduceDirectMemory,
  type DirectMemoryCapability,
  type DirectMemoryFact,
  type DirectMemoryState,
} from './memory.js';
import {
  assistantFeatureEnabled,
  STATUS_LINE_GUIDANCE,
  statusLineEnabled,
  type AssistantInstructions,
} from '../shared/contracts/assistant-instructions.js';

export type DirectContextFact =
  | DirectGoalFact
  | DirectGoalReminderFact
  | DirectVerificationFact
  | DirectMemoryFact
  | DirectRolloverFact
  | DirectSessionRotationFact
  | { readonly type: 'images_omitted'; readonly model: string }
  | DirectEffortUpdatesRejectedFact;

/** Recorded when the marker-carrying request is refused, before its single retry, whatever the retry's outcome. */
export type DirectEffortUpdatesRejectedFact = { readonly type: 'effort_updates_rejected' };
export type DirectContextState = {
  readonly goal: DirectGoalState;
  /** Latest admitted human receipt, retained across provider-context rotation. */
  readonly latestHumanInputAt?: string;
  readonly memory: DirectMemoryState;
  readonly verification: readonly DirectVerificationAttempt[];
  readonly goalReminders: readonly DirectGoalReminderFact[];
  /** An endpoint refused a request carrying a cache-preserving effort change: no more markers this session. */
  readonly effortUpdatesRejected: boolean;
};

/** Fresh projection only; the owning Session folds accepted facts over it on open. */
export function initialDirectContextState(): DirectContextState {
  return {
    goal: { generation: 0, proposalMade: false },
    memory: { automaticRecorded: false, automaticStopped: false },
    verification: [],
    goalReminders: [],
    effortUpdatesRejected: false,
  };
}

const goalField = z.string().trim().min(1).max(MAX_GOAL_FIELD_LENGTH);
const goalSchema = z.object({
  id: z.string().min(1),
  outcome: goalField,
  successCriteria: goalField.optional(),
  status: z.enum(['active', 'achieved', 'abandoned']),
});
const identifier = z.string().min(1);
const receiptSchema = z.object({
  scope: z.literal('project'),
  id: identifier,
  quote: z.string(),
  sourceSessionId: identifier,
  undo: z.string(),
});
const contextFactSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('images_omitted'), model: identifier }),
  z.object({ type: z.literal('effort_updates_rejected') }),
  directRolloverFactSchema,
  directSessionRotationSchema,
  z.object({
    type: z.literal('goal_changed'),
    goal: goalSchema.optional(),
    source: z.enum(['user', 'launcher', 'proposal', 'goal_check']),
  }),
  z.object({ type: z.literal('goal_proposed'), goal: goalSchema }),
  z.object({
    type: z.literal('goal_stop_reminded'),
    turnId: identifier,
    afterItemCount: z.number().int().nonnegative(),
    reason: z.enum(['missing_check', 'incomplete_check', 'not_achieved']),
  }),
  z.object({
    type: z.literal('completion_verification_started'),
    attemptId: identifier,
    goalGeneration: z.number().int().nonnegative(),
    proposal: proposalSchema,
    limits: directVerificationLimitsSchema.optional(),
    deadline: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal('completion_verification_decided'), attemptId: identifier, decision: decisionSchema }),
  z.object({ type: z.literal('completion_verification_reported'), attemptId: identifier, report: reportSchema }),
  z.object({
    type: z.literal('completion_verification_ended'),
    attemptId: identifier,
    outcome: z.enum(['complete', 'repair', 'blocked']),
    reason: z.string(),
  }),
  z.object({ type: z.literal('memory_global_snapshot'), snapshot: z.string() }),
  z.object({ type: z.literal('memory_personal_snapshot'), admissionId: identifier, snapshot: z.string() }),
  z.object({ type: z.literal('automatic_memory_started'), admissionId: identifier }),
  z.object({
    type: z.literal('automatic_memory_finished'),
    admissionId: identifier,
    receipt: receiptSchema.optional(),
  }),
  z.object({ type: z.literal('automatic_memory_disabled'), admissionId: identifier, reason: z.string() }),
]);

/** Log decoder extension; malformed known context facts throw rather than disappear. */
export function parseDirectContextFact(raw: unknown): DirectContextFact {
  return contextFactSchema.parse(raw);
}

/** Recognize only the vocabulary, then use parseDirectContextFact for validation. */
const contextFactTypes = new Set<string>(contextFactSchema.options.map((schema) => schema.shape.type.value));
export function isDirectContextFactType(type: string): boolean {
  return contextFactTypes.has(type);
}

/**
 * Session calls this on a candidate batch before append and installs it only
 * after append succeeds. A rejected transition cannot mutate the live view.
 * Only accepted human input resets reminders; automatic input and retries retain them.
 */
export function reduceDirectContext(
  state: DirectContextState,
  fact: Fact | DirectContextFact,
  queueRecords: readonly DirectQueueRecord[] = [],
): DirectContextState {
  switch (fact.type) {
    case 'turn_started':
    case 'queue_steered': {
      if (!startsDirectHumanWindow(fact, queueRecords)) return state;
      const input: readonly Item[] =
        fact.type === 'turn_started'
          ? fact.input
          : fact.messageIds.flatMap((id) => {
              const record = queueRecords.find((record) => record.messageId === id);
              return record
                ? [
                    {
                      type: 'user_message' as const,
                      id: id as ItemId,
                      content: record.content,
                    },
                  ]
                : [];
            });
      return {
        ...state,
        goalReminders: [],
        latestHumanInputAt: planDirectTiming(state.latestHumanInputAt, queueRecords, input).latestHumanInputAt,
      };
    }
    case 'images_omitted':
      return state;
    case 'effort_updates_rejected':
      return { ...state, effortUpdatesRejected: true };
    case 'goal_changed':
    case 'goal_proposed':
      return { ...state, goal: reduceDirectGoal(state.goal, fact) };
    case 'goal_stop_reminded':
      return { ...state, goalReminders: [...state.goalReminders, fact] };
    case 'completion_verification_started':
    case 'completion_verification_decided':
    case 'completion_verification_reported':
    case 'completion_verification_ended':
      return { ...state, verification: reduceDirectVerification(state.verification, fact) };
    case 'memory_global_snapshot':
    case 'memory_personal_snapshot':
    case 'automatic_memory_started':
    case 'automatic_memory_finished':
    case 'automatic_memory_disabled':
      return { ...state, memory: reduceDirectMemory(state.memory, fact) };
    default:
      return state;
  }
}

/**
 * Build the request-local instructions and goal snapshot in the same step.
 * Memory context is already planned/snapshotted; accept memory.facts first.
 * Refresh this at each actual model request, not only at turn admission.
 */
export function planDirectInstructions(
  base: string,
  state: DirectContextState,
  memory?: DirectMemoryCapability,
  assistantInstructions?: AssistantInstructions,
): { readonly instructions: string; readonly requestGoal: DirectGoalState } {
  const goal = { ...state.goal, ...(state.goal.goal ? { goal: { ...state.goal.goal } } : {}) };
  const custom = assistantInstructions?.kind === 'custom';
  const suffix =
    memory && assistantFeatureEnabled(assistantInstructions, 'memory')
      ? [memory.guidance, memory.globalContext].filter(Boolean).join('\n\n')
      : '';
  if (custom) {
    // The user's text replaces the base prompt literally; only the features they kept add their fragments after it.
    const withMemory = assistantInstructions.text + (suffix ? `\n\n${suffix}` : '');
    return {
      instructions:
        assistantFeatureEnabled(assistantInstructions, 'goals') && goalEverSet(goal)
          ? withMemory + renderDurableGoalContext(goal.goal)
          : withMemory,
      requestGoal: goal,
    };
  }
  // Source built a description-only marker because it cannot know this Session's
  // accepted snapshot. Substitute the one real guidance/context here; do not
  // append it again or read a second snapshot.
  const instructions = base.includes(DIRECT_MEMORY_GUIDANCE_MARKER)
    ? base.replace(DIRECT_MEMORY_GUIDANCE_MARKER, () => suffix)
    : base + (suffix ? `\n\n${suffix}` : '');
  const explained = statusLineEnabled(assistantInstructions)
    ? [instructions, STATUS_LINE_GUIDANCE].filter(Boolean).join('\n\n')
    : instructions;
  return {
    // A session that never had a goal carries neither goal_check nor its notice.
    instructions:
      assistantFeatureEnabled(assistantInstructions, 'goals') && goalEverSet(goal)
        ? explained + renderDurableGoalContext(goal.goal)
        : explained,
    requestGoal: goal,
  };
}

/**
 * Whether this session has had a goal at any point. One predicate decides both
 * the goal notice and `goal_check` visibility, so a request never carries one
 * without the other. It stays true after a goal is cleared: history may then
 * hold `goal_check` calls, and the notice says why they no longer apply.
 */
export function goalEverSet(state: Pick<DirectGoalState, 'generation' | 'goal'>): boolean {
  return state.goal !== undefined || state.generation > 0;
}

/**
 * Plan changed personal context at real human admission, never for steering,
 * goal reminders, queued system notices or replay. Commit facts atomically with
 * the unchanged raw input before provider activity, and use modelInput only in
 * the model history. Rebuild the notice from the accepted fact when reopening.
 */
export function planDirectHumanContext(deps: {
  readonly state: DirectContextState;
  readonly memory: DirectMemoryCapability;
  readonly admissionId: string;
  readonly input: readonly Item[];
}): { readonly facts: readonly DirectMemoryFact[]; readonly modelInput: readonly Item[] } {
  const personal = planDirectPersonalMemory(deps.state.memory, deps.memory, deps.admissionId);
  return {
    facts: [...deps.memory.facts, ...(personal ? [personal] : [])],
    modelInput: personal ? [directPersonalMemoryItem(personal), ...deps.input] : deps.input,
  };
}

/**
 * Whether an accepted fact is the person speaking: a foreground turn or a steered message that came from a human
 * origin. Goal windows and the web sidebar's order both read this, so they cannot disagree about who spoke.
 * Automatic input (rollover seeds, `term2 control`, agent and relayed Discord messages, background notices) is
 * excluded; an edit-and-retry is the person acting, so unlike a goal window it counts.
 */
export function isHumanMessageFact(
  fact: Fact | DirectContextFact,
  queueRecords: readonly DirectQueueRecord[] = [],
): boolean {
  if (fact.type === 'turn_started')
    return !fact.maintenance && !fact.silent && fact.display !== false && isDirectHumanOrigin(fact.submission?.origin);
  return fact.type === 'queue_steered' && startsDirectHumanWindow(fact, queueRecords);
}

/** Classify a goal-window boundary from accepted origin evidence, not model notice text. */
export function startsDirectHumanWindow(
  fact: Fact | DirectContextFact,
  queueRecords: readonly DirectQueueRecord[] = [],
): boolean {
  if (fact.type === 'turn_started')
    return !fact.maintenance && !fact.retryContext && !fact.silent && isDirectHumanOrigin(fact.submission?.origin);
  if (fact.type !== 'queue_steered') return false;
  return fact.messageIds.some((id) => {
    const record = queueRecords.find((record) => record.messageId === id);
    return !!record && isDirectHumanOrigin(record.request.origin);
  });
}
