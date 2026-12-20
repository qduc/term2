import type {
  JsonValue,
  WireBudgetRequest,
  WireContent,
  WireCommandReceipt,
  WireGrant,
  WireQuestion,
  WireSnapshot,
  WireTask,
  WireToolResult,
} from '../../protocol/wire.js';

/** Client display state. This is a view model, not a wire or persistence format. */
export type Message = {
  readonly id: string;
  readonly turnId?: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'system';
  readonly text: string;
  readonly presentation?: Readonly<Record<string, JsonValue>>;
  readonly error?: boolean;
  readonly interrupted?: boolean;
  /** Client-only immutable help, never accepted from wire or persisted. */
  readonly localHelp?: true;
  /** Client-only `!` command row (legacy addShellMessage), never accepted from wire or persisted. */
  readonly localShell?: {
    readonly command: string;
    readonly output: string;
    readonly success: boolean;
    readonly failureReason?: string;
  };
  /** Client-only legacy system line (e.g. `Stopped`), never accepted from wire or persisted. */
  readonly localSystem?: true;
  /** Live streaming draft replaced by this finalized assistant message. */
  readonly replacesDraftId?: string;
  readonly historyText?: string;
  readonly attachments?: readonly WireContent[];
};

export type ToolView = {
  readonly turnId: string;
  /** Execution occurrence identity, not a provider call ID. */
  readonly id: string;
  readonly name: string;
  readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'rejected';
  readonly detail?: string;
  readonly parent?: string;
  readonly input?: JsonValue;
  readonly display?: JsonValue;
  readonly content?: readonly WireContent[];
  readonly outcomeUnknown?: boolean;
};

export type InteractionView = {
  readonly id: string;
  readonly kind: 'approval' | 'question';
  readonly title: string;
  readonly detail?: string;
  readonly owner?: string;
  readonly turnId: string;
  readonly taskId?: string;
  /** The provider call id of the tool waiting on this request, when the snapshot has it. */
  readonly callId?: string;
  /** Only choices actually offered by the protocol may be rendered. */
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly acceptsText?: boolean;
  readonly questions?: readonly WireQuestion[];
  readonly supportedGrants?: readonly WireGrant[];
  /** The raw request, for the ported legacy approval prompt (approval-host.tsx). */
  readonly toolName?: string;
  readonly input?: JsonValue;
  readonly summary?: string;
  readonly presentation?: { readonly [key: string]: JsonValue };
  /** The session's review before this request reached a person, when one ran. */
  readonly review?: import('../../protocol/wire.js').WireApprovalReview;
};

export type QueueItem = {
  readonly queueRevision?: number;
  readonly id: string;
  readonly text: string;
  readonly displayText?: string;
  readonly skillEdit?: { readonly prefix: string; readonly request: string };
  readonly delivery: string;
  readonly content?: readonly WireContent[];
};
export type TaskView = {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly detail?: string;
  readonly turnId?: string;
  readonly agentId?: string;
  readonly role?: string;
  readonly wire?: WireTask;
};

export function tuiHistoryCut(snapshot: WireSnapshot): string {
  return `${snapshot.sessionId}:through:${snapshot.seq ?? 0}`;
}

