/** A replacement view of a conversation. The gateway owns the read model and all detail references.
 * The initial frame is self-contained. Later frames replace only the sections present in them.
 * Session and Decision use the existing gateway and browser types on their respective sides.
 */
export type AgentViewFrame<Session, Decision> = {
  readonly format: 'agent-view-v1';
  readonly kind: 'snapshot' | 'update';
  readonly sessionId: string;
  readonly seq: number | null;
  readonly state?: AgentState<Session>;
  readonly usage?: { readonly total: AgentUsage; readonly last?: AgentUsage };
  readonly decision?: Decision;
  readonly conversation?: {
    readonly order: readonly string[];
    readonly changed: readonly AgentMessage[];
    readonly earlier: boolean;
  };
  readonly activity?: AgentActivity;
};

/** Only controls and receipts the remote browser actually presents. No private fold or history. */
export type AgentState<Session> = Pick<
  Session,
  Extract<
    keyof Session,
    | 'backingSessionId'
    | 'model'
    | 'status'
    | 'activeTurnId'
    | 'activeTurnStartedAt'
    | 'admissions'
    | 'queueState'
    | 'queueRevision'
    | 'queuePauseReason'
    | 'queue'
    | 'turnResults'
    | 'terminal'
    | 'sessionFault'
    | 'reopenedInterruption'
    | 'lastError'
  >
>;

export type AgentUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
};

export type AgentMessage = {
  readonly id: string;
  readonly turnId: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  /** Only when the visible text is a preview. */
  readonly more?: string;
  /** Inspect a completed answer's work even after the next turn starts. */
  readonly steps?: string;
};

export type AgentActivity = {
  readonly turnId: string | null;
  readonly completed: number;
  readonly failed: number;
  readonly running: number;
  readonly currentTool?: string;
  readonly background: number;
  readonly pending: number;
  readonly steps?: string;
};

export type AgentStep = {
  readonly ref: string;
  readonly name: string;
  readonly description?: string;
  readonly status: 'called' | 'started' | 'completed' | 'waiting' | 'failed' | 'unknown';
};

/** Finite pages. Only an explicit user action should cause a detail read. */
export type AgentDetail =
  | { readonly kind: 'steps'; readonly steps: readonly AgentStep[]; readonly next?: number }
  | { readonly kind: 'text'; readonly title: string; readonly text: string; readonly next?: number };
