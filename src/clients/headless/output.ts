/** Stateful presentation of one headless run. Owns legacy JSON ordering and
 * streamed/final text reconciliation, never admission, cancellation or task life.
 */
import type { WireBudgetEvidence, WireEvent, WireFinalWindow } from '../../protocol/wire.js';
import { rejectionLine, retryLine, toolStartLine } from './format.js';
import {
  formatGoalClosedByCheck,
  legacyCommandMessages,
  legacyFinalResponse,
  legacyReasoningDelta,
  legacyRequestCostUpdate,
  legacyRetry,
  legacyRunBudget,
  legacyAcceptedUsage,
  legacyTextDelta,
  legacyToolDispatched,
  legacyToolStarted,
  legacyToolCallStreamingDelta,
  legacyUsageUpdate,
} from '../../protocol/json.js';
import type { DirectHeadlessOptions, HeadlessIo } from './types.js';
import { displaySessionId } from '../../protocol/session-id.js';
import { createRunSummary } from './run-summary.js';

const RECOVERABLE_ERROR_KINDS = new Set([
  'context_overflow',
  'request_input_limit',
  'context_compaction_hard_fit',
  'provider_context_overflow',
  'context_paused',
]);

/** Create one presenter per connection run. Its terminal method refuses a
 * missing accepted final window rather than emitting a partial legacy final.
 */
