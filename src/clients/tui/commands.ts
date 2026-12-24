import { randomUUID } from 'node:crypto';
import type { TuiConnection } from './integration.js';
import type {
  WireCommand,
  WireCommandReceipt,
  WireCommandResult,
  WireContent,
  WireBudgetDecision,
  WireDecision,
  WireSubmission,
} from '../../protocol/wire.js';

/**
 * How long the TUI holds its input for the accepted batch of a command the session already answered. The
 * batch follows the answer on the same ordered stream, so this only runs out if the stream is broken; the
 * answer stands either way, so a deadline here ends the hold, never the command.
 */
const ACK_HOLD_MS = 5_000;

let ackedCommands = 0;
/** How many of this client's own commands (submits, native commands) have had their accepted batch applied. */
export const ackedCommandCount = (): number => ackedCommands;
/**
 * A queued-message edit was answered and the composer left edit mode. An edit carries no request id, so no accepted
 * batch names it, and the draft it restores replaces whatever was typed since Enter: counting it lets a harness
 * wait for that instant, the first at which typing is safe.
 */
export const noteQueueEditApplied = (): void => {
  ackedCommands++;
};

/** Read-your-writes: resolves once the accepted batch carrying `id` is applied to the connection's state. */
async function acknowledged(connection: TuiConnection, id: string): Promise<void> {
  try {
    await connection.acks?.awaitAccepted(id, { timeoutMs: ACK_HOLD_MS });
    ackedCommands++;
  } catch {
    // Timed out, rejected (the result already said so) or disconnected (the reconnect path reports it).
  }
}

export class WireCommandFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}
function requireAccepted(result: WireCommandResult): void {
  if (!result.ok) throw new WireCommandFailure(result.code, result.message);
  if (result.kind !== 'accepted') throw new Error(`Unexpected command response: ${result.kind}`);
}

/** Submit a fresh message; a successful admission is not turn completion. */
export async function submitText(
  connection: TuiConnection,
  text: string,
  attachments: readonly WireContent[] = [],
  delivery: WireSubmission['delivery'] = 'auto',
  steerOrFollowUpTurnId?: string,
  requestId = randomUUID(),
  skill?: { readonly name: string; readonly request: string },
): Promise<void> {
  const result = await connection.send({
    type: 'submit',
    requestId,
    text,
    delivery,
    ...(steerOrFollowUpTurnId && delivery === 'steer' ? { steerOrFollowUpTurnId } : {}),
    ...(attachments.length ? { attachments } : {}),
    origin: { kind: 'tui', ...(skill ? { skill } : {}) },
  });
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  if (result.kind !== 'admitted') throw new Error(`Unexpected submit response: ${result.kind}`);
  const admission = result.admission.kind === 'duplicate' ? result.admission.original : result.admission;
  if (admission.kind === 'rejected') {
    if (admission.reason === 'steer_target_stopped')
      throw new WireCommandFailure('steer_target_stopped', 'The turn stopped; your message is back in the input.');
    throw new Error(admission.reason);
  }
  // Admission is the session's answer; the queued row exists once the batch carrying this request is applied.
  // A duplicate's batch predates this call and may predate the connection, so it has nothing to wait for.
  if (result.admission.kind !== 'duplicate') await acknowledged(connection, requestId);
}

/**
 * Ask the session whether this exact draft needs human confirmation (input surge or
 * large uncached input). Returns the notice to show, or null when it may be sent.
 * A preview failure throws: an unavailable preview is never an allow decision.
 */
export async function previewConfirmation(
  connection: TuiConnection,
  text: string,
  attachments: readonly WireContent[] = [],
): Promise<string | null> {
  return (await previewSendHold(connection, text, attachments))?.message ?? null;
}

/** What a held send shows: legacy's input-surge or large-uncached prompt when the session names one. */
export type SendHold = {
  readonly message: string;
  /** Legacy's InputSurgeConfirmationPrompt reason. */
  readonly surge?: string;
  /** Legacy's LargeUncachedConfirmationPrompt; the guard's estimate feeds the status bar. */
  readonly largeTokens?: number;
};

