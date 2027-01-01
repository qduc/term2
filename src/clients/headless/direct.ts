/**
 * The direct headless client: one prompt over `DirectConnection`.
 *
 * Command acknowledgement is admission, never completion. The run stays on the
 * ordered event stream until the submitted turn's `turn_ended`, and every
 * failure path states what happened instead of reporting success. It never
 * opens storage or imports Session/Engine.
 */
import { randomUUID } from 'node:crypto';
import type { DirectConnection } from '../../host/in-process-direct-types.js';
import type { WireAdmission, WireBudgetEvidence, WireCommandResult, WireEvent } from '../../protocol/wire.js';
import { createHeadlessAnswerer } from './approvals.js';
import { createHeadlessOutput } from './output.js';
import { createHeadlessTaskLedger } from './task-ledger.js';
import type { DirectHeadlessOptions, DirectHeadlessOutcome, DirectHeadlessResult } from './types.js';

export { decideHeadlessApproval } from './approvals.js';

/** Bound for a session that will never settle the turn: the exit stays prompt. */
const QUEUE_SETTLE_WAIT_MS = 2000;
/**
 * Containment budget for the post-cancel read in `ensureTasksSettled`. A shell
 * is SIGKILLed after its 2s termination grace (`DEFAULT_TERMINATION_GRACE_MS`
 * in execute-shell.ts); the session still has to commit `task_finished`. Three
 * seconds covers that and no more. This is not a setting: `backgroundWaitTimeoutMs`
 * already bounds the drain, and a task that ignores cancel must not hold the
 * run past this grace. Past it, or if the stream ends, the run reports
 * settlement unconfirmed and leaves the task with the session. No second kill,
 * and no invented terminal.
 */
const SETTLEMENT_GRACE_MS = 3_000;
const DEFAULT_BACKGROUND_WAIT_MS = 60 * 60 * 1000;
const MAX_BACKGROUND_WAIT_MS = 24 * 60 * 60 * 1000;
/** Old non-interactive exit 2 terminal causes that are not context pauses. */
const BLOCKED_TERMINAL_CAUSES = new Set([
  'goal_check_unresolved',
  'completion_verification_blocked',
  'approval_refusal_limit',
]);
/** Identity carried by the one cursor-addressable admission/turn-start frame. */
function admissionIdentity(
  admission: WireAdmission,
): { readonly messageId: string; readonly turnId: string | null } | null {
  if (admission.kind === 'rejected') return null;
  if (admission.kind === 'duplicate') return admissionIdentity(admission.original);
  return {
    messageId: admission.messageId,
    turnId: admission.kind === 'started' ? admission.turnId ?? null : null,
  };
}

