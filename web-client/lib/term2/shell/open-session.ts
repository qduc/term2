import { chatTitle } from '../../../../src/shared/conversation/chat-title';
/**
 * The open chat: its `Term2SessionStore` (stream, checkpoint, snapshot), its presented view and the requests that act
 * on it, with their feedback (docs/plans/web-client/web-shell-decomposition.md, section 4.5). It replaces the
 * `useTerm2Session` hook; the method bodies are the hook's callbacks, moved. The shell runtime calls `open()` when
 * the machine's open chat changes, before anything renders, so one render never shows the new chat with the old
 * chat's transcript. No React here.
 */
import { diagnosticsOn } from '../browser-prefs';
import { isRemoteShell } from '../../transport';
import { term2Client, Term2ApiError } from '../../api/term2';
import { Term2SessionStore } from '../session-store';
import { SessionEdits } from './session-edits';
import type { SubmitOutcome } from '../shell-state';
import { createStore, type ReadableStore, type Store } from '../store';
import type {
  InteractionResolveRequest,
  MessageSubmitOptions,
  QueueManageAction,
  TaskControlAction,
  Term2CommandId,
  Term2CommandResult,
  Term2ConnectionStatus,
  Term2SessionView,
} from '../types';

/** The view of no session at all. */
export const NO_SESSION: Term2SessionView = {
  sessionId: '',
  turns: [],
  pendingInteraction: null,
  status: 'idle',
  lastAppliedSequence: 0,
  error: null,
  reloadRequired: false,
};

// Existing chats need a live view to decide whether to send, steer, or queue.
export function canSubmitSessionMessage(status: Term2ConnectionStatus): boolean {
  return status === 'connected' || status === 'running' || status === 'interrupted';
}

const COMMAND_ERROR_MESSAGES: Record<string, string> = {
  session_busy: 'The session is busy; wait for the current turn to finish.',
  session_not_admitting: 'The session is not accepting commands right now.',
  command_not_allowed: 'That command is not allowed for this session.',
  compact_failed: 'Compacting the context failed.',
  compact_interrupted: 'A previous compaction was interrupted; reload the session.',
  compact_invalid_state: 'The session compaction state is inconsistent.',
  retry_failed: 'The retry failed.',
  idempotency_conflict: 'That command conflicts with an earlier request.',
};

const NOTHING_TO_RETRY_MESSAGES: Record<Term2CommandId, string> = {
  compact: 'Nothing to compact yet.',
  rollover: 'Nothing to roll over yet.',
  'retry-tool': 'This result is no longer available. Send a follow-up instead.',
  'retry-turn': 'No failed turn is available to retry.',
};

// Contract 13 §8 bounds a compaction failure to these codes; any unknown code
// still renders readably, so a new gateway code degrades to its own words.
const COMPACTION_FAILURE_REASONS: Record<string, string> = {
  busy: 'the session was busy',
  cancelled: 'the compaction was cancelled',
  native_failed: "the provider's compaction failed",
  single_turn_too_large: 'a single turn is too large to compact',
  result_still_too_large: 'the compacted context would still be too large',
  hot_tail_would_orphan_tool_result: 'the hot tail would orphan a tool result',
};

function commandNoticeFor(
  commandId: Term2CommandId,
  result: Term2CommandResult,
): { tone: 'neutral' | 'error'; message: string } {
  if (result.outcome === 'nothing_to_retry') return { tone: 'neutral', message: NOTHING_TO_RETRY_MESSAGES[commandId] };
  if (commandId === 'rollover') return { tone: 'neutral', message: 'Started a fresh context.' };
  if (result.outcome === 'not_reduced') return { tone: 'neutral', message: "Compaction didn't reduce the context." };
  if (result.outcome === 'failed') {
    const detail = result.reason
      ? COMPACTION_FAILURE_REASONS[result.reason] ?? result.reason.replace(/_/gu, ' ')
      : 'the reason was not reported';
    return { tone: 'error', message: `Compaction failed: ${detail}.` };
  }
  const tokens =
    result.tokensBefore !== undefined && result.tokensAfter !== undefined
      ? ` (${result.tokensBefore} → ${result.tokensAfter} tokens)`
      : result.tokensBefore !== undefined
      ? ` (was ${result.tokensBefore} tokens)`
      : '';
  return { tone: 'neutral', message: `Context compacted${tokens}.` };
}

