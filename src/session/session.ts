/** Live host facade over one direct Conversation. Only that Conversation writes facts. */
import { randomUUID } from 'node:crypto';
import { codexQuotaEvent } from '../model/provider-quota.js';
import type { TurnId } from '../engine/index.js';
import type { ModelError, ModelRef } from '../model/index.js';
import type { Workspace } from '../tools/index.js';
import type { Conversation, Turn, TurnRequest } from './types.js';
import type {
  DirectAdmission,
  DirectCancelTarget,
  DirectSession,
  DirectSessionCapture,
  DirectSessionReplayCapture,
  DirectSessionUpdate,
  DirectSubmission,
} from './facade-types.js';
import type { Fact, FactLine } from './facts.js';
import { isHumanMessageFact } from './context.js';
import { recoverDirectFinalWindow } from './final.js';
import type { ConversationLog } from './log.js';
import { pendingDirectNotifications } from './notices/notifications.js';
import { activeTaskStatus } from './activity.js';
import type { EditorSource } from './editor/edit-history.js';
import { replay } from './replay.js';
import { initialDirectState, interruptedDirectState, reduceDirectFact, type DirectPublicState } from './state.js';

type DirectDurableUpdate = Extract<DirectSessionUpdate, { readonly type: 'fact' }>;
type DirectTransient = Extract<DirectSessionUpdate, { type: 'transient' }>['event'];
export type DirectLiveCapture = Omit<DirectSessionCapture, 'state'> & {
  readonly state: DirectPublicState;
  /** Real accepted-log cursor at the same cut as state, not publication position. */
  readonly seq: number;
};
export type DirectCatchUp = DirectSessionReplayCapture & { readonly state: DirectPublicState };
export interface DirectLiveSession extends DirectSession {
  /** Store-internal read under the live writer. Consume synchronously at this cut. */
  editorSource(): EditorSource | undefined;
  /** In-memory count and selection. Does not copy the transcript. */
  listingHints(): {
    readonly messageCount: number;
    readonly model: ModelRef;
    readonly workspace: Workspace;
  };
  capture(listener: (update: DirectSessionUpdate) => void): DirectLiveCapture;
  /** Durable catch-up then live updates. State is the final cut, never a snapshot to prepend to replay.
   * Reopened-interruption and other live-only state must be synchronized from that final state.
   */
  captureFrom(fromSeq: number, listener: (update: DirectSessionUpdate) => void): DirectCatchUp;
}
export type DirectSessionOptions = {
  readonly id: string;
  readonly workspace: Workspace;
  readonly model: ModelRef;
  readonly log: ConversationLog;
  readonly entries: readonly FactLine[];
  readonly request: Omit<TurnRequest, 'input' | 'model' | 'submission'>;
  /** Constructs the real direct conversation with this observing log, never another writer. */
  readonly attach: (log: ConversationLog, publish: (event: DirectTransient) => void) => Conversation;
  readonly dispose?: () => void | Promise<void>;
  readonly released?: () => void;
};

type Subscriber = { readonly after: number; readonly listener: (update: DirectSessionUpdate) => void };
type Active = { readonly turn: Turn; readonly done: Promise<void> };

/**
 * Owns one semantic-stream drain, admission exclusion and an atomic publication cut.
 * The observing log delegates every append before updating state; it never appends on its own.
 * Accepted turn_started submission metadata rebuilds admissions and duplicate/conflict identity on open.
 */