export async function previewSendHold(
  connection: TuiConnection,
  text: string,
  attachments: readonly WireContent[] = [],
): Promise<SendHold | null> {
  const result = await connection.send({ type: 'preview', text, ...(attachments.length ? { attachments } : {}) });
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  if (result.kind !== 'preview') throw new Error(`Unexpected preview response: ${result.kind}`);
  if (!result.requiresConfirmation) return null;
  const message = result.notices.map((notice) => notice.message).join(' ') || 'Confirmation required before sending.';
  const surge = result.notices.find((notice) => notice.kind === 'input_surge');
  if (surge) return { message, surge: surge.message };
  const large = result.notices.find((notice) => notice.kind === 'large_uncached_input');
  return large?.estimatedTokens !== undefined ? { message, largeTokens: large.estimatedTokens } : { message };
}

/** Resolve exactly the identified pending request through the direct protocol. */
export async function answerInteraction(
  connection: TuiConnection,
  requestId: string,
  decision: WireDecision,
): Promise<void> {
  requireAccepted(await connection.send({ type: 'answer', requestId, decision, provenance: { source: 'user' } }));
}

/** Cancel once; returned steer content is the exact batch accepted by Session. */
export async function cancelForegroundWithSteers(
  connection: TuiConnection,
  expectedTurnId?: string,
  expectedQueueRevision?: number,
): Promise<{
  readonly message: string;
  /** Accepted and aborted cancels are routine. The composer drops those lines. Refusals stay visible. */
  readonly routine: boolean;
  readonly returnedSteers: readonly {
    readonly messageId: string;
    readonly clientRequestId: string;
    readonly content: readonly WireContent[];
  }[];
}> {
  const result = await connection.send({
    type: 'cancel',
    ...(expectedTurnId ? { expectedTurnId, discardQueue: false, returnSteers: true, expectedQueueRevision } : {}),
  });
  if (!result.ok) throw new WireCommandFailure(result.code, result.message);
  if (result.kind === 'accepted') return { message: 'Cancellation requested.', routine: true, returnedSteers: [] };
  if (result.kind !== 'abort') throw new Error(`Unexpected cancellation response: ${result.kind}`);
  if (result.result.kind === 'aborted') {
    const returnedSteers = result.result.returnedSteers ?? [];
    return {
      message: `Cancellation requested for ${result.result.turnId}; cleanup may still be running.`,
      routine: true,
      returnedSteers,
    };
  }
  return {
    message: `Cancellation ${result.result.kind.replace('_', ' ')}${
      result.result.reason ? `: ${result.result.reason}` : '.'
    }`,
    routine: false,
    returnedSteers: [],
  };
}

/** Compatibility helper: request cancellation without consuming returned draft content. */
export async function cancelForeground(connection: TuiConnection, expectedTurnId?: string): Promise<string> {
  const result = await connection.send({
    type: 'cancel',
    ...(expectedTurnId ? { expectedTurnId, discardQueue: false } : {}),
  });
  if (!result.ok) throw new WireCommandFailure(result.code, result.message);
  if (result.kind === 'accepted') return 'Cancellation requested.';
  if (result.kind !== 'abort') throw new Error(`Unexpected cancellation response: ${result.kind}`);
  if (result.result.kind === 'aborted')
    return `Cancellation requested for ${result.result.turnId}; cleanup may still be running.${
      result.result.discardedMessageIds.length
        ? ` Discarded queued messages: ${result.result.discardedMessageIds.join(', ')}.`
        : ''
    }`;
  return `Cancellation ${result.result.kind.replace('_', ' ')}${
    result.result.reason ? `: ${result.result.reason}` : '.'
  }`;
}

/** Resolve the exact budget request using explicit human provenance. */
export async function answerBudget(
  connection: TuiConnection,
  requestId: string,
  decision: WireBudgetDecision,
): Promise<void> {
  requireAccepted(
    await connection.send({ type: 'answer_budget', requestId, decision, provenance: { source: 'user' } }),
  );
}

/** A single keyed invocation is sent once; transport uncertainty never triggers a repeat. */
export type NativeReceiptResult =
  | { readonly kind: 'pending'; readonly receipt: WireCommandReceipt }
  | { readonly kind: 'finished'; readonly receipt: WireCommandReceipt }
  | {
      readonly kind: 'rejected' | 'interrupted' | 'error' | 'uncertain';
      readonly commandId: string;
      readonly message: string;
      readonly receipt?: WireCommandReceipt;
    };

