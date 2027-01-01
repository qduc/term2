/** The only inbound wire-to-domain translation. No engine/bridge execution or second writer. */
import { commandStatus, nativeCommandRequest, publicCommandResult } from './command-receipts.js';
import type { DirectTaskControlResult } from '../session/background/background-types.js';
import type { DirectQueueMutation } from '../session/queue-types.js';
import type { DirectSession, DirectSubmission } from '../session/facade-types.js';
import type { BudgetDecision } from '../engine/types.js';
import type { TurnId } from '../engine/index.js';
import type { InteractionRequestId } from '../tools/index.js';
import type { DirectCommandCapabilities } from './capabilities.js';
import type { AnswerResult } from '../session/types.js';
import { serializeQuestionAnswers } from './questions.js';
import type { WireAnswerProvenance, WireCommand, WireCommandResult, WireDecision } from './wire.js';
import { DirectProtocolError } from './errors.js';
import { parseWireCommand } from './parse.js';

/** Convert failures without disclosing unexpected runtime exception text to remote clients. */
export async function applyDirectCommand(
  session: DirectSession,
  input: unknown,
  capabilities: DirectCommandCapabilities = {},
): Promise<WireCommandResult> {
  let command: WireCommand | undefined;
  try {
    command = parseWireCommand(input);
    return await dispatch(session, command, capabilities);
  } catch (error) {
    const identity = command && 'commandId' in command ? { commandId: command.commandId } : {};
    if (error instanceof DirectProtocolError)
      return { ok: false, code: error.code, message: error.message, ...identity };
    const message = error instanceof Error ? error.message : 'Session command failed.';
    return { ok: false, code: 'internal_error', message, ...identity };
  }
}
const accepted = { ok: true, kind: 'accepted' } as const;
function requireOperation<T>(operation: T | undefined, name: string): T {
  if (!operation) throw new DirectProtocolError('unavailable', `Session operation is unavailable: ${name}`);
  return operation;
}
async function dispatch(
  session: DirectSession,
  command: WireCommand,
  operations: DirectCommandCapabilities,
): Promise<WireCommandResult> {
  switch (command.type) {
    case 'submit': {
      const request: DirectSubmission = {
        clientRequestId: command.requestId,
        content: [{ type: 'text', text: command.text }, ...(command.attachments ?? [])],
        ...(command.origin ? { origin: command.origin } : {}),
      };
      const delivery = command.delivery ?? 'auto';
      const admission = await session.submitWithDelivery(
        {
          ...request,
          delivery,
          ...(command.steerOrFollowUpTurnId ? { steerOrFollowUpTurnId: command.steerOrFollowUpTurnId as TurnId } : {}),
        },
        command.expectedSteerTurnId as TurnId | undefined,
      );
      return { ok: true, kind: 'admitted', admission };
    }
    case 'answer': {
      const answer = await answerInteraction(
        session,
        command.requestId,
        command.decision,
        operations,
        command.provenance,
      );
      return answerResult(answer);
    }
    case 'take_over_review':
      return answerResult(session.takeOverReview(command.requestId as InteractionRequestId));
    case 'answer_budget':
      return answerResult(
        session.answerBudget(
          command.requestId as InteractionRequestId,
          command.decision as BudgetDecision,
          command.provenance,
        ),
      );
    case 'cancel':
      if (command.expectedTurnId !== undefined) {
        return {
          ok: true,
          kind: 'abort',
          result: session.abort(
            command.expectedTurnId as TurnId,
            command.discardQueue,
            command.returnSteers,
            command.expectedQueueRevision,
          ),
        };
      }
      if (command.target?.kind === 'task')
        return taskResult(
          operations.controlTask
            ? await operations.controlTask(command.target.id, 'cancel')
            : session.requestTaskStop(command.target.id),
        );
      session.cancel(command.target);
      return accepted;
    case 'retry':
    case 'compact':
    case 'configure':
    case 'rewind':
    case 'edit_retry':
    case 'rollover':
      return publicCommandResult(command.commandId, await session.command(nativeCommandRequest(command)));
    case 'command_status':
      return commandStatus(session, command.commandId);
    case 'command_revision':
      return { ok: true, kind: 'command_revision', revision: session.commandRevision() };
    case 'drain_background_notifications': {
      const result = await session.drainBackgroundNotifications(command.requestId);
      return result.kind === 'not_admitting'
        ? { ok: false, code: 'not_admitting', message: result.reason }
        : { ok: true, kind: 'background_drain', result: structuredClone(result) };
    }
    case 'queue_edit':
      return queueResult(
        await session.editQueue(
          command.messageId,
          {
            text: command.text,
            ...(command.attachments !== undefined ? { attachments: command.attachments } : {}),
          },
          command.expectedQueueRevision,
        ),
      );
    case 'queue_retract':
      return queueResult(await session.retractQueue(command.messageId, command.expectedQueueRevision));
    case 'queue_resume':
      return queueResult(await session.resumeQueue(command.expectedQueueRevision));
    case 'queue_discard':
      return queueResult(await session.discardQueue(command.expectedQueueRevision));
    case 'task_control':
      return taskResult(
        command.action === 'cancel' && !operations.controlTask
          ? session.requestTaskStop(command.taskId)
          : await requireOperation(operations.controlTask, 'task_control').call(
              operations,
              command.taskId,
              command.action,
            ),
      );
    case 'list_rewind_targets':
      return {
        ok: true,
        kind: 'rewind_targets',
        targets: session
          .rewindTargets()
          .map(({ id, messageId, label, discardedTurns, discardedReplies, imageCount }) => ({
            id,
            messageId,
            label,
            discardedTurns,
            discardedReplies,
            imageCount,
          })),
      };
    case 'reset':
      return {
        ok: true,
        kind: 'session_changed',
        ...(await requireOperation(operations.reset, 'reset').call(operations, command.keepGoal !== false)),
      };
    case 'preview':
      // Term2 no longer holds a send for confirmation. A TUI from before that change still asks first, and
      // may be attached to a newer daemon, so answer that there is nothing to confirm.
      return { ok: true, kind: 'preview', notices: [], requiresConfirmation: false };
  }
}

