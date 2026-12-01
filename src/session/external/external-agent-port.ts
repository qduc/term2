/**
 * The protocol-neutral port between a session branch and an external agent process
 * (docs/plans/subagents/acp-external-agents.md §4.2). Session defines it; delegation implements it over ACP;
 * the application wires the two. Nothing here names a wire protocol, a sandbox or a vendor.
 */
import type { InteractionDecision } from '../../engine/index.js';
import type { DirectTaskInteractionInput } from '../background-types.js';

export type ExternalToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other';

/** How the latest prompt ended. The runner reports only the newest prompt's end; a superseded one is ignored. */
export type ExternalStop =
  | { readonly stop: 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turn_requests' | 'refusal' }
  | { readonly stop: 'quota_exhausted'; readonly resetsInMs?: number }
  | { readonly stop: 'filtered' }
  /** The connection was lost or the agent answered with a protocol error. */
  | { readonly stop: 'error'; readonly message: string; readonly code?: number };

export type ExternalAgentEvent =
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'thought'; readonly delta: string }
  /** A tool call the agent reports. A repeat for a known ID is an update; its input is checked against approval. */
  | {
      readonly type: 'tool_seen';
      readonly agentCallId: string;
      readonly name: string;
      readonly kind: ExternalToolKind;
      readonly input: unknown;
      readonly paths: readonly string[];
    }
  | {
      readonly type: 'tool_done';
      readonly agentCallId: string;
      readonly ok: boolean;
      readonly output: string;
      readonly paths: readonly string[];
    }
  /** One prompt's usage, superseded prompts included; `prompt` is its 1-based index in the run. */
  | {
      readonly type: 'usage';
      readonly prompt: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedReadTokens: number;
      readonly thoughtTokens: number;
    }
  | { readonly type: 'sandbox_violation'; readonly kind: 'network' | 'filesystem'; readonly target: string }
  /** The run has not started yet and is waiting for something outside it; shown as progress. */
  | { readonly type: 'waiting'; readonly message: string }
  | {
      readonly type: 'session';
      readonly externalSessionId: string;
      readonly agentVersion: string;
      readonly tier?: string;
    }
  /**
   * The newest prompt ended. Nothing more arrives for it; the driver either continues or closes the run. `prompt` is
   * its 1-based index: a steer the driver sent after the runner queued this event makes it stale.
   */
  | { readonly type: 'prompt_ended'; readonly prompt: number; readonly result: ExternalStop };

export type ExternalApproval = {
  readonly agentCallId: string;
  readonly kind: ExternalToolKind;
  readonly name: string;
  readonly command?: string;
  readonly paths: readonly string[];
  readonly cwd: string;
  /** The call's input as the request states it; absent when the request does not repeat it. */
  readonly rawInput?: unknown;
};

/** `stop`: the approval owner ended the run with this refusal (the refusal limit); no continuation follows. */
export type ExternalDecision = {
  readonly decision: 'approve' | 'reject';
  readonly by: 'person' | 'policy' | 'reviewer';
  readonly reason?: string;
  readonly stop?: true;
};

export type ExternalQuestion = {
  readonly agentCallId?: string;
  readonly questions: readonly {
    readonly id: string;
    readonly title: string;
    readonly choices?: readonly { readonly id: string; readonly title: string }[];
    readonly freeText: boolean;
  }[];
};
export type ExternalAnswer = Readonly<Record<string, string>> | 'decline';

export type ExternalAgentLaunch = {
  readonly agentId: 'antigravity';
  /** The Term2 role whose semantics apply. */
  readonly role: string;
  /** The task text, sent as the first prompt. */
  readonly prompt: string;
  /** Role framing, appended to the agent's own system prompt. */
  readonly systemAppend: string;
  /** The workspace or pinned worktree. */
  readonly cwd: string;
  /** The role's authority: whether the contained process may write `cwd`. */
  readonly write: boolean;
  /** Session configuration options to set before the prompt (model, thought level). */
  readonly config: Readonly<Record<string, string>>;
  /** Continue this external session instead of creating one. */
  readonly resumeSessionId?: string;
  /** Decided from availability and settings; false is supervised mode. */
  readonly confined: boolean;
};

export type ExternalAgentHost = {
  /** Aborting cancels the run: pending requests are answered `cancelled`, then the process is shut down. */
  readonly signal: AbortSignal;
  approve(request: ExternalApproval): Promise<ExternalDecision>;
  ask(question: ExternalQuestion): Promise<ExternalAnswer>;
};

export type ExternalAgentExit = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The last part of the launcher's stderr, for a failure report. */
  readonly stderrTail: string;
};

export type ExternalAgentRun = {
  /** Ends after the agent process has exited and nothing more can arrive. */
  readonly events: AsyncIterable<ExternalAgentEvent>;
  /** A prompt sent while busy; it supersedes the current one, whose early end is not reported. */
  steer(text: string): Promise<void>;
  /** A prompt sent after a policy refusal ended the agent's turn. */
  continueAfterRefusal(reason: string): Promise<void>;
  /** A live network grant (contained runs only). */
  grantNetwork(domains: readonly string[]): void;
  /** The shutdown ladder; resolves once the containment root has exited. Idempotent. */
  close(): Promise<ExternalAgentExit>;
};

export type ExternalAgentRunner = {
  start(launch: ExternalAgentLaunch, host: ExternalAgentHost): ExternalAgentRun;
};

/** What the external driver lets an approver reach: the branch's own task interaction and run mode. */
export type ExternalApprovalContext = {
  readonly background: boolean;
  /** Raise a task-owned interaction exactly as a native branch does (§4.4 step 4). */
  interact(request: DirectTaskInteractionInput): Promise<InteractionDecision>;
  /**
   * Refuse a request by policy without asking anyone (§4.4 step 1): it is recorded as a task interaction closed by
   * policy and counted toward the task's refusal limit; a denial with `stopAfterApprovalResolution` reached it.
   */
  refuse(request: DirectTaskInteractionInput, reason: string): Promise<InteractionDecision>;
};
export type ExternalApprover = (
  request: ExternalApproval,
  context: ExternalApprovalContext,
) => Promise<ExternalDecision>;
/**
 * A foreground question goes to the branch's own task interaction (a person, through the question UI); a background
 * one to the parent model through `askOrchestrator`, as a native background child's `ask_orchestrator` does.
 */
export type ExternalAsker = (
  question: ExternalQuestion,
  context: {
    readonly background: boolean;
    interact(request: DirectTaskInteractionInput): Promise<InteractionDecision>;
    askOrchestrator?(question: string): Promise<string>;
  },
) => Promise<ExternalAnswer>;

/**
 * `DirectNestedAuthority.external`: present only for an external run, which then never builds the native driver.
 * `approve` is the approval seam (the projection and floors live behind it); without `ask`, questions are declined.
 * The run offers steering to its task (`DirectTaskContext.steer`) while it can take a prompt.
 */
export type ExternalNestedAuthority = {
  readonly runner: ExternalAgentRunner;
  readonly launch: ExternalAgentLaunch;
  readonly approve: ExternalApprover;
  readonly ask?: ExternalAsker;
};