type NativeCommand = Extract<WireCommand, { type: 'retry' | 'compact' | 'configure' | 'rewind' | 'rollover' }>;

/** Preserve the caller's invocation identity even when transport loses its reply. */
export async function sendNativeCommand(
  connection: TuiConnection,
  command: NativeCommand,
): Promise<NativeReceiptResult> {
  try {
    const result = await connection.send(command);
    // A replayed receipt's batch predates this call; a fresh one is applied before the caller reads state.
    if (result.ok && !('replayed' in result && result.replayed)) await acknowledged(connection, command.commandId);
    return nativeResult(command.commandId, result);
  } catch (error) {
    return {
      kind: 'uncertain',
      commandId: command.commandId,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function nativeResult(commandId: string, result: WireCommandResult): NativeReceiptResult {
  if (!result.ok)
    return {
      kind:
        result.code === 'command_rejected'
          ? 'rejected'
          : result.code === 'command_interrupted'
          ? 'interrupted'
          : ['request_conflict', 'not_admitting', 'forbidden', 'invalid_command'].includes(result.code)
          ? 'error'
          : 'uncertain',
      commandId,
      message: `${result.code}: ${result.message}`,
      ...('receipt' in result ? { receipt: result.receipt } : {}),
    };
  if (result.kind === 'command_pending') return { kind: 'pending', receipt: result.receipt };
  if (result.kind === 'command_finished') return { kind: 'finished', receipt: result.receipt };
  return { kind: 'uncertain', commandId, message: `Unexpected response: ${result.kind}` };
}

/** Read only; never re-execute a command when its status is unknown or absent. */
export async function commandStatus(connection: TuiConnection, commandId: string): Promise<NativeReceiptResult> {
  try {
    return nativeResult(commandId, await connection.send({ type: 'command_status', commandId }));
  } catch (error) {
    return { kind: 'uncertain', commandId, message: error instanceof Error ? error.message : String(error) };
  }
}

export function receiptNotice(result: NativeReceiptResult): string {
  if (result.kind === 'pending')
    return `Command ${result.receipt.request.commandId} pending (not completed); do not repeat it.`;
  if (result.kind === 'finished') {
    const { request, outcome } = result.receipt;
    return `Command ${request.commandId} finished: ${outcome?.kind ?? 'outcome unavailable'}.`;
  }
  return `Command ${result.commandId} ${result.kind}: ${result.message}${
    result.kind === 'uncertain' || result.kind === 'interrupted'
      ? ' Outcome may be unknown; do not repeat blindly.'
      : ''
  }`;
}

function directCommandNotice(result: NativeReceiptResult): string {
  if (result.kind === 'rejected' || result.kind === 'error') throw new Error(receiptNotice(result));
  if (result.kind === 'finished' && result.receipt.outcome?.kind === 'retried') return 'Retrying.';
  return receiptNotice(result);
}

/** Handle direct slash operations without treating a pending receipt as success. */
export async function directSlashCommand(
  connection: TuiConnection,
  input: string,
  notice: (text: string) => void,
  expectedRevision?: string,
): Promise<string | null> {
  const commandId = randomUUID();
  switch (input.trim()) {
    case '/compact': {
      // Legacy compact-command.ts announces at once, then adds the outcome as a second line.
      notice('Compacting context...');
      const result = await sendNativeCommand(connection, {
        type: 'compact',
        commandId,
        expectedRevision,
        admission: 'idle',
      });
      // Legacy's manual-compaction and compact-command wording, word for word.
      const outcome = result.kind === 'finished' || result.kind === 'rejected' ? result.receipt?.outcome : undefined;
      if (outcome?.kind === 'compacted')
        return outcome.tokensBefore === undefined
          ? 'Context compacted locally.'
          : `Context compacted locally (was ${outcome.tokensBefore} tokens; the next response reports the new size).`;
      if (result.kind === 'rejected' || result.kind === 'error') {
        const message = outcome?.kind === 'rejected' ? outcome.message : result.message.replace(/^[a-z_]+: /, '');
        // Legacy manual-compaction.ts's texts.
        const blocked = /^Compaction did not replace history: ([a-z_]+)\.$/.exec(message)?.[1];
        if (blocked === 'no_complete_cold_turn')
          return 'Nothing to compact: at least one complete cold turn is required.';
        return blocked ? `Context compaction was blocked: ${blocked}.` : `Context compaction failed: ${message}`;
      }
      return receiptNotice(result);
    }
    case '/retry-turn':
    case '/retry-tool': {
      const tool = input.trim() === '/retry-tool';
      const result = await sendNativeCommand(connection, {
        type: 'retry',
        commandId,
        target: tool ? 'tool' : 'turn',
        expectedRevision,
        admission: 'idle',
      });
      // Legacy retry-tool-command.ts / retry-failed-turn-command.ts: silent on success, one line when nothing ran.
      if (result.kind === 'finished' && result.receipt.outcome?.kind === 'retried') return '';
      if (result.kind === 'rejected') return tool ? 'No tool call to retry.' : 'Retry did not produce a new response.';
      return directCommandNotice(result);
    }
    default:
      return null;
  }
}

/**
 * A manual /compact runs as long as a model turn, so it does not hold the composer (#221).
 * Its summary request shows as the active turn, but that maintenance turn takes no steers:
 * while one is in flight, a steer is sent as `auto`, which the session queues behind the
 * command and runs against the compacted context. Counted rather than flagged, so a second
 * /compact refused as busy does not end the first one's window.
 */
export function compactTracker() {
  let inFlight = 0;
  return {
    /** Start /compact; 'Compacting context...' shows at once and its outcome as a later notice. */
    start(connection: TuiConnection, command: string, notice: (text: string) => void, expectedRevision?: string): void {
      inFlight += 1;
      void directSlashCommand(connection, command, notice, expectedRevision)
        .then(
          (text) => text !== null && notice(text),
          (error: unknown) => notice(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => (inFlight -= 1));
    },
    delivery(requested: WireSubmission['delivery']): WireSubmission['delivery'] {
      return inFlight > 0 && requested === 'steer' ? 'auto' : requested;
    },
  };
}

/** Perform a typed queued-message operation; unavailable remains an error. */
export async function queueAction(
  connection: TuiConnection,
  action: 'edit' | 'retract' | 'resume' | 'discard',
  expectedQueueRevision: number | undefined,
  messageId?: string,
  text?: string,
  attachments?: readonly WireContent[],
): Promise<void> {
  switch (action) {
    case 'edit':
      if (!messageId || text === undefined) throw new Error('A queued message and replacement text are required.');
      requireAccepted(
        await connection.send({
          type: 'queue_edit',
          expectedQueueRevision,
          messageId,
          text,
          ...(attachments !== undefined ? { attachments } : {}),
        }),
      );
      return;
    case 'retract':
      if (!messageId) throw new Error('Select a queued message.');
      requireAccepted(await connection.send({ type: 'queue_retract', messageId, expectedQueueRevision }));
      return;
    case 'resume':
      requireAccepted(await connection.send({ type: 'queue_resume', expectedQueueRevision }));
      return;
    case 'discard':
      requireAccepted(await connection.send({ type: 'queue_discard', expectedQueueRevision }));
      return;
  }
}

/** Query the real rewind targets; unavailable or malformed replies are errors. */
export async function listRewindTargets(connection: TuiConnection) {
  const result = await connection.send({ type: 'list_rewind_targets' });
  if (!result.ok) throw new WireCommandFailure(result.code, result.message);
  if (result.kind !== 'rewind_targets') throw new Error(`Unexpected rewind targets response: ${result.kind}`);
  return result.targets;
}

/** Reset has a direct successor response; rollover uses the keyed native command. */
export async function resetSession(connection: TuiConnection): Promise<string> {
  const result = await connection.send({ type: 'reset' });
  if (!result.ok) throw new WireCommandFailure(result.code, result.message);
  if (result.kind !== 'session_changed') throw new Error(`Unexpected session response: ${result.kind}`);
  return result.sessionId;
}

/** Request a specific task operation; an acknowledgement is not task completion. */
export async function controlTask(
  connection: TuiConnection,
  taskId: string,
  action: 'cancel' | 'check_in' | 'foreground' | 'background',
): Promise<void> {
  requireAccepted(await connection.send({ type: 'task_control', taskId, action }));
}