const INTERACTION_CONFLICT_MESSAGES = {
  stale_interaction: 'This interaction is stale. The latest interaction state was reloaded.',
  interaction_already_resolved: 'This interaction was already resolved.',
  interaction_not_resolvable: 'This interaction cannot be resolved safely.',
} as const;

/** Keyed by session, so a request still in flight for the previous chat cannot speak for the one now open. */
export type SessionFeedback = {
  readonly submitError: { readonly sessionId: string; readonly message: string; readonly action?: 'stop' } | null;
  readonly command: { readonly sessionId: string; readonly tone: 'neutral' | 'error'; readonly message: string } | null;
  readonly commandPendingSessionId: string | null;
};

export class OpenSession {
  readonly edits = new SessionEdits({
    refresh: (id) => { if (this.#sessionId === id) this.refresh(); },
    pending: (id, active) => active ? this.#setPending(id) : this.#clearPending(id),
  });
  readonly feedback: Store<SessionFeedback> = createStore<SessionFeedback>({
    submitError: null,
    command: null,
    commandPendingSessionId: null,
  });
  readonly view: ReadableStore<Term2SessionView>;
  readonly #chatTitled: (sessionId: string, firstLine: string) => void;
  #sessionId: string | null = null;
  #previousView: Term2SessionView | null = null;
  #store: Term2SessionStore | null = null;
  #unsubscribe: (() => void) | null = null;
  #started = false;
  readonly #listeners = new Set<() => void>();
  readonly #admitting = new Set<string | Term2SessionStore>();
  #stopRequest = 0;

  constructor(deps: { chatTitled(sessionId: string, firstLine: string): void }) {
    this.#chatTitled = deps.chatTitled;
    // Passed around as callbacks (onResolve, onControlTask, ...): keep `this`.
    this.submit = this.submit.bind(this);
    this.clearSubmitError = this.clearSubmitError.bind(this);
    this.invokeCommand = this.invokeCommand.bind(this);
    this.refresh = this.refresh.bind(this);
    this.manageQueue = this.manageQueue.bind(this);
    this.controlTask = this.controlTask.bind(this);
    this.rewind = this.rewind.bind(this);
    this.abort = this.abort.bind(this);
    this.resolveInteraction = this.resolveInteraction.bind(this);
    this.view = {
      get: () => this.#store?.getView() ?? NO_SESSION,
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
    };
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  /** A frozen transcript to display while another chat loads; never used for actions. */
  get previousView(): Term2SessionView | null {
    return this.#previousView;
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  /** The current view of the open session, read at call time (the store is the source of truth). */
  #currentView(): Term2SessionView {
    return this.#store?.getView() ?? NO_SESSION;
  }

  /** Closes the previous chat's store and creates this one's; opens its stream if started. */
  open(sessionId: string | null): void {
    if (sessionId === this.#sessionId) return;
    const current = this.#currentView();
    if (!sessionId) this.#previousView = null;
    else if (current.session) this.#previousView = current;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#started) this.#store?.close();
    this.#sessionId = sessionId;
    this.edits.open(sessionId);
    this.#store = sessionId ? new Term2SessionStore(sessionId, { diagnostics: diagnosticsOn() }) : null;
    if (this.#store) {
      this.#unsubscribe = this.#store.subscribe(() => this.#notify());
      if (this.#started) this.#store.start();
    }
    this.#notify();
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#store?.start();
  }

  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    this.#store?.close();
  }

  /** With diagnostics on, the last frames the session stream sent (for the diagnostics panel only). */
  frames(): readonly unknown[] | null {
    return this.#store?.frames ?? null;
  }

  /** Load deferred rolled-over transcript segments when the user expands earlier context. */
  loadHistory = (): Promise<void> => this.#store?.loadHistory() ?? Promise.resolve();

  /** Load a deferred subagent branch transcript when the user opens a task's activity. */
  loadBranch = (taskId: string): Promise<void> => this.#store?.loadBranch(taskId) ?? Promise.resolve();

  clearSubmitError(): void {
    this.feedback.set((current) => (current.submitError ? { ...current, submitError: null } : current));
  }

  #setCommand(command: SessionFeedback['command']): void {
    this.feedback.set((current) => ({ ...current, command }));
  }

  #setPending(sessionId: string): void {
    this.feedback.set((current) => ({ ...current, commandPendingSessionId: sessionId }));
  }

  #clearPending(sessionId: string): void {
    this.feedback.set((current) =>
      current.commandPendingSessionId === sessionId ? { ...current, commandPendingSessionId: null } : current,
    );
  }

  async submit(clientRequestId: string, text: string, options?: MessageSubmitOptions, first = false): Promise<SubmitOutcome> {
    const id = this.#sessionId;
    const owner = this.#store;
    const remote = isRemoteShell();
    // A new remote attachment reconciles its own admission receipts. A delayed
    // response from a previous visit must neither block nor unlock this one.
    const admissionKey = remote ? owner : id;
    const hasAttachments = Boolean(options?.attachments && options.attachments.length > 0);
    if (
      !id ||
      (!text.trim() && !hasAttachments) ||
      // Local drafts can send before the stream opens. Remote drafts wait below.
      (!first && (this.#currentView().sessionId !== id || !canSubmitSessionMessage(this.#currentView().status) ||
        this.#currentView().pendingInteraction !== null)) ||
      !admissionKey || this.#admitting.has(admissionKey)
    ) {
      return 'refused';
    }
    const admitted = () => this.#currentView().session?.admissions.some(
      (entry) => entry.clientRequestId === clientRequestId && entry.kind !== 'rejected',
    );
    this.#admitting.add(admissionKey);
    this.feedback.set((current) =>
      current.submitError?.sessionId === id ? { ...current, submitError: null } : current,
    );
    try {
      if (remote && first) {
        const ready = await owner?.waitForAgentView();
        if (!owner || owner !== this.#store || id !== this.#sessionId) return 'refused';
        // The fresh view can already contain the receipt for an uncertain delivery.
        if (ready && admitted()) return 'accepted';
        const view = owner.getView();
        if (!ready || !canSubmitSessionMessage(view.status) || view.pendingInteraction) {
          this.feedback.set((current) => ({
            ...current,
            submitError: { sessionId: id, message: view.reloadRequired
              ? 'Message not sent. Your draft is here. Reload when your computer is ready.'
              : 'Message not sent. Wait for the chat to reconnect and try again.' },
          }));
          return 'refused';
        }
      }
      const sequenceAtSubmit = this.#currentView().lastAppliedSequence;
      let replayed = false;
      try {
        const receipt = await term2Client.submitMessage(id, text, clientRequestId, options);
        replayed = receipt.replayed;
      } catch (error) {
        // The stream can establish acceptance even when the admission response was lost.
        if (owner !== this.#store || !admitted()) throw error;
      }
      if (owner !== this.#store || this.#sessionId !== id) return 'refused';
      const title = chatTitle([{ text }]);
      if (title) this.#chatTitled(id, title);
      // Until the accepted turn arrives, show the chat as running (the next accepted frame clears this).
      const now = this.#currentView();
      if (!replayed && !admitted() && canSubmitSessionMessage(now.status) && now.lastAppliedSequence === sequenceAtSubmit)
        owner?.setOverlay({ status: 'running', error: null });
      return 'accepted';
    } catch (error) {
      if (owner !== this.#store || this.#sessionId !== id) return 'refused';
      // Transport failures can arrive after admission. Keep the request ID until the stream catches
      // up or the user checks by retrying that same request, including a remote follow-up.
      if ((first || remote) && (!(error instanceof Term2ApiError) || error.status < 400 || error.status >= 500 ||
        error.status === 408 || error.code === 'idempotency_conflict')) return 'uncertain';
      // Keep a healthy stream alive and the composer usable so the user can edit/retry immediately.
      this.feedback.set((current) => ({
        ...current,
        submitError: {
          sessionId: id,
          message: error instanceof Error ? error.message : 'Message was not accepted. Please try again.',
        },
      }));
      return 'refused';
    } finally {
      this.#admitting.delete(admissionKey);
    }
  }

  // Command results never render a turn: an accepted retry arrives through the
  // session event stream, so only outcomes and failures need local state.
  async invokeCommand(commandId: Term2CommandId, executionId?: string): Promise<void> {
    const id = this.#sessionId;
    if (!id) return;
    this.#setPending(id);
    this.#setCommand(null);
    try {
      const view = this.#currentView();
      const expectedRevision = `${view.sessionId}:through:${view.lastAppliedSequence}`;
      const result = await term2Client.commands(id, commandId, crypto.randomUUID(), undefined, executionId, expectedRevision);
      if (result.outcome !== 'accepted') this.#setCommand({ sessionId: id, ...commandNoticeFor(commandId, result) });
    } catch (error) {
      const message =
        error instanceof Term2ApiError && error.code && error.code in COMMAND_ERROR_MESSAGES
          ? COMMAND_ERROR_MESSAGES[error.code]
          : error instanceof Error
          ? error.message
          : 'The command was not accepted';
      this.#setCommand({ sessionId: id, tone: 'error', message });
    } finally {
      this.#clearPending(id);
    }
  }

  /** Tears down the prior stream; the next snapshot frame is a fresh cut (never a second one over a live stream). */
  refresh(): void {
    this.#store?.refresh();
  }

  async manageQueue(action: QueueManageAction): Promise<boolean> {
    const id = this.#sessionId;
    if (!id) return false;
    try {
      await term2Client.manageQueue(id, action);
      return true;
    } catch (error) {
      this.#setCommand({
        sessionId: id,
        tone: 'error',
        message: error instanceof Error ? error.message : 'Queue action failed.',
      });
      return false;
    }
  }

  async controlTask(action: TaskControlAction): Promise<boolean> {
    const id = this.#sessionId;
    if (!id) return false;
    try {
      await term2Client.controlTask(id, action);
      return true;
    } catch (error) {
      this.#setCommand({
        sessionId: id,
        tone: 'error',
        message: error instanceof Error ? error.message : 'Task action failed.',
      });
      return false;
    }
  }

  async setGoal(
    action:
      | { action: 'set'; text: string; successCriteria?: string }
      | { action: 'achieved' | 'abandon' | 'clear' | 'accept_proposal' },
  ): Promise<boolean> {
    const id = this.#sessionId;
    if (!id) return false;
    this.#setCommand(null);
    try {
      await term2Client.setGoal(id, action);
      return true;
    } catch (error) {
      this.#setCommand({
        sessionId: id,
        tone: 'error',
        message: error instanceof Error ? error.message : 'Goal update failed.',
      });
      return false;
    }
  }