export function createDirectSession(options: DirectSessionOptions): DirectLiveSession {
  let state = initialDirectState(options.id, options.workspace, options.model);
  const durable: DirectDurableUpdate[] = [];
  let position = 0;
  let seq = 0;
  /** When the person last spoke, from the same accepted facts the log holds. */
  let lastHumanAt: string | undefined;
  let active: Active | null = null;
  let closing = false;
  const commands = new Set<Promise<unknown>>();
  let closingPromise: Promise<void> | undefined;
  let fault: ModelError | null = null;
  const subscribers = new Set<Subscriber>();
  const pending: DirectSessionUpdate[] = [];
  let scheduled = false;
  let automaticDelivery = false;
  let deliveryScheduled = false;

  // Replayed entries get positions in this runtime's projection order; these
  // are not historical ordinals from the process that originally wrote them.
  // Every root terminal window is a read-only projection from its accepted
  // prefix, including audit facts before history replacement/rotation.
  const acceptedFacts: Fact[] = [];
  // A window reads only its own turn's facts (and its cost records), so replay keeps them by turn
  // instead of rescanning the whole history at every turn end.
  const factsByTurn = new Map<string, Fact[]>();
  for (const entry of options.entries) {
    let fact = entry.fact;
    if (fact.type === 'turn_ended' && fact.finalWindow === undefined) {
      const finalWindow = recoverDirectFinalWindow(factsByTurn.get(fact.turnId) ?? [], fact);
      if (finalWindow !== undefined) fact = { ...fact, finalWindow };
    }
    if (isHumanMessageFact(fact, state.queue.records)) lastHumanAt = entry.at;
    state = reduceDirectFact(state, fact, entry.seq);
    seq = entry.seq;
    durable.push({ type: 'fact', position: ++position, seq: entry.seq, at: entry.at, fact });
    acceptedFacts.push(fact);
    for (const key of new Set([
      ...('turnId' in fact && typeof fact.turnId === 'string' ? [fact.turnId] : []),
      ...(fact.type === 'request_cost_recorded' ? [fact.rootTurnId] : []),
    ])) {
      const bucket = factsByTurn.get(key);
      if (bucket) bucket.push(fact);
      else factsByTurn.set(key, [fact]);
    }
  }
  // Reuse replay's queue projection for the accepted reopen prefix so read-only attach
  // agrees with ConversationJournal.recover() without refolding on every snapshot.
  const reopenedQueue =
    state.queue.active || (state.queue.pending.length > 0 && !state.queue.pause)
      ? replay(acceptedFacts).queue
      : undefined;
  let reopened = true;
  const publicState = () =>
    reopened && !fault
      ? { ...interruptedDirectState(state, 'reopen'), ...(reopenedQueue ? { queue: reopenedQueue } : {}) }
      : state;

  // Deferring delivery until append returns keeps callbacks outside the writer's
  // acceptance stack. Capture can still see the new state/cursor synchronously.
  const publish = (update: DirectSessionUpdate): void => {
    pending.push(update);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      try {
        while (pending.length) {
          const next = pending.shift()!;
          for (const subscriber of [...subscribers]) {
            if (!subscribers.has(subscriber) || next.position <= subscriber.after) continue;
            try {
              // Published updates are immutable once handed out; subscribers share one object.
              subscriber.listener(next);
            } catch {
              // A failed observer is detached, never allowed to poison accepted work
              // or prevent another connection from receiving the same ordered update.
              subscribers.delete(subscriber);
            }
          }
        }
      } finally {
        scheduled = false;
      }
    });
  };
  const publishState = (): void => publish({ type: 'state', position: ++position, state: publicState() });
  const publishTransient = (event: DirectTransient): void =>
    publish({ type: 'transient', position: ++position, event });
  const observedLog: ConversationLog = {
    get path() {
      return options.log.path;
    },
    append(facts) {
      const accepted = JSON.parse(JSON.stringify(facts)) as Fact[];
      // A recovered active turn's synthetic terminal can lack a window because
      // older repair facts never carried one. Project the window read-only from
      // the accepted prefix; persist the original fact unchanged.
      const projected: Fact[] = [];
      for (const fact of accepted) {
        let next = fact;
        if (fact.type === 'turn_ended' && fact.finalWindow === undefined) {
          const finalWindow = recoverDirectFinalWindow([...acceptedFacts, ...projected], fact);
          if (finalWindow !== undefined) next = { ...fact, finalWindow };
        }
        projected.push(next);
      }
      // Invalid projections fail before disk mutation; install/publication happen
      // only after the sole underlying writer has accepted the complete batch.
      let candidate = state;
      const human: boolean[] = [];
      for (const [index, fact] of projected.entries()) {
        human.push(isHumanMessageFact(fact, candidate.queue.records));
        candidate = reduceDirectFact(candidate, fact, seq + index + 1);
      }
      const lines = options.log.append(accepted);
      state = candidate;
      for (const fact of accepted) acceptedFacts.push(fact);
      reopened = false;
      for (const [index, line] of lines.entries()) {
        seq = line.seq;
        if (human[index]) lastHumanAt = line.at;
        const update: DirectDurableUpdate = {
          type: 'fact',
          position: ++position,
          seq: line.seq,
          at: line.at,
          fact: projected[index] ?? line.fact,
        };
        durable.push(update);
        publish(update);
      }
      if (accepted.some((fact) => fact.type === 'background_notice_enqueued')) scheduleBackgroundDelivery();
      return lines;
    },
    close: () => options.log.close(),
  };
  const conversation = options.attach(observedLog, publishTransient);
  const requestSettings = () => conversation.currentRequest({ ...options.request, model: options.model });

  const recordFault = (error: unknown): void => {
    fault = { kind: 'provider', message: error instanceof Error ? error.message : String(error), retryable: false };
    const turnId = state.sessionFault?.turnId ?? state.activeTurnId;
    state = { ...interruptedDirectState(state, 'writer_fault'), sessionFault: { turnId, error: fault } };
    publishState();
  };
  const drain = async (turn: Turn, admittedTurnId: TurnId): Promise<void> => {
    try {
      let terminal = false;
      for await (const event of turn.events) {
        if (event.type === 'provider_status') {
          const quota = codexQuotaEvent(event);
          if (quota) {
            state = {
              ...state,
              codexQuota: quota.quota ?? undefined,
              ...(quota.fiveHourQuota !== undefined ? { codexFiveHourQuota: quota.fiveHourQuota ?? undefined } : {}),
            };
            publishTransient(quota);
          }
        }
        if (event.type === 'retrying') {
          const toolName = event.retryType === 'upstream' ? 'turn' : 'conversation';
          // Keep the DTO's former key order: toolName before retryType.
          const { retryType, ...rest } = event;
          publishTransient({ ...rest, toolName, retryType });
        }
        if (event.type === 'tool_call_streaming_delta') {
          const { turnId: _engineTurnId, ...progress } = event;
          publishTransient({ ...progress, owner: { kind: 'root', turnId: admittedTurnId } });
        } else if (event.type === 'reasoning_delta' || event.type === 'tool_progress') {
          if (event.type === 'reasoning_delta') state = { ...state, reasoning: state.reasoning + event.delta };
          publishTransient(event);
        }
        if (event.type === 'turn_ended') {
          terminal = true;
          // A poisoned writer's failed terminal is semantic only, never a fake fact.
          if (
            event.result.kind === 'failed' &&
            (state.terminal?.turnId !== admittedTurnId || state.terminal.outcome !== 'failed')
          ) {
            recordFault(event.result.error.message);
          }
        }
      }
      if (!terminal) throw new Error(`conversation ${options.id} ended without a terminal event`);
      active = null; // actual iterator completion is the Session completion barrier
      if (!closing && !fault) {
        const outcome = state.terminal?.turnId === admittedTurnId ? state.terminal.outcome : 'interrupted';
        conversation.queue({ kind: 'settled', turnId: admittedTurnId, outcome });
      }
      // A tool's accepted request is consumed only after its SAME physical
      // iterator and queue settlement, before another queued root can dispatch.
      const rollover = !closing && !fault ? conversation.rolloverAtBoundary(admittedTurnId) : undefined;
      if (rollover) await executeCommand(rollover);
      publishState();
      if (!closing && !fault) advance();
    } catch (error) {
      turn.cancel();
      recordFault(error);
      // Keep admission/close ownership: cleanup was not proved by this broken stream.
      throw error;
    }
  };
  const startDrain = (turn: Turn, admittedTurnId: TurnId): void => {
    const done = Promise.resolve().then(() => drain(turn, admittedTurnId));
    active = { turn, done };
    // close() still observes this rejection. Avoid an unhandled rejection while
    // the owner is waiting for a client to request shutdown.
    void done.catch(() => {});
  };
  const capture = (listener: Subscriber['listener']): DirectLiveCapture => {
    const subscriber = { after: position, listener };
    const snapshot = publicState();
    subscribers.add(subscriber);
    return {
      state: snapshot,
      position,
      seq,
      unsubscribe: () => {
        subscribers.delete(subscriber);
      },
    };
  };

  const advance = (): void => {
    if (active || closing || fault) return;
    const started = conversation.advanceQueue(requestSettings());
    if (started) startDrain(started.turn, started.turnId);
    else scheduleBackgroundDelivery();
  };
  function scheduleBackgroundDelivery(): void {
    if (!automaticDelivery || deliveryScheduled) return;
    deliveryScheduled = true;
    // No reentrant append from the journal's accepted-notice callback. Queue and
    // cleanup own the foreground until their own boundaries have settled.
    queueMicrotask(() => {
      deliveryScheduled = false;
      if (active || closing || fault) return;
      // A recovered session can be interrupted even with no active root in the log.
      const current = publicState();
      if (current.status !== 'idle' || current.activeTurnId) return;
      const { active: running, pause, pending } = current.queue;
      if (running || pause || pending.length || !pendingDirectNotifications(current.notifications).length) return;
      try {
        drainBackgroundNotifications(`drain_${randomUUID()}`);
      } catch (error) {
        recordFault(error);
      }
    });
  }
  function drainBackgroundNotifications(clientRequestId: string) {
    if (closing || fault) return { kind: 'not_admitting' as const, reason: fault?.message ?? 'Session is closed' };
    const { result, started } = conversation.drainBackgroundNotifications(clientRequestId, requestSettings());
    if (started) startDrain(started.turn, started.turnId);
    return result;
  }
  const executeCommand = (
    request: import('./commands/command-types.js').DirectCommandRequest,
  ): Promise<import('./commands/command-types.js').DirectCommandResult> => {
    if (closing || fault)
      return Promise.resolve({ kind: 'not_admitting' as const, reason: fault?.message ?? 'Session is closed' });
    // Conversation acquires ownership synchronously, before this await. The
    // existing facade drain remains the only semantic-stream reader.
    const operation = conversation
      .command(structuredClone(request), requestSettings(), async () => {
        if (active) await active.done;
      })
      .then(({ result, started }) => {
        if (started) {
          if (closing) started.turn.cancel();
          startDrain(started.turn, started.turnId);
        } else if (!closing && !fault) advance();
        publishState();
        return structuredClone(result);
      })
      .catch((error) => {
        recordFault(error);
        throw error;
      });
    commands.add(operation);
    void operation.finally(() => commands.delete(operation)).catch(() => {});
    return operation;
  };

  const submit = async (
    request: import('./queue-types.js').DirectQueueSubmission,
    expectedSteerTurnId?: TurnId,
  ): Promise<DirectAdmission> => {
    const invalid = validateSubmission(request);
    if (invalid) return { kind: 'rejected', clientRequestId: request.clientRequestId, reason: invalid };
    if (closing || fault)
      return {
        kind: 'rejected',
        clientRequestId: request.clientRequestId,
        reason: fault?.message ?? 'session is closed',
      };
    try {
      const result = conversation.submit(structuredClone(request), requestSettings(), expectedSteerTurnId);
      if (result.started) startDrain(result.started.turn, result.started.turnId);
      publishState();
      return structuredClone(result.admission);
    } catch (error) {
      recordFault(error);
      return { kind: 'rejected', clientRequestId: request.clientRequestId, reason: fault!.message };
    }
  };
  const mutate = async (command: import('./queue-types.js').DirectQueueCommand) => {
    if (closing || fault) return { kind: 'rejected' as const, reason: 'invalid' as const };
    const result = conversation.queue(command);
    advance();
    return result;
  };
  return {
    id: options.id,
    acceptedHistory: () => conversation.acceptedHistory(),
    editorSource() {
      const cut = publicState();
      if (
        active ||
        commands.size ||
        closing ||
        fault ||
        cut.status !== 'idle' ||
        cut.activeTurnId ||
        cut.pendingInteractions.length ||
        cut.pendingBudgets.length ||
        cut.tasks.some((task) => activeTaskStatus(task.status)) ||
        cut.queue.active ||
        cut.queue.pending.length
      )
        return;
      return {
        revision: `${conversation.commandRevision()}:${seq}`,
        readHistory: conversation.acceptedHistory,
        facts: acceptedFacts,
        state: cut,
      };
    },
    configureTaskCheckIn: (target, policy) => conversation.configureTaskCheckIn(target, policy),
    enableBackgroundNotificationDelivery() {
      if (automaticDelivery) return;
      automaticDelivery = true;
      scheduleBackgroundDelivery();
    },
    async drainBackgroundNotifications(clientRequestId) {
      return structuredClone(drainBackgroundNotifications(clientRequestId));
    },
    rewindTargets: () => conversation.rewindTargets(),
    commandRevision: () => conversation.commandRevision(),
    command: executeCommand,
    submit,
    submitWithDelivery: submit,
    editQueue: (messageId, edit, expectedQueueRevision) =>
      mutate({ kind: 'edit', messageId, edit, expectedQueueRevision }),
    retractQueue: (messageId, expectedQueueRevision) => mutate({ kind: 'retract', messageId, expectedQueueRevision }),
    resumeQueue: (expectedQueueRevision) => mutate({ kind: 'resume', expectedQueueRevision }),
    discardQueue: (expectedQueueRevision) => mutate({ kind: 'discard', expectedQueueRevision }),
    abort: (expectedTurnId, discardQueue, returnSteers, expectedQueueRevision) =>
      conversation.abort(expectedTurnId, discardQueue, returnSteers, expectedQueueRevision),
    answerBudget: (requestId, decision, provenance) => conversation.answerBudget(requestId, decision, provenance),
    setGoal: (generation, goal, source) => conversation.setGoal(generation, goal, source),
    answer(requestId, decision, provenance) {
      if (closing || fault) return { kind: 'stale' };
      return conversation.answer(requestId, structuredClone(decision), provenance);
    },
    takeOverReview(requestId) {
      if (closing || fault) return { kind: 'stale' };
      return conversation.takeOverReview(requestId);
    },
    requestTaskStop: (taskId) => conversation.tasks.requestStop(taskId),
    listingHints() {
      const current = publicState();
      return {
        messageCount: current.messages.length,
        model: current.configuration?.configuration.model ?? current.model,
        workspace: current.workspace,
      };
    },
    cancel(target?: DirectCancelTarget) {
      if (target?.kind === 'task') {
        conversation.tasks.requestStop(target.id);
        return;
      }
      conversation.cancelCommand();
      conversation.queue({ kind: 'cancel', ...(state.activeTurnId ? { turnId: state.activeTurnId } : {}) });
      if (!state.queue.active) active?.turn.cancel();
      advance();
    },
    acceptedSequence: () => seq,
    lastHumanMessageAt: () => lastHumanAt,
    capture,
    captureFrom(fromSeq, listener) {
      if (!Number.isSafeInteger(fromSeq) || fromSeq < 0 || fromSeq > seq)
        throw new Error(`invalid direct log cursor ${fromSeq}`);
      // No await or callbacks between this replay cut and capture's registration.
      const replay = durable.slice(fromSeq);
      return { ...capture(listener), replay };
    },
    close() {
      if (closingPromise) return closingPromise;
      closing = true;
      conversation.cancelCommand();
      closingPromise = (async () => {
        // A budget check-in is a settled request boundary, not a parked run.
        // Stop it durably and let the engine accept its interrupted terminal;
        // cancellation here would instead mislabel the budget stop as cancelled.
        const budgetWaits = publicState().pendingBudgets;
        let stoppingBudget = false;
        if (!fault && active) {
          for (const wait of budgetWaits) {
            const answer = conversation.answerBudget(wait.requestId, { kind: 'stop' }, { source: 'system' });
            stoppingBudget ||= answer.kind === 'accepted';
          }
        }
        if (!stoppingBudget) active?.turn.cancel();
        if (commands.size) await Promise.allSettled([...commands]);
        const failures: unknown[] = [];
        try {
          if (active) await active.done;
        } catch (error) {
          failures.push(error);
        }
        // Semantic finalization can fail after the engine drains. Only the
        // Conversation owns proof that all physical work has stopped.
        try {
          await conversation.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          await options.dispose?.();
        } catch (error) {
          failures.push(error);
        }
        state = { ...state, status: 'closed', pendingInteractions: [], activeTurnId: null };
        publishState();
        queueMicrotask(() => subscribers.clear());
        try {
          options.released?.();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length > 1) throw new AggregateError(failures, 'direct Session shutdown and cleanup failed');
        if (failures.length) throw failures[0];
      })();
      return closingPromise;
    },
  };
}

function validateSubmission(request: DirectSubmission): string | null {
  if (typeof request.clientRequestId !== 'string' || !request.clientRequestId.trim())
    return 'clientRequestId must not be empty';
  if (!Array.isArray(request.content) || !request.content.length) return 'content must not be empty';
  for (const part of request.content) {
    if (!part || typeof part !== 'object') return 'unsupported content part';
    if (part.type === 'text' && typeof part.text === 'string') continue;
    if (part.type === 'image' && typeof part.mediaType === 'string' && typeof part.data === 'string') continue;
    return 'unsupported content part';
  }
  if (!request.content.some((part) => part.type === 'image' || (part.type === 'text' && part.text.trim())))
    return 'content must not be blank';
  return null;
}
