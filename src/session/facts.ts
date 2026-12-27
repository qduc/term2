/**
 * The durable vocabulary of a conversation log. Native facts, not source
 * LogEvents; nothing here goes through `SessionFact`, the reducer or the store.
 *
 * Request notices are stored separately from `input`, which remains the user's
 * own content and is replayed without decorations.
 */

import type {
  TurnId,
  TurnCompactionEvent,
  ExecutionId,
  InteractionDecision,
  InteractionRequest,
  InteractionRequestId,
} from '../engine/index.js';
import type { DirectBackgroundFact } from './background/background-types.js';
import type { DirectQueueFact } from './queue-types.js';
import type { DirectContextFact } from './context.js';
import type { DirectNotificationFact } from './notices/notifications.js';
import type { DirectCommandFact } from './commands/command-types.js';
import type { BudgetDecision } from '../engine/types.js';
import type { ModelRequestCost, RunBudgetEvent, RunBudgetSnapshot } from './guards/recovery-budget.js';
import type { StopReason } from '../model/index.js';
import type { ToolResult } from '../tools/index.js';
import type { DirectBinding, DirectOrigin } from './facade-types.js';
import type { Item, ModelError, ModelRef, ReasoningEffort, Usage } from '../model/index.js';
import type { AssistantInstructions } from '../shared/contracts/assistant-instructions.js';
import type { ToolToggleKey } from '../config/tool-toggles.js';

export const LOG_FORMAT_VERSION = 2;

export type SessionStartedFact = {
  readonly type: 'session_started';
  readonly id: string;
  readonly workspace: string;
  /** Full authorized identity; legacy direct path-only records require a current local grant. */
  readonly workspaceIdentity?: import('../tools/index.js').Workspace;
  readonly forkedFrom?: string;
  /** Fingerprint of an edited-fork request. Its child id is keyed by source and operation. */
  readonly editDigest?: string;
  /** Source direct Session, retained on a newly created rollover successor. */
  readonly rolloverFrom?: string;
  readonly model: ModelRef;
  readonly reasoning?: ReasoningEffort;
  readonly profile: { readonly id: string; readonly version: string; readonly digest: string };
  readonly appVersion: string;
  /** Immutable client binding, validated by the store before writable open. */
  readonly binding?: DirectBinding;
  /** Missing on legacy roots means inherited Term2 instructions. */
  readonly assistantInstructions?: AssistantInstructions;
  /** Sparse per-session overrides accepted with the chat; later configuration can edit them. */
  readonly initialToolToggles?: Readonly<Partial<Record<ToolToggleKey, boolean>>>;
};

/** Submission correlation is in the same durable line as turn admission. */
export type SubmissionMetadata = {
  readonly clientRequestId: string;
  /** ID of the submitted user item in turn_started.input. */
  readonly messageId: string;
  readonly origin?: DirectOrigin;
};

export type TurnOutcomeName = 'completed' | 'cancelled' | 'failed' | 'interrupted';

/** Observed engine lifecycle with its real owning turn, using the sole log's seq/at.
 * Request references are evidence, not additional usage or transcript edits. */
export type DirectCompactionFact = TurnCompactionEvent & { readonly turnId: TurnId };

export type DirectTurnFact =
  | DirectCompactionFact
  | {
      readonly type: 'budget_opened';
      readonly requestId: InteractionRequestId;
      readonly turnId: TurnId;
      readonly evidence: RunBudgetEvent;
      readonly snapshot: RunBudgetSnapshot;
    }
  | {
      readonly type: 'budget_closed';
      readonly requestId: InteractionRequestId;
      readonly turnId: TurnId;
      readonly decision: BudgetDecision;
      readonly source: 'user' | 'parent' | 'system';
    }
  | { readonly type: 'budget_observed'; readonly turnId: TurnId; readonly evidence: RunBudgetEvent }
  | {
      readonly type: 'turn_started';
      /** Suppress derived display only; admission and provider replay are unchanged. */
      readonly display?: false;
      /** Actual command-owned auxiliary invocation, not a human or background-notice admission. */
      readonly maintenance?: { readonly kind: 'compaction'; readonly commandId: string };
      readonly requestConfiguration?: import('./request-configuration.js').RequestConfiguration;
      /** Resolved request-only notice for retry; input remains the user's raw content. */
      readonly requestNotice?: string;
      /** Notice retained in provider history while the submitted payload remains unchanged. */
      readonly persistentNotice?: string;
      /** Native background planning input is durable provider context, never a displayed human admission. */
      readonly silent?: true;
      /** A command continuation reuses retained human context; it is not a new admission. */
      readonly retryContext?: {
        readonly sourceTurnId: TurnId;
        readonly throughItemId: import('../model/index.js').ItemId;
      };
      readonly turnId: TurnId;
      readonly input: readonly Item[];
      readonly submission?: SubmissionMetadata;
    }
  /** Written but not fsynced. Replay turns unsuperseded deltas into an assistant message. */
  | {
      readonly type: 'text_delta';
      readonly turnId: TurnId;
      readonly delta: string;
      readonly modelStep?: number;
      /** The model step's partial text was withdrawn before a retry (legacy run-loop rollback). */
      readonly withdrawn?: true;
    }
  | {
      readonly type: 'item';
      readonly display?: false;
      readonly turnId: TurnId;
      readonly item: Item;
      readonly executionId?: ExecutionId;
      readonly modelStep?: number;
    }
  | {
      readonly type: 'tool_started';
      readonly turnId: TurnId;
      readonly executionId: ExecutionId;
      readonly parentExecutionId?: ExecutionId;
      readonly callId: string;
      readonly toolName: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'tool_finished';
      readonly turnId: TurnId;
      readonly executionId: ExecutionId;
      readonly result: ToolResult;
    }
  | {
      readonly type: 'interaction_opened';
      readonly turnId: TurnId;
      readonly request: InteractionRequest;
      /** The arbiter's review before the request opened; `approved` means a policy close follows at once. */
      readonly review?: import('../shared/contracts/approval-review.js').ApprovalReviewResult;
    }
  | {
      readonly type: 'interaction_closed';
      readonly turnId: TurnId;
      readonly requestId: InteractionRequestId;
      readonly resolution: InteractionDecision | { readonly kind: 'cancelled' | 'interrupted' };
      readonly resolutionSource?: 'user' | 'policy' | 'system';
      readonly automaticApproval?: boolean;
    }
  | {
      readonly type: 'usage';
      readonly turnId: TurnId;
      readonly usage: Usage;
      readonly modelStep?: number;
      readonly speed?: { readonly tps: number; readonly approximate: boolean };
    }
  | {
      readonly type: 'turn_ended';
      readonly turnId: TurnId;
      /** Read-side public projection only. Never serialized in the version-2 log. */
      readonly finalWindow?: import('./final.js').DirectFinalWindow;
      readonly outcome: TurnOutcomeName;
      readonly error?: ModelError;
      readonly terminalCause?:
        | 'goal_check_unresolved'
        | 'completion_verification_blocked'
        | 'budget_exhausted'
        | 'approval_refusal_limit';
      readonly notice?: string;
    }
  | {
      readonly type: 'model_response_completed';
      readonly turnId: TurnId;
      readonly modelStep: number;
      readonly stopReason: StopReason;
      readonly continuation?: unknown;
      readonly providerMetadata?: Readonly<Record<string, unknown>>;
      readonly costUsd?: number | string;
    };