  /**
   * `forResend` is for Edit and Retry, which send right after: it skips the "Conversation rewound." notice and
   * resolves only once the reloaded chat accepts messages again.
   */
  async rewind(targetId: string, expectedRevision?: string, options?: { forResend?: boolean }): Promise<boolean> {
    const id = this.#sessionId;
    if (!id) return false;
    this.#setPending(id);
    this.#setCommand(null);
    try {
      await term2Client.rewindSession(id, {
        targetId,
        clientRequestId: crypto.randomUUID(),
        ...(expectedRevision ? { expectedRevision } : {}),
      });
      if (!options?.forResend) this.#setCommand({ sessionId: id, tone: 'neutral', message: 'Conversation rewound.' });
      this.refresh();
      if (!options?.forResend) return true;
      // The reload reconnects the event stream; a send before it is back would be refused.
      // UI wait only: on timeout the caller's send is refused and its text is kept.
      for (let waited = 0; waited < 10_000; waited += 50) {
        if (this.#sessionId !== id) return false;
        if (this.#currentView().sessionId === id && canSubmitSessionMessage(this.#currentView().status)) return true;
        await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
      return true;
    } catch (error) {
      this.#setCommand({
        sessionId: id,
        tone: 'error',
        message: error instanceof Error ? error.message : 'Could not rewind conversation.',
      });
      return false;
    } finally {
      this.#clearPending(id);
    }
  }

  async abort(): Promise<void> {
    const id = this.#sessionId;
    const owner = this.#store;
    const view = this.#currentView();
    const activeTurnId = view.agent ? view.session?.activeTurnId : view.turns.find(
      (item) => item.status === 'streaming' || item.status === 'pending',
    )?.turnId;
    if (!id || !activeTurnId || !owner || (view.agent && view.status !== 'running' && view.status !== 'connected')) return;
    const request = ++this.#stopRequest;
    if (this.feedback.get().submitError?.action === 'stop') this.clearSubmitError();
    // A retry can already be running by the time a remote Stop reaches the
    // workstation. Never retarget the action or disable a successor's controls.
    const reconcile = (message: string) => {
      if (owner !== this.#store || request !== this.#stopRequest) return;
      if (owner.getView().session?.activeTurnId === activeTurnId) owner.refresh();
      this.feedback.set((current) => ({
        ...current,
        submitError: { sessionId: id, action: 'stop', message },
      }));
    };
    owner.setOverlay({ status: 'aborting', error: null });
    try {
      // Stop targets the foreground, never another client's queued input.
      const result = await term2Client.abort(id, activeTurnId, undefined, { discardQueue: false });
      if (view.agent && result.alreadySettled)
        reconcile('That turn ended before Stop arrived. Later turns are unaffected.');
    } catch (error) {
      if (owner !== this.#store || this.#sessionId !== id) return;
      if (view.agent) {
        reconcile('Couldn’t confirm Stop. Check the latest status before trying again.');
        return;
      }
      owner.setOverlay({ status: 'error', error: error instanceof Error ? error.message : 'Abort result unknown' });
    }
  }

  async resolveInteraction(request: InteractionResolveRequest): Promise<void> {
    const id = this.#sessionId;
    const owner = this.#store;
    const pending = this.#currentView().pendingInteraction;
    if (!id || !owner || pending?.state !== 'pending') return;
    const stillCurrent = () => {
      const current = this.#currentView().pendingInteraction;
      return (
        owner === this.#store &&
        this.#sessionId === id &&
        current?.state === 'pending' &&
        current.interaction.interactionId === request.interactionId &&
        current.interaction.revision === request.revision
      );
    };
    if (!stillCurrent()) return;
    try {
      const result = await term2Client.resolveInteraction(id, request.interactionId, {
        revision: request.revision,
        answer: request.answer,
        ...(request.rejectionReason === undefined ? {} : { rejectionReason: request.rejectionReason }),
        ...(request.approvalAnswer === undefined ? {} : { approvalAnswer: request.approvalAnswer }),
      });
      if (!stillCurrent()) return;
      // A multi-question request answers with its next step: the same request, a new DTO.
      if (!result.accepted) owner.replaceInteractionById(request.interactionId, { ...pending, interaction: result.interaction });
    } catch (error) {
      if (!stillCurrent()) return;
      if (error instanceof Term2ApiError && [409, 410].includes(error.status)) {
        const message =
          error.code && error.code in INTERACTION_CONFLICT_MESSAGES
            ? INTERACTION_CONFLICT_MESSAGES[error.code as keyof typeof INTERACTION_CONFLICT_MESSAGES]
            : 'The interaction changed; the latest session state was reloaded.';
        this.refresh();
        if (owner === this.#store && this.#sessionId === id) owner.setOverlay({ error: message });
        return;
      }
      if (this.#currentView().agent) {
        // A lost response is not a rejection. Re-read before offering an action. Never replay the answer.
        this.refresh();
        owner.setOverlay({ error: 'Couldn’t confirm your answer. Checking the latest request on your computer.' });
        return;
      }
      owner.setOverlay({ error: error instanceof Error ? error.message : 'Interaction was not accepted' });
    }
  }
}