export function createHeadlessOutput(options: DirectHeadlessOptions, storedId: string) {
  // Recovery text and JSON name the session as legacy does: the bare UUID.
  const sessionId = displaySessionId(storedId);
  const io = options.io ?? { stdout: process.stdout, stderr: process.stderr };
  const output = options.output ?? 'plain';
  const quiet = options.quiet ?? false;
  const messagesOnly = options.messagesOnly && output === 'plain';
  // Keep the last visible message across worker wake-ups, not just within one turn.
  let lastMessageId: string | undefined;
  function writeText(id: string, text: string) {
    if (!text) return;
    if (messagesOnly && lastMessageId !== undefined && lastMessageId !== id) io.stdout.write('\n\n');
    io.stdout.write(text);
    lastMessageId = id;
  }
  const reportedErrors = new Set<string>();
  const emittedCommandMessageIds = new Set<string>();
  const legacyRequestIds = new Map<string, string>();
  let nextLegacyRequestId = 0;
  const legacyRequestId = (nativeId: string): string => {
    const existing = legacyRequestIds.get(nativeId);
    if (existing !== undefined) return existing;
    const assigned = `req-${++nextLegacyRequestId}`;
    legacyRequestIds.set(nativeId, assigned);
    return assigned;
  };
  const pendingUsageUpdates: ReturnType<typeof legacyUsageUpdate>[] = [];
  const pendingLegacyToolStarts = new Map<string, Extract<WireEvent, { readonly type: 'tool_called' }>>();
  let completedText = '';
  let legacyCompletedText = '';
  let terminalText = '';
  /** Per-message streamed length, so a completed message writes only its missing suffix. */
  const streamedByMessage = new Map<string, number>();
  /** Exact text observed from this message's first delta in the current target turn. */
  const streamedTextByMessage = new Map<string, string>();
  const json = (record: unknown): void => {
    io.stdout.write(`${JSON.stringify(record)}\n`);
  };
  const summary = createRunSummary();
  let summaryEmitted = false;
  /** First measurement failure; the summary then reports only that, never partial numbers. */
  let summaryError: string | undefined;
  const measurementError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  /** The one run_summary record; `completed` stays the last line of a successful run. Measurement
   * never affects the run: a failure to observe, build or serialize writes the error variant. */
  const runSummary = (outcome: string): void => {
    if (output !== 'json' || summaryEmitted) return;
    summaryEmitted = true;
    let line: string;
    try {
      if (summaryError !== undefined) throw new Error(summaryError);
      line = JSON.stringify(summary.build({ sessionId, outcome }));
    } catch (error) {
      line = JSON.stringify({ type: 'run_summary', version: 1, sessionId, outcome, error: measurementError(error) });
    }
    io.stdout.write(`${line}\n`);
  };
  if (output === 'json')
    json({
      type: 'session_start',
      ...(options.profileMetadata ?? {}),
    });

  const errorText = (message: string, code?: string): void => {
    if (output === 'json') {
      json({ type: 'error', message, error: message, ...(code === undefined ? {} : { code }) });
      return;
    }
    if (reportedErrors.has(message)) return;
    reportedErrors.add(message);
    io.stderr.write(`error ${message}\n`);
  };

  const reportBudgetPause = (evidence?: WireBudgetEvidence): void => {
    // Session disposal currently closes the pending budget as a system stop.
    // Do not promise an interactive review that does not exist.
    const recovery = `Run budget paused. Work and completed results are retained, but this one-shot run cannot leave the budget request open: exiting closes it as a system stop. Resume with --resume ${sessionId} to inspect the stopped turn; budget review and extension are not available in headless. --auto-approve only approves tools.`;
    if (output === 'json') {
      json({
        type: 'run_budget_paused',
        code: 'run_budget_paused',
        sessionId,
        ...(evidence === undefined ? {} : { evidence }),
        recovery,
      });
    } else {
      io.stderr.write(`${recovery}\n`);
    }
  };
  const policyOpenedInteractions = new Set<string>();
  return {
    get terminalText() {
      return terminalText;
    },
    errorText,
    reportBudgetPause,
    /** Every event of the run's session, before any turn filter, so between-turn child spend is counted. */
    observe(event: WireEvent, targetTurnId: string | null): void {
      if (options.sessionHandlesHeadlessApprovals === true) {
        if (event.type === 'interaction_opened') {
          policyOpenedInteractions.add(event.payload.interaction.requestId);
        } else if (
          event.type === 'interaction_resolved' &&
          policyOpenedInteractions.delete(event.payload.requestId) &&
          event.payload.provenance?.source === 'policy' &&
          event.payload.resolution.kind === 'deny' &&
          options.autoApprove === true
        ) {
          if (output === 'json') json({ type: 'approval_rejected', reason: event.payload.resolution.reason });
          else io.stderr.write(rejectionLine(event.payload.resolution.reason));
        }
      }
      if (output !== 'json' || summaryError !== undefined) return;
      try {
        summary.observe(event, targetTurnId);
      } catch (error) {
        summaryError = measurementError(error);
      }
    },
    runSummary,
    budgetEvidence(evidence: WireBudgetEvidence): void {
      if (output === 'json') json(legacyRunBudget(evidence));
    },
    resetTurn(): void {
      terminalText = '';
      streamedByMessage.clear();
      streamedTextByMessage.clear();
    },
    /** `notice`: the turn's host notice (unattended refusals, the workspace snapshot), written to stderr. */
    completeTurn(notice?: string): void {
      if (notice !== undefined && output === 'plain' && !quiet) io.stderr.write(`${notice}\n`);
      // Progress already written to stdout is not the accepted answer. In
      // particular, an empty retry must not fall back to its withdrawn attempt.
      completedText = terminalText;
    },
    get missingReply(): boolean {
      return !!messagesOnly && lastMessageId === undefined;
    },
    finish(): string {
      if (output === 'plain') {
        if (!messagesOnly || lastMessageId !== undefined) io.stdout.write('\n');
      } else {
        runSummary('completed');
        json({ type: 'completed', finalText: legacyCompletedText });
      }
      return completedText;
    },
    event(event: WireEvent, targetTurnId: string | null): void {
      if (event.type === 'goal') {
        const { goal, source } = event.payload;
        if (source === 'goal_check' && goal?.status === 'achieved') {
          io.stderr.write(
            `${formatGoalClosedByCheck({
              id: goal.id,
              outcome: goal.text,
              status: 'achieved',
              ...(goal.successCriteria ? { successCriteria: goal.successCriteria } : {}),
            })}\n`,
          );
        }
        return;
      }
      const forTurn = event.turnId === targetTurnId;
      switch (event.type) {
        case 'text_delta':
          if (!forTurn) break;
          streamedByMessage.set(
            event.payload.messageId,
            (streamedByMessage.get(event.payload.messageId) ?? 0) + event.payload.delta.length,
          );
          {
            const fullText = (streamedTextByMessage.get(event.payload.messageId) ?? '') + event.payload.delta;
            streamedTextByMessage.set(event.payload.messageId, fullText);
            if (output === 'plain') writeText(event.payload.messageId, event.payload.delta);
            else json(legacyTextDelta(event, fullText));
          }
          break;
        case 'reasoning_delta':
          if (!forTurn) break;
          if (output === 'json') json(legacyReasoningDelta(event));
          else if (options.showReasoning === true) io.stderr.write(event.payload.delta);
          break;
        case 'tool_call_streaming_delta':
          if (forTurn && output === 'json') json(legacyToolCallStreamingDelta(event));
          break;
        case 'request_cost_recorded':
          if (
            output === 'json' &&
            (event.payload.turnId === targetTurnId || event.payload.rootTurnId === targetTurnId)
          ) {
            json(legacyRequestCostUpdate(event, legacyRequestId(event.payload.record.requestId)));
            if (event.payload.record.usage !== undefined) json(legacyUsageUpdate(event.payload.record.usage));
            // A usage fact for this settlement may have arrived first; publish it
            // now, at the live request boundary, together with the cost record.
            for (const usage of pendingUsageUpdates.splice(0)) json(usage);
          }
          break;
        case 'usage':
          if (forTurn && output === 'json') pendingUsageUpdates.push(legacyAcceptedUsage(event.payload.usage));
          break;
        case 'tool_finished':
          if (!forTurn || output !== 'json') break;
          {
            const pending = pendingLegacyToolStarts.get(event.payload.executionId);
            if (pending !== undefined) {
              pendingLegacyToolStarts.delete(event.payload.executionId);
              const record = legacyToolStarted(pending);
              if (record !== undefined) json(record);
            }
          }
          for (const message of legacyCommandMessages(event, {
            providerCallId: true,
            onSourceId: (id) => emittedCommandMessageIds.add(id),
          }))
            json(message);
          break;
        case 'message': {
          if (!forTurn) break;
          const message = event.payload.message;
          if (message.role === 'assistant' && message.presentation?.withdrawn === true) {
            // A cut stream's partial text stays on stdout (it cannot be unwritten), but
            // the retried answer must not run on from it mid-word: end the abandoned
            // line and say why on stderr. `streamedByMessage` drops the key so a
            // repeated withdrawal of the same draft writes nothing more.
            const streamed = streamedByMessage.get(message.id) ?? 0;
            streamedByMessage.delete(message.id);
            if (output === 'plain' && streamed > 0) {
              io.stdout.write('\n');
              if (!quiet) io.stderr.write('[retry] The response was interrupted; restarting it from the beginning.\n');
            }
            break;
          }
          if (message.role !== 'assistant' || message.draft === true) break;
          const key = event.payload.replacesDraftId ?? message.id;
          const streamed = streamedByMessage.get(key) ?? 0;
          if (output === 'plain' && message.text.length > streamed) {
            writeText(key, message.text.slice(streamed));
          }
          streamedByMessage.set(key, Math.max(streamed, message.text.length));
          break;
        }
        case 'tool_called':
          // Announce root calls before approval/dispatch; run_code children are not root diagnostics.
          if (
            forTurn &&
            output === 'plain' &&
            !quiet &&
            !messagesOnly &&
            event.payload.tool.parentExecutionId === undefined
          )
            io.stderr.write(toolStartLine(event.payload.tool));
          // The old tool_started boundary was the dispatched call, after its settled
          // request cost. Hold the real planned-call DTO until the matching physical
          // start (or a result/terminal fallback); never synthesize or drop it.
          if (forTurn && output === 'json') pendingLegacyToolStarts.set(event.payload.tool.executionId, event);
          break;
        case 'tool_started':
          if (forTurn && output === 'json') {
            const pending = pendingLegacyToolStarts.get(event.payload.tool.executionId);
            if (pending !== undefined) {
              pendingLegacyToolStarts.delete(event.payload.tool.executionId);
              const record = legacyToolStarted(pending);
              if (record !== undefined) json(record);
            }
            const record = legacyToolDispatched(event);
            if (record !== undefined) json(record);
          }
          break;
        case 'retrying':
          if (forTurn && output === 'plain' && !quiet) io.stderr.write(retryLine(event.payload));
          if (forTurn && output === 'json') {
            const record = legacyRetry(event);
            if (record !== undefined) json(record);
          }
          break;
        case 'budget_observed':
          if (forTurn && output === 'json') json(legacyRunBudget(event.payload.evidence));
          break;
        case 'notice':
          if (forTurn && output === 'plain' && !quiet) {
            io.stderr.write(`[${event.payload.kind}] ${event.payload.message}\n`);
          }
          break;
        case 'subagent':
          if (forTurn) {
            renderNested(
              event.payload.agentId,
              event.payload.role,
              event.payload.event,
              output,
              io,
              reportedErrors,
              quiet || !!messagesOnly,
            );
          }
          break;
        case 'error':
          reportEventError(reportedErrors, io, event.payload.error.message, output, event.payload.error.kind);
          break;
        default:
          break;
      }
    },
    /** Report a failed terminal, preserving resumable-context exit semantics. */
    failure(tagged: string, nativeKind: string | undefined): ['failed' | 'context_paused', number] {
      // A `<code>: ` prefix names legacy's error code; legacy shows the message without it.
      const prefix = /^([a-z_]+): /.exec(tagged)?.[1];
      const coded = prefix !== undefined && RECOVERABLE_ERROR_KINDS.has(prefix);
      const message = coded ? tagged.slice(prefix.length + 2) : tagged;
      const kind = coded ? prefix : nativeKind;
      const recoverable = kind !== undefined && RECOVERABLE_ERROR_KINDS.has(kind);
      if (!recoverable) {
        errorText(message, kind);
        return ['failed', 1];
      }
      // Legacy publishes a context failure as an error event, then reports it again on exit.
      if (output === 'json') json({ type: 'error', message, code: kind });
      else io.stderr.write(`error ${message}\n`);
      const recovery = `Work is retained. Resume with --resume ${sessionId} after reviewing the context limit.`;
      if (output === 'json') {
        io.stdout.write(
          `${JSON.stringify({
            type: 'context_paused',
            error: message,
            code: kind,
            sessionId,
            recovery,
          })}\n`,
        );
      } else {
        io.stderr.write(`error ${message}\n${recovery}\n`);
      }
      return ['context_paused', 2];
    },
    blockedNotice(notice: string | undefined, terminalCause: string): void {
      if (notice === undefined) return;
      // Keep the accepted model answer and render the host's notice separately.
      if (output !== 'json' && terminalCause === 'completion_verification_blocked') io.stdout.write(`\n\n${notice}`);
      else io.stderr.write(`${notice}\n`);
    },
    endTurn(event: Extract<WireEvent, { type: 'turn_ended' }>): boolean {
      terminalText = event.payload.outcome === 'completed' ? event.payload.finalText ?? '' : '';
      if (output === 'json') {
        for (const pending of pendingLegacyToolStarts.values()) {
          const record = legacyToolStarted(pending);
          if (record !== undefined) json(record);
        }
        pendingLegacyToolStarts.clear();
        for (const usage of pendingUsageUpdates.splice(0)) json(usage);
        const window = event.payload.finalWindow;
        if (window === undefined) {
          json({
            type: 'error',
            code: 'legacy_final_window_unavailable',
            message: 'Accepted terminal has no final window; refusing to emit a partial legacy --json final.',
            error: 'Accepted terminal has no final window; refusing to emit a partial legacy --json final.',
          });
          return false;
        }
        const failed = event.payload.outcome === 'failed';
        const finalRecord = legacyFinalResponse(
          failed ? withoutUnacceptedText(window) : window,
          emittedCommandMessageIds,
          legacyRequestId,
        );
        json(finalRecord);
        if (event.payload.outcome === 'completed') legacyCompletedText = finalRecord.finalText;
      }
      return true;
    },
  };
}