export type TuiState = {
  readonly sessionId: string;
  readonly historyCut?: string;
  readonly status: string;
  readonly activeTurnId: string | null;
  readonly terminalOutcome?: NonNullable<WireSnapshot['terminal']>['outcome'];
  readonly model: string;
  readonly messages: readonly Message[];
  readonly timeline: WireSnapshot['timeline'];
  /** Draft identity must include model step, so separate responses cannot merge. */
  readonly drafts: Readonly<Record<string, string>>;
  readonly reasoning: Readonly<Record<string, string>>;
  /**
   * Present once the live reasoning is its step's accepted summary (the response finished), with the timeline
   * entry that reasoning followed (null: none). Absent while reasoning still streams or its origin is unknown.
   */
  readonly acceptedReasoning?: { readonly after: NonNullable<WireSnapshot['timeline']>[number] | null };
  readonly thinking?: boolean;
  readonly tools: readonly ToolView[];
  /**
   * When each tool's row would appear in legacy: at its call, or, for a call that waited on the user (a
   * question or an approval), once that was decided. Orders a grouped run's summary as legacy does.
   */
  readonly toolShownAt?: ReadonlyMap<string, number>;
  readonly unmatchedTools: readonly WireToolResult[];
  readonly budgets: readonly WireBudgetRequest[];
  readonly commands: readonly WireCommandReceipt[];
  readonly interactions: readonly InteractionView[];
  /** Approvals the session is still reviewing; nothing is asked yet. Absent means none. */
  readonly reviewing?: readonly import('../../protocol/wire.js').WireReviewingApproval[];
  readonly queue: readonly QueueItem[];
  readonly queueRevision?: number;
  readonly queueState: string;
  readonly queuePauseReason?: string | null;
  readonly tasks: readonly TaskView[];
  readonly notices: readonly string[];
  readonly usage?: string;
  readonly codexQuota?: { readonly usedPercent: number; readonly resetAt: number };
  readonly codexFiveHourQuota?: { readonly usedPercent: number; readonly resetAt: number };
  readonly retry?: {
    readonly id: number;
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
  };
  /** The last model request's settled rate, shown with `lastUsage` as legacy's footer does. */
  readonly speed?: { readonly tps: number; readonly approximate: boolean };
  /** The last model request's usage: legacy's status bar shows this request, not session totals. */
  readonly lastUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens: number;
    readonly upstreamProvider?: string;
  };
  /** The session's cumulative usage, which legacy's footer shows after an in-app /resume. */
  readonly sessionUsage?: TuiState['lastUsage'];
  readonly cost?: string;
  readonly goal?: string;
  readonly verification?: string;
  readonly lastError?: string;
  readonly canRetry: boolean;
};

/** Projection operations are local rendering updates produced by the C4 adapter. */
export type ViewUpdate =
  | { readonly type: 'message'; readonly message: Message; readonly replacesDraft?: string }
  | { readonly type: 'draft'; readonly id: string; readonly delta: string; readonly reasoning?: boolean }
  | { readonly type: 'clear_draft'; readonly id: string }
  | { readonly type: 'tool'; readonly tool: ToolView }
  | { readonly type: 'interaction'; readonly interaction: InteractionView }
  | { readonly type: 'interaction_resolved'; readonly id: string }
  | { readonly type: 'queue'; readonly queue: readonly QueueItem[] }
  | { readonly type: 'tasks'; readonly tasks: readonly TaskView[] }
  | { readonly type: 'status'; readonly status: string }
  | { readonly type: 'model'; readonly model: string }
  | { readonly type: 'usage'; readonly usage: string }
  | { readonly type: 'retry'; readonly canRetry: boolean }
  | { readonly type: 'notice'; readonly notice: string };

function upsert<T extends { readonly id: string }>(items: readonly T[], item: T): readonly T[] {
  const index = items.findIndex((current) => current.id === item.id);
  if (index < 0) return [...items, item];
  return items.map((current, position) => (position === index ? item : current));
}

function without(record: Readonly<Record<string, string>>, id: string): Readonly<Record<string, string>> {
  const next = { ...record };
  delete next[id];
  return next;
}

/** Fold ordered, accepted projection updates into an immutable display state. */
export function updateView(state: TuiState, update: ViewUpdate): TuiState {
  switch (update.type) {
    case 'message':
      return {
        ...state,
        messages: upsert(state.messages, update.message),
        drafts: update.replacesDraft ? without(state.drafts, update.replacesDraft) : state.drafts,
        reasoning: update.replacesDraft ? without(state.reasoning, update.replacesDraft) : state.reasoning,
      };
    case 'draft': {
      const field = update.reasoning ? 'reasoning' : 'drafts';
      return { ...state, [field]: { ...state[field], [update.id]: (state[field][update.id] ?? '') + update.delta } };
    }
    case 'clear_draft':
      return { ...state, drafts: without(state.drafts, update.id), reasoning: without(state.reasoning, update.id) };
    case 'tool':
      return { ...state, tools: upsert(state.tools, update.tool) };
    case 'interaction':
      return { ...state, interactions: upsert(state.interactions, update.interaction) };
    case 'interaction_resolved':
      return { ...state, interactions: state.interactions.filter((item) => item.id !== update.id) };
    case 'queue':
      return { ...state, queue: update.queue };
    case 'tasks':
      return { ...state, tasks: update.tasks };
    case 'status':
      return { ...state, status: update.status };
    case 'model':
      return { ...state, model: update.model };
    case 'usage':
      return { ...state, usage: update.usage };
    case 'retry':
      return { ...state, canRetry: update.canRetry };
    case 'notice':
      return { ...state, notices: [...state.notices, update.notice] };
  }
}
