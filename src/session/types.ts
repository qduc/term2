import type { Term2ToolAppContext, ToolContextSeed } from '../tools/index.js';
import type { Term2ToolPorts } from './tool-context.js';
/** Direct Session boundary; no engine acceptance tokens reach callers. */
import type { InteractionDecision, InteractionRequestId, TurnDeps, TurnEvent, TurnSpec } from '../engine/index.js';
import type { DirectContextFactory } from './capabilities.js';
import type { DirectContextState } from './context.js';
import type { DirectBackgroundTasks } from './background/background.js';
import type {
  DirectQueueState,
  DirectQueueSubmission,
  DirectQueueCommand,
  DirectQueueMutation,
} from './queue-types.js';
import type { DirectAdmission } from './facade-types.js';
import type { ModelError, ModelRegistry } from '../model/index.js';
import type { Fact, SubmissionMetadata } from './facts.js';
import type { ConversationLog } from './log.js';

export type AnswerResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'failed'; readonly error: ModelError };
export type AnswerProvenance = { readonly source: 'user' | 'policy' | 'system'; readonly automaticApproval?: boolean };
export type Turn = {
  readonly events: AsyncIterable<TurnEvent>;
  cancel(): void;
  answerBudget(
    requestId: InteractionRequestId,
    decision: import('../engine/types.js').BudgetDecision,
    provenance?: AnswerProvenance,
  ): AnswerResult;
  answer(requestId: InteractionRequestId, decision: InteractionDecision, provenance?: AnswerProvenance): AnswerResult;
  /** Stop an approval review so a person decides; stale when nothing is under review. */
  takeOverReview?(requestId: InteractionRequestId): AnswerResult;
};
export type TurnRequest = Omit<TurnSpec, 'turnId' | 'history' | 'newItems'> & {
  readonly input: TurnSpec['newItems'];
  readonly notice?: string;
  /** Actual source profile mode label, supplied by app from resolved profile metadata. */
  readonly modeLabel?: string;
  /** Optional durable facade correlation; committed atomically with turn_started. */
  readonly submission?: SubmissionMetadata;
};
export type StartedConversationTurn = { readonly turnId: import('../engine/index.js').TurnId; readonly turn: Turn };
export type Conversation = {
  readonly id: string;
  run(request: TurnRequest): Turn;
  /** Reserves mutation before awaiting the host's physical/completion barrier. */
  command(
    request: import('./commands/command-types.js').DirectCommandRequest,
    settings: Omit<TurnRequest, 'input' | 'submission'>,
    settleForeground: () => Promise<void>,
  ): Promise<{
    readonly result: import('./commands/command-types.js').DirectCommandResult;
    readonly started?: StartedConversationTurn;
  }>;
  /** Installed future-root settings; fallback is used before the first configure. */
  currentRequest(fallback: Omit<TurnRequest, 'input' | 'submission'>): Omit<TurnRequest, 'input' | 'submission'>;
  cancelCommand(): void;
  drainBackgroundNotifications(
    clientRequestId: string,
    settings: Omit<TurnRequest, 'input' | 'submission'>,
  ): {
    readonly result: import('./notices/notifications.js').DirectNotificationDrainResult;
    readonly started?: StartedConversationTurn;
  };
  configureTaskCheckIn(
    target: string,
    policy: import('./background/background-check-ins.js').DirectBackgroundCheckInPolicy,
  ): ReturnType<import('./background/background-check-ins.js').DirectBackgroundCheckIns['configure']>;
  /** Current accepted root-history/configuration revision; no mutation or receipt allocation. */
  commandRevision(): string;
  rewindTargets(): readonly import('./commands/command-types.js').DirectRewindTarget[];
  submit(
    request: DirectQueueSubmission,
    settings: Omit<TurnRequest, 'input' | 'submission'>,
    expectedSteerTurnId?: import('../engine/index.js').TurnId,
  ): { readonly admission: DirectAdmission; readonly started?: StartedConversationTurn };
  queue(command: DirectQueueCommand): DirectQueueMutation;
  advanceQueue(settings?: Omit<TurnRequest, 'input' | 'submission'>): StartedConversationTurn | undefined;
  answer(requestId: InteractionRequestId, decision: InteractionDecision, provenance?: AnswerProvenance): AnswerResult;
  /** Stop an approval review (root or task) so a person decides. */
  takeOverReview(requestId: InteractionRequestId): AnswerResult;
  answerBudget(
    requestId: InteractionRequestId,
    decision: import('../engine/types.js').BudgetDecision,
    provenance?: AnswerProvenance,
  ): AnswerResult;
  readonly tasks: DirectBackgroundTasks;
  /** Accepted provider history as of now, without inventing crash-time repairs. */
  acceptedHistory(): readonly import('../model/index.js').Item[];
  abort(
    expectedTurnId: import('../engine/index.js').TurnId,
    discardQueue?: boolean,
    returnSteers?: boolean,
    expectedQueueRevision?: number,
  ): import('./facade-types.js').DirectAbortResult;
  /** Actual accepted request for this completed root, consumed before foreground queue dispatch. */
  rolloverAtBoundary(
    turnId: import('../engine/index.js').TurnId,
  ): import('./commands/command-types.js').DirectCommandRequest | undefined;
  context(): DirectContextState;
  setGoal(
    expectedGeneration: number,
    goal: import('./goals/goal.js').DurableGoal | undefined,
    source?: 'user' | 'launcher',
  ): boolean;
  /** Cancels/drains any live turn before releasing the log writer. */
  close(): Promise<void>;
};
export type ConversationDeps = Omit<TurnDeps<Term2ToolAppContext>, 'toolContext' | 'createToolContext'> &
  Term2ToolPorts & {
    readonly toolContext?: ToolContextSeed;
    readonly log: ConversationLog;
    readonly context?: DirectContextFactory;
    /** Bind the current model generation to one root turn, never to a worker or auxiliary request. */
    readonly rootDelivery?: (
      models: ModelRegistry,
      human: boolean,
    ) => {
      readonly models: ModelRegistry;
      /** Optional delivery-only continuation after the normal stop policy permits a stop. */
      recover(): string | undefined;
    };
    /** Prepare without installation/publication; Session drains and owns acceptance. */
    readonly configure?: (
      configuration: import('./commands/command-types.js').DirectCommandConfiguration,
      signal: AbortSignal,
    ) => Promise<import('./configuration.js').DirectPreparedConfiguration>;
    /** Prepare only under the command reservation; native owns rotation and admission. */
    readonly rollover?: import('./session-rotation.js').DirectRolloverPreparer;
    /** Store-owned physical boundary, never supplied by app as write authority. */
    readonly rotationBoundary?: () => import('./log/rolling-log.js').DirectLogBoundary;
    readonly authorizeNested?: import('./branches.js').DirectNestedAuthorizer;
    /** Store-owned live publishers: they forward transients to the session's subscribers, never to the log. */
    readonly publishNotice?: (notice: import('./memory.js').DirectAutomaticMemoryNotice) => void;
    readonly publishBranch?: (event: import('./facade-types.js').DirectBranchTransient) => void;
    readonly publishTask?: (event: import('./background/background-types.js').DirectBackgroundProgress) => void;
    readonly publishReview?: (event: import('./approval/approval-arbiter.js').DirectApprovalReviewTransient) => void;
    /** App reviewer for open approvals; absent means every request opens at once. */
    readonly approvalReview?: import('./approval/approval-arbiter.js').ApprovalReviewPort;
    /** Unattended turns: the workspace snapshot taken before the first tool call, and its end-of-turn report. */
    readonly workspaceSnapshot?: WorkspaceSnapshotPort;
  };

/** App-supplied: `take` never rejects (a failure is `kind: 'none'`); `describe` is bounded and synchronous. */
export type WorkspaceSnapshotPort = {
  take(label: string): Promise<import('../tools/workspace/workspace-snapshot.js').WorkspaceSnapshot>;
  describe(snapshot: import('../tools/workspace/workspace-snapshot.js').WorkspaceSnapshot): string;
};
export type ReplayedConversation = {
  readonly status: 'idle' | 'interrupted';
  readonly history: readonly import('../model/index.js').Item[];
  readonly nextTurn: number;
  readonly queue: DirectQueueState;
  readonly compactionState?: import('../engine/types.js').TurnCompactionState;
  /** Ordered missing tool results, interaction closures, then interrupted terminal. Empty after materialization. */
  readonly recoveryFacts: readonly Fact[];
};