/** One JSONL line. */
export type FactLine = {
  readonly v: typeof LOG_FORMAT_VERSION;
  readonly seq: number;
  readonly at: string;
  readonly fact: Fact;
};

/** Provider transcript edits do not retract physical execution audit facts. */
export type DirectHistoryFact = {
  readonly type: 'history_replaced';
  /** Provider-only replacement: leave the independently observed public transcript intact. */
  readonly retainTranscript?: true;
  readonly turnId?: TurnId;
  readonly reason: 'compaction' | 'retry_turn' | 'retry_tool' | 'rewind';
  /** Edited user identity for the public transcript projection. */
  readonly editedMessageId?: import('../model/index.js').ItemId;
  /** Public ownership of the edited admission; not an already-open engine turn. */
  readonly editedTurnId?: TurnId;
  /** The prior root turn whose outcome this retry supersedes. Absent on historical edits. */
  readonly supersededTurnId?: TurnId;
  /** Exact engine attempt whose replacement was accepted; old/other edits may omit it. */
  readonly compactionId?: string;
  readonly history: readonly Item[];
  /** Size-estimate holds in older logs. Accepted, not used. */
  readonly rearmAtEstimatedTokens?: number;
  readonly rearmAtRenderedTokens?: number;
  readonly checkpointReceipts?: readonly string[];
};

/** Physical accounting is independent of transcript edits and includes nested/summary/failed requests. */
export type DirectRequestCostFact = {
  readonly type: 'request_cost_recorded';
  readonly turnId: TurnId;
  readonly rootTurnId: TurnId;
  readonly parentTurnId?: TurnId;
  readonly record: ModelRequestCost;
};

/** Child audit is isolated from the foreground transcript, but uses the same writer. */
export type DirectBranchFact =
  | {
      readonly type: 'branch_started';
      readonly parentTurnId?: TurnId;
      readonly rootTurnId?: TurnId;
      readonly branchId: string;
      readonly taskId: string;
      readonly turnId: TurnId;
      readonly input: readonly Item[];
    }
  | {
      readonly type: 'branch_event';
      readonly branchId: string;
      readonly fact:
        | Exclude<DirectTurnFact, { readonly type: 'turn_started' | 'interaction_opened' | 'interaction_closed' }>
        | (DirectHistoryFact & { readonly turnId: TurnId });
    };

/**
 * An external agent's own session behind a branch, recorded once it exists. Replay keeps the latest one per task so
 * a later continuation can resume the agent's conversation after a restart; it projects no history.
 */
export type DirectExternalSessionFact = {
  readonly type: 'branch_external_session';
  readonly branchId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly externalSessionId: string;
  readonly agentVersion: string;
  /** Set on a fork's copy: the fork keeps the record but not the right to continue the source's session. */
  readonly copied?: true;
};

export type Fact =
  | SessionStartedFact
  | {
      readonly type: 'transcript_message';
      readonly turnId?: TurnId;
      readonly message: Omit<import('./facade-types.js').DirectMessage, 'turnId'>;
    }
  | DirectTurnFact
  | DirectHistoryFact
  | DirectBranchFact
  | DirectExternalSessionFact
  | DirectRequestCostFact
  | DirectCommandFact
  | import('./configuration.js').DirectConfigurationFact
  | DirectNotificationFact
  | DirectQueueFact
  | DirectBackgroundFact
  | DirectContextFact;

/** Narrow native vocabulary without interpreting authority or restoring live work. */
export function isDirectTaskFact(fact: Fact): fact is DirectBackgroundFact {
  return fact.type.startsWith('task_');
}
export function isDirectQueueFact(fact: Fact): fact is DirectQueueFact {
  return fact.type.startsWith('queue_');
}