function answerResult(answer: AnswerResult): WireCommandResult {
  if (answer.kind === 'accepted') return accepted;
  if (answer.kind === 'stale')
    return { ok: false, code: 'stale_interaction', message: 'Interaction is no longer answerable.' };
  return { ok: false, code: 'rejected', message: 'Interaction resolution was not accepted.' };
}
/** Structured question serialization is not effect authority: the final specific-target
 * resolution still goes through the actual synchronous Session answer operation.
 */
async function answerInteraction(
  session: DirectSession,
  requestId: string,
  decision: WireDecision,
  operations: DirectCommandCapabilities,
  provenance?: WireAnswerProvenance,
): Promise<AnswerResult> {
  // A scoped grant is an allow carrying the exact scope; Session accepts only one the request offered.
  if (decision.kind === 'grant')
    return session.answer(
      requestId as InteractionRequestId,
      {
        kind: 'allow',
        grant: decision.grant,
        ...(decision.stopAfterApprovalResolution !== undefined
          ? { stopAfterApprovalResolution: decision.stopAfterApprovalResolution }
          : {}),
      },
      provenance,
    );
  if (decision.kind === 'answers') {
    const capture = session.capture(() => undefined);
    const request = capture.state.pendingInteractions.find((request) => request.requestId === requestId);
    capture.unsubscribe();
    if (!request) return { kind: 'stale' };
    const answer = serializeQuestionAnswers(request, decision.answers);
    return session.answer(
      requestId as InteractionRequestId,
      {
        kind: 'answer',
        answer,
        ...(decision.stopAfterApprovalResolution !== undefined
          ? { stopAfterApprovalResolution: decision.stopAfterApprovalResolution }
          : {}),
      },
      provenance,
    );
  }
  if (decision.kind === 'decline')
    return session.answer(
      requestId as InteractionRequestId,
      {
        kind: 'answer',
        answer: 'User declined to answer.',
        ...(decision.stopAfterApprovalResolution !== undefined
          ? { stopAfterApprovalResolution: decision.stopAfterApprovalResolution }
          : {}),
      },
      provenance,
    );
  return session.answer(requestId as InteractionRequestId, decision, provenance);
}

/** Planner outcomes are effects only after the owning Session has durably accepted them. */
function queueResult(result: DirectQueueMutation): WireCommandResult {
  if (result.kind === 'accepted' || result.kind === 'no_op') return accepted;
  if (result.kind === 'stale')
    return { ok: false, code: 'too_late', message: 'The queue changed. Review the current queue before trying again.' };
  if (result.kind === 'too_late')
    return { ok: false, code: 'too_late', message: 'Queued input is no longer editable or retractable.' };
  return { ok: false, code: 'invalid_command', message: 'Queue mutation was rejected.' };
}

function taskResult(result: DirectTaskControlResult | { readonly ok: true }): WireCommandResult {
  if (result.ok) return accepted;
  return {
    ok: false,
    code: result.code === 'not_found' ? 'not_found' : 'rejected',
    message: `Task control rejected: ${result.code}`,
  };
}