/**
 * A failed turn still emits `final` for the usage and costs scripts read from it, but it has no answer: its
 * finalText is empty, and text a model step streamed without being accepted (`evidence: 'text_delta'`) is left
 * out of turnItems; the deltas already carried it. Accepted items of earlier steps stay.
 */
function withoutUnacceptedText(window: WireFinalWindow): WireFinalWindow {
  const items = window.items.filter((entry) => entry.evidence !== 'text_delta');
  return { ...window, items, record: { ...window.record, finalText: '', turnItems: items.map(({ item }) => item) } };
}

function reportEventError(
  reported: Set<string>,
  io: HeadlessIo,
  message: string,
  output: 'plain' | 'json',
  kind?: string,
): void {
  if (output === 'json') {
    io.stdout.write(
      `${JSON.stringify({ type: 'error', message, error: message, ...(kind === undefined ? {} : { kind }) })}\n`,
    );
    return;
  }
  if (reported.has(message)) return;
  reported.add(message);
  io.stderr.write(`error ${message}\n`);
}

/** Nested subagent lines keep the old stderr labels; everything else stays nested. */
function renderNested(
  agentId: string,
  role: string | undefined,
  event: WireEvent,
  output: 'plain' | 'json',
  io: HeadlessIo,
  reported: Set<string>,
  quiet: boolean,
): void {
  if (output === 'json' || quiet) return;
  const label = role === undefined ? '[subagent]' : `[subagent: ${role}]`;
  switch (event.type) {
    case 'tool_started':
      io.stderr.write(`${label} ${toolStartLine(event.payload.tool).replace(/^\[tool\]\s*/, '')}`);
      break;
    case 'retrying':
      io.stderr.write(retryLine(event.payload, agentId));
      break;
    case 'error':
      reportEventError(reported, io, event.payload.error.message, output);
      break;
    default:
      break;
  }
}