export async function runDirectHeadless(
  connection: DirectConnection,
  options: DirectHeadlessOptions,
): Promise<DirectHeadlessResult> {
  const sessionId = connection.sessionId;
  const requestedBackgroundWait = options.backgroundWaitTimeoutMs;
  const backgroundWaitTimeoutMs =
    requestedBackgroundWait === undefined || !Number.isFinite(requestedBackgroundWait)
      ? DEFAULT_BACKGROUND_WAIT_MS
      : Math.min(MAX_BACKGROUND_WAIT_MS, Math.max(1, Math.floor(requestedBackgroundWait)));
  const ledger = createHeadlessTaskLedger(connection.snapshot);
  const endedTurns = new Set<string>();
  for (const turn of connection.snapshot.turnResults ?? []) endedTurns.add(turn.turnId);
  if (connection.snapshot.terminal !== null) endedTurns.add(connection.snapshot.terminal.turnId);
  const requestId = options.requestId ?? `req_${randomUUID()}`;
  let targetTurnId: string | null = null;
  /** Turns this run admitted or started, including a silent drain. Clearing
   * `targetTurnId` does not forget the turn: its background task is still ours.
   */
  const ownedTurns = new Set<string>();
  const claimTurn = (turnId: string | null): void => {
    if (turnId !== null) ownedTurns.add(turnId);
    targetTurnId = turnId;
  };
  let lastTurnId: string | null = null;
  let background: { deadline: number; nextDrainAt: number; drainRequestId: string | null } | null = null;
  let wakeBackground: (() => void) | null = null;
  let abortedInBackground = false;
  let cancelSent = false;
  let abortedBeforeStart = false;
  const pendingCancels: Promise<unknown>[] = [];
  const cancelledTaskIds = new Set<string>();

  const presentation = createHeadlessOutput(options, sessionId);
  const { errorText } = presentation;
  const result = (outcome: DirectHeadlessOutcome, exitCode: number, final = ''): DirectHeadlessResult => {
    // A successful run already wrote it before `completed`; any other end writes it last.
    presentation.runSummary(outcome);
    return { exitCode, outcome, finalText: final, sessionId, turnId: lastTurnId ?? targetTurnId };
  };

  /** Headless never answers a run-budget check-in; it exits 2 without a grant. */
  const reportBudgetPause = (evidence?: WireBudgetEvidence): DirectHeadlessResult => {
    presentation.reportBudgetPause(evidence);
    return result('budget_paused', 2);
  };

  /**
   * Stop this run's turn and the background tasks whose parent turn it owns.
   * Another client's task is left running. An owned task that appears later is
   * included on the next call. The sends stay in flight until an accepted
   * terminal arrives or the settlement grace runs out; closing first drops the
   * cancel and the receipt.
   */
  const requestSettlement = (): readonly Promise<unknown>[] => {
    if (targetTurnId !== null && !cancelSent) {
      cancelSent = true;
      pendingCancels.push(connection.send({ type: 'cancel', expectedTurnId: targetTurnId }).catch(() => undefined));
    }
    for (const task of ledger.ownActive(ownedTurns)) {
      if (cancelledTaskIds.has(task.id)) continue;
      cancelledTaskIds.add(task.id);
      pendingCancels.push(
        connection.send({ type: 'task_control', taskId: task.id, action: 'cancel' }).catch(() => undefined),
      );
    }
    return pendingCancels;
  };

  // The session appends `queue_settled` just after a turn's terminal event; returning on the terminal event
  // could exit a daemon run before that last durable fact exists. Wait for it, bounded so a session that
  // will never settle the turn (faulted, closing) still exits promptly; a timeout or disconnect changes nothing.
  const settledResult = async (ended: DirectHeadlessResult): Promise<DirectHeadlessResult> => {
    options.onDecided?.(ended.outcome);
    if (lastTurnId !== null)
      await connection.acks
        ?.awaitSettled({ turnId: lastTurnId, timeoutMs: QUEUE_SETTLE_WAIT_MS })
        .catch(() => undefined);
    return ended;
  };

  const finish = (): Promise<DirectHeadlessResult> => {
    // Unlike Connect, a one-shot caller has no retry button after a silent response.
    if (presentation.missingReply) {
      errorText('The Assistant finished without a reply. Ask for the result without repeating the work.');
      return settledResult(result('failed', 1));
    }
    return settledResult(result('completed', 0, presentation.finish()));
  };

  // Old --json records are emitted only from exact native/public data. A missing
  // final window on an old/recovered terminal was already rebuilt read-only from
  // its accepted prefix when one exists; otherwise fail explicitly rather than
  // presenting a partial final/stream as legacy parity.

  const onAbort = (): void => {
    if (background !== null) {
      abortedInBackground = true;
      requestSettlement();
      wakeBackground?.();
      return;
    }
    if (targetTurnId === null) {
      // No turn to cancel yet. Detach and report cancellation; the app's host
      // shutdown owns any queued admission. Never cancel another turn by accident.
      abortedBeforeStart = true;
      connection.close();
      return;
    }
    if (cancelSent) return;
    cancelSent = true;
    void connection.send({ type: 'cancel' }).catch(() => undefined);
  };

  if (options.expectedSessionId !== undefined && options.expectedSessionId !== sessionId) {
    errorText(`Connection is for session ${sessionId}, not the requested ${options.expectedSessionId}.`, 'not_found');
    return result('error', 1);
  }
  if (connection.snapshot.pendingBudgets !== undefined && connection.snapshot.pendingBudgets.length > 0) {
    return reportBudgetPause(connection.snapshot.pendingBudgets[0]?.evidence);
  }
  if (options.signal?.aborted) return result('cancelled', 1);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  let iterator: AsyncIterator<WireEvent> | null = null;
  try {
    const answer = createHeadlessAnswerer(connection, options, errorText);

    // A resumed session may already be waiting on approvals. Settle them by the
    // same policy before submitting; a stale answer fails explicitly.
    for (const interaction of connection.snapshot.pendingInteractions) {
      if (!(await answer(interaction, true))) return result('failed', 1);
    }
    if (options.signal?.aborted) return result('cancelled', 1);

    let submitted: WireCommandResult;
    try {
      submitted = await connection.send({
        type: 'submit',
        requestId,
        text: options.prompt,
        origin: options.origin ?? { kind: 'cli' },
        ...(options.attachments !== undefined ? { attachments: options.attachments } : {}),
        ...(options.delivery !== undefined ? { delivery: options.delivery } : {}),
      });
    } catch (error) {
      errorText(error instanceof Error ? error.message : String(error));
      return result('error', 1);
    }
    if (!submitted.ok) {
      errorText(submitted.message, submitted.code);
      return result('error', 1);
    }
    if (submitted.kind !== 'admitted') {
      errorText(`Unexpected submit result: ${submitted.kind}.`, 'internal_error');
      return result('error', 1);
    }
    const admission: WireAdmission = submitted.admission;
    switch (admission.kind) {
      case 'rejected':
        errorText(`Session refused input: ${admission.reason}`, 'rejected');
        return result('error', 1);
      case 'duplicate':
        errorText('The request was already admitted; this run does not replay an earlier request.', 'request_conflict');
        return result('error', 1);
      case 'started':
        claimTurn(admission.turnId ?? null);
        break;
      case 'queued':
      case 'steering':
        // Admission is not a start. The matching turn_started names the message.
        break;
    }

    iterator = connection.events[Symbol.asyncIterator]();
    let pendingNext: Promise<IteratorResult<WireEvent>> | null = null;
    const nextEvent = (): Promise<IteratorResult<WireEvent>> => {
      if (pendingNext !== null) return pendingNext;
      // Retain the read until a caller consumes it, even if it resolves while
      // a poll has timed out and a drain command is being awaited.
      pendingNext = iterator!.next();
      return pendingNext;
    };
    // Every race arm has the same discriminator; a wake/timeout is not an iterator item.
    const waitEvent = async (
      ms: number,
    ): Promise<
      | { readonly kind: 'event'; readonly value: IteratorResult<WireEvent> }
      | { readonly kind: 'timeout' }
      | { readonly kind: 'wake' }
    > => {
      if (ms <= 0) return { kind: 'timeout' };
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake!: () => void;
      const wakePromise = new Promise<{ readonly kind: 'wake' }>((resolve) => {
        wake = () => resolve({ kind: 'wake' });
      });
      wakeBackground = wake;
      try {
        const waited = await Promise.race([
          nextEvent().then((value) => ({ kind: 'event' as const, value })),
          new Promise<{ readonly kind: 'timeout' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
          }),
          wakePromise,
        ]);
        if (waited.kind === 'event') pendingNext = null;
        return waited;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        wakeBackground = null;
      }
    };

    const forward = (event: WireEvent): void => {
      options.onEvent?.(event);
      presentation.observe(event, targetTurnId);
    };

    /**
     * Cancellation is not settlement. Read until this run's own background
     * tasks are accepted as terminal, or for `SETTLEMENT_GRACE_MS`, whichever
     * comes first. False means unconfirmed: the grace expired or the stream
     * ended. A wake keeps reading. Events are forwarded; an approval that
     * opens here is not answered. The process-level second interrupt remains
     * the force exit (`onDecided` is still unset).
     */
    const ensureTasksSettled = async (): Promise<boolean> => {
      const deadline = Date.now() + SETTLEMENT_GRACE_MS;
      for (;;) {
        if (ledger.ownActive(ownedTurns).length === 0 && ledger.ownExpects(ownedTurns).length === 0) return true;
        await Promise.all(requestSettlement());
        const waited = await waitEvent(deadline - Date.now());
        if (waited.kind === 'timeout') return false;
        if (waited.kind === 'wake') continue;
        if (waited.value.done) return false;
        const event = waited.value.value;
        if (event.sessionId !== sessionId) continue;
        forward(event);
        ledger.note(event);
        if (event.type === 'turn_ended' && event.turnId !== null && event.turnId === targetTurnId) {
          lastTurnId = event.turnId;
          endedTurns.add(event.turnId);
          targetTurnId = null;
        }
      }
    };

    const stillUnconfirmed = (confirmed: boolean): boolean =>
      !confirmed || ledger.ownActive(ownedTurns).length > 0 || ledger.ownExpects(ownedTurns).length > 0;

    const failBackground = async (message: string): Promise<DirectHeadlessResult> => {
      const confirmed = await ensureTasksSettled();
      const outstanding = ledger.ownActive(ownedTurns);
      const text = stillUnconfirmed(confirmed)
        ? message
        : message.replaceAll(' but task settlement is not confirmed', '');
      const details = ledger.detail(outstanding);
      errorText(`${text}${details.length > 0 ? ` Outstanding: ${details}` : ''}`);
      return settledResult(result(abortedInBackground || options.signal?.aborted ? 'cancelled' : 'error', 1));
    };

    /** Same unconfirmed note as the background phase, for a turn that never entered it. */
    const finishUnconfirmed = async (): Promise<void> => {
      const confirmed = await ensureTasksSettled();
      if (!stillUnconfirmed(confirmed)) return;
      const details = ledger.detail(ledger.ownActive(ownedTurns));
      errorText(
        `Cancellation was requested but task settlement is not confirmed.${
          details.length > 0 ? ` Outstanding: ${details}` : ''
        }`,
      );
    };

    /** Drain session notices and wait for this run's own background tasks. */
    const driveBackground = async (): Promise<DirectHeadlessResult | { readonly waitMs: number } | null> => {
      const phase = background;
      if (phase === null || targetTurnId !== null) return null;
      if (abortedInBackground || options.signal?.aborted) {
        return await failBackground(
          'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
        );
      }
      const now = Date.now();
      const pending = ledger.pendingNotices();
      const active = ledger.ownActive(ownedTurns);
      if (pending.length === 0 && active.length === 0 && ledger.ownExpects(ownedTurns).length === 0) return finish();
      if (now >= phase.deadline) {
        return await failBackground(
          `Background work did not finish within ${backgroundWaitTimeoutMs}ms; cancellation was requested but task settlement is not confirmed.`,
        );
      }
      if (pending.length > 0 && now >= phase.nextDrainAt) {
        const drainRequestId = phase.drainRequestId ?? `drain_${randomUUID()}`;
        phase.drainRequestId = drainRequestId;
        let drained: WireCommandResult;
        try {
          drained = await connection.send({ type: 'drain_background_notifications', requestId: drainRequestId });
        } catch (error) {
          return await failBackground(
            `Background notification drain failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!drained.ok) {
          return await failBackground(`Background notification drain was not admitted: ${drained.message}`);
        }
        if (drained.kind !== 'background_drain') {
          return await failBackground(`Unexpected background drain result: ${drained.kind}.`);
        }
        const result = drained.result;
        if (result.kind === 'started' || result.kind === 'duplicate') {
          phase.drainRequestId = null;
          phase.nextDrainAt = 0;
          if (!endedTurns.has(result.turnId)) {
            claimTurn(result.turnId);
            lastTurnId = result.turnId;
            presentation.resetTurn();
          }
          return null;
        }
        if (result.kind === 'empty') {
          // Session is authoritative: notices captured before this drain are no
          // longer deliverable (for example, a closed child question). Do not
          // discard notices that arrived while the request was in flight.
          ledger.retire(pending);
        }
        phase.drainRequestId = null;
        phase.nextDrainAt = Date.now() + 100;
      }
      const remaining = phase.deadline - Date.now();
      const untilDrain = phase.nextDrainAt - Date.now();
      return { waitMs: Math.max(0, Math.min(remaining, pending.length > 0 ? untilDrain : remaining)) };
    };

    let ready: IteratorResult<WireEvent> | null = null;
    for (;;) {
      if (background !== null && (abortedInBackground || options.signal?.aborted)) {
        return await failBackground(
          'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
        );
      }
      if (background !== null && targetTurnId === null) {
        const driven = await driveBackground();
        if (driven !== null) {
          if (!('waitMs' in driven)) return driven;
          const waited = await waitEvent(driven.waitMs);
          if (waited.kind === 'timeout') {
            // This wait can end at the next notification-drain poll, before
            // the total deadline. Let the driver check that deadline again.
            continue;
          }
          if (waited.kind === 'wake') {
            return await failBackground(
              'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
            );
          }
          ready = waited.value;
        } else {
          continue;
        }
      }
      if (ready === null) {
        if (background !== null) {
          const remaining = background.deadline - Date.now();
          if (remaining <= 0) {
            return await failBackground(
              `Background work did not finish within ${backgroundWaitTimeoutMs}ms; cancellation was requested but task settlement is not confirmed.`,
            );
          }
          const waited = await waitEvent(remaining);
          if (waited.kind === 'timeout') {
            return await failBackground(
              `Background work did not finish within ${backgroundWaitTimeoutMs}ms; cancellation was requested but task settlement is not confirmed.`,
            );
          }
          if (waited.kind === 'wake') {
            return await failBackground(
              'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
            );
          }
          ready = waited.value;
        } else {
          ready = await nextEvent();
          pendingNext = null;
        }
      }
      const next = ready;
      ready = null;
      if (next.done) {
        if (abortedInBackground || options.signal?.aborted) {
          return await failBackground(
            'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
          );
        }
        if (background !== null) {
          if (
            ledger.pendingNotices().length === 0 &&
            ledger.ownActive(ownedTurns).length === 0 &&
            ledger.ownExpects(ownedTurns).length === 0
          )
            return await finish();
          return await failBackground('Connection ended before background work settled.');
        }
        if (abortedBeforeStart || options.signal?.aborted) return result('cancelled', 1);
        errorText('Turn ended without a terminal event.');
        return result('failed', 1);
      }
      const event = next.value;
      if (event.sessionId !== sessionId) continue;
      options.onEvent?.(event);
      presentation.observe(event, targetTurnId);
      ledger.note(event);

      if (event.type === 'goal') {
        presentation.event(event, targetTurnId);
        continue;
      }
      if (
        event.type === 'background_notice_enqueued' ||
        event.type === 'background_notices_delivered' ||
        event.type === 'task_changed'
      ) {
        continue;
      }
      if (event.type === 'interaction_opened') {
        if (!(await answer(event.payload.interaction))) return result('failed', 1);
        continue;
      }
      if (event.type === 'budget_opened') {
        if (targetTurnId === null || event.payload.request.turnId === targetTurnId) {
          presentation.budgetEvidence(event.payload.request.evidence);
          return reportBudgetPause(event.payload.request.evidence);
        }
        continue;
      }

      if (event.type === 'error') {
        presentation.event(event, targetTurnId);
        if (event.seq === null && event.payload.scope === 'session') return result('error', 1);
        continue;
      }

      if (targetTurnId === null) {
        if (event.type === 'turn_started' && event.turnId !== null) {
          const admitted = event.payload.admission ? admissionIdentity(event.payload.admission) : null;
          const ours =
            event.payload.input.some((message) => message.id === admission.messageId) ||
            admitted?.messageId === admission.messageId;
          if (ours) claimTurn(event.turnId);
          continue;
        }
        if (event.type === 'admission') {
          const admitted = admissionIdentity(event.payload.admission);
          if (admitted?.messageId === admission.messageId) {
            claimTurn(admitted.turnId ?? event.turnId);
          }
          continue;
        }
        continue;
      }

      presentation.event(event, targetTurnId);
      if (event.type === 'turn_ended' && event.turnId === targetTurnId) {
        if (!presentation.endTurn(event)) return result('error', 1);
        lastTurnId = targetTurnId;
        if (targetTurnId !== null) endedTurns.add(targetTurnId);
        const outcome = event.payload.outcome;
        const terminalCause = event.payload.terminalCause;
        if (background !== null && (abortedInBackground || options.signal?.aborted)) {
          return await failBackground(
            'Background work interrupted; cancellation was requested but task settlement is not confirmed.',
          );
        }
        if (outcome !== 'cancelled' && terminalCause !== undefined && BLOCKED_TERMINAL_CAUSES.has(terminalCause)) {
          presentation.blockedNotice(event.payload.notice, terminalCause);
          await finishUnconfirmed();
          return await settledResult(result('blocked', 2, presentation.terminalText));
        }
        if (outcome === 'completed') {
          // Both formats use accepted terminal text for completion; already
          // streamed progress remains visible even when its attempt was withdrawn.
          presentation.completeTurn(event.payload.notice);
          background ??= { deadline: Date.now() + backgroundWaitTimeoutMs, nextDrainAt: 0, drainRequestId: null };
          targetTurnId = null;
          background.nextDrainAt = 0;
          background.drainRequestId = null;
          continue;
        }
        // A cancelled, interrupted or failed turn stops background tasks whose
        // parent turn this run owns, then reads until they settle or the grace ends.
        await finishUnconfirmed();
        if (outcome === 'cancelled') return await settledResult(result('cancelled', 1));
        if (outcome === 'interrupted') {
          if (event.payload.error) errorText(event.payload.error.message, event.payload.error.kind);
          else errorText('Turn interrupted.');
          return await settledResult(result('interrupted', 1));
        }
        return await settledResult(
          result(...presentation.failure(event.payload.error?.message ?? 'Turn failed.', event.payload.error?.kind)),
        );
      }
    }
  } catch (error) {
    errorText(error instanceof Error ? error.message : String(error));
    return result('error', 1);
  } finally {
    // Every return above that waits for queue_settled is `return await`: a bare `return promise` would run
    // this close first, and closing rejects the pending settle wait, so the run would exit before the fact lands.
    options.signal?.removeEventListener('abort', onAbort);
    if (options.closeConnection !== false) connection.close();
    if (iterator) await iterator.return?.();
  }
}
