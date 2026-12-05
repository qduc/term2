/**
 * How an external agent's run reads in Term2's vocabulary (docs/plans/subagents/acp-external-agents.md §4.6): the
 * outcome of its last prompt, a step's stop reason, the refusal-continuation prompt, the output cap, a prompt's usage
 * as a subscription cost record, and the canonical form an approval binds.
 */
import type { NestedRunResult } from '../../tools/index.js';
import type { Item, ItemId, ModelError, StopReason } from '../../model/index.js';
import type { TurnId } from '../../engine/index.js';
import { computeModelCost, type ModelRequestCost } from '../../shared/cost/model-cost.js';
import { directTaskError } from '../background/background-types.js';
import { backgroundInteractionError } from '../branches.js';
import type { ExternalAgentEvent, ExternalAgentExit, ExternalStop } from './external-agent-port.js';

/**
 * How a finished run reads, first cause first: a failure the driver recorded, a background interaction nobody could
 * answer, a cancel, a driver error, the refusal limit, else how the last prompt ended (`stopOutcome`). The run's
 * protected-path warnings (design §4.3 "Protected links") ride on the notice whatever the outcome.
 */
export function runOutcome(end: {
  readonly failure: ModelError | undefined;
  readonly settledOnInteraction: { readonly kind: 'approval' | 'question'; readonly toolName: string } | undefined;
  readonly aborted: boolean;
  readonly driverError: unknown;
  readonly refusalReport: string | undefined;
  readonly result: ExternalStop | undefined;
  readonly exit: ExternalAgentExit | undefined;
  readonly personRefusal: string | undefined;
}): { outcome: NestedRunResult['outcome']; notice?: string } {
  const read: { outcome: NestedRunResult['outcome']; notice?: string } = end.failure
    ? { outcome: { kind: 'failed', error: end.failure } }
    : end.settledOnInteraction
    ? { outcome: { kind: 'failed', error: backgroundInteractionError(end.settledOnInteraction) } }
    : end.aborted
    ? { outcome: { kind: 'cancelled' } }
    : end.driverError !== undefined
    ? { outcome: { kind: 'failed', error: directTaskError(end.driverError) } }
    : end.refusalReport
    ? { outcome: { kind: 'interrupted', terminalCause: 'approval_refusal_limit' }, notice: end.refusalReport }
    : stopOutcome(end.result, end.exit, end.personRefusal);
  if (!end.exit?.tampering?.length) return read;
  const warning = `Warning: ${end.exit.tampering.join(' ')}`;
  return { ...read, notice: read.notice ? `${read.notice}\n\n${warning}` : warning };
}

function stopOutcome(
  result: ExternalStop | undefined,
  exit: ExternalAgentExit | undefined,
  personRefusal: string | undefined,
): { outcome: NestedRunResult['outcome']; notice?: string } {
  const failed = (message: string, kind: ModelError['kind'] = 'provider') => ({
    outcome: { kind: 'failed' as const, error: { kind, message, retryable: false } },
  });
  if (!result) {
    const tail = exit?.stderrTail.trim();
    return failed(`The external agent's connection was lost${tail ? `:\n${tail}` : '.'}`, 'network');
  }
  switch (result.stop) {
    case 'end_turn':
      return {
        outcome: { kind: 'completed' },
        ...(personRefusal ? { notice: `The user rejected an action, so the run ended: ${personRefusal}` } : {}),
      };
    case 'cancelled':
      return { outcome: { kind: 'cancelled' } };
    case 'max_tokens':
    case 'max_turn_requests':
      return { outcome: { kind: 'interrupted' }, notice: `The external agent stopped early (${result.stop}).` };
    case 'refusal':
    case 'filtered':
      return failed("The external agent's model refused or filtered the request.");
    case 'quota_exhausted':
      // The agent's own words first: they say which limit was reached and when it resets.
      return failed(
        `The external agent's quota is exhausted${result.message ? `: ${result.message}` : ''}${
          result.resetsInMs !== undefined ? ` (resets in about ${Math.ceil(result.resetsInMs / 60_000)} min)` : ''
        }. Until then, roles whose model pool includes this agent run on the pool's native models.`,
        'rate_limit',
      );
    case 'error':
      return failed(
        `The external agent failed${result.code !== undefined ? ` (${result.code})` : ''}: ${result.message.slice(
          0,
          500,
        )}`,
      );
  }
}

export function stepStopReason(result: ExternalStop): StopReason {
  return result.stop === 'max_tokens' ? 'max_tokens' : result.stop === 'refusal' ? 'refusal' : 'end_turn';
}

export function reasoningItem(turnId: TurnId, step: number, summary: string): Item {
  return { type: 'reasoning', id: `${turnId}-step-${step}-thought` as ItemId, summary };
}

export function refusalContinuation(reason: string): string {
  return `Term2 refused your last action: ${reason}\nDo not retry it or route around it. Continue with the rest of the task, or finish and report what you could not do.`;
}

export function networkGrantNotice(destination: string): string {
  return `Term2 granted network access to ${destination}, which was blocked earlier in this run. Retry what failed because of it, then continue with the task.`;
}

export function capOutput(output: string, max: number): string {
  if (!(max > 0) || output.length <= max) return output;
  return `${output.slice(0, max)}\n… [${output.length - max} characters truncated]`;
}

/** A canonical serialization, so a reordered but equal input does not read as a change. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}

/**
 * One prompt's usage as a cost record (design §4.6): the external agent's subscription has no per-token rate, so the
 * record is unpriced, as the engine leaves a subscription request (agent-core turn-budget `record`). agy reports
 * input without the cached reads (a prompt's cached reads exceed its input), so the record's prompt tokens add them.
 */
export function usageCost(
  event: Extract<ExternalAgentEvent, { type: 'usage' }>,
  requestId: string,
  model: { readonly provider: string; readonly model: string },
): ModelRequestCost {
  return computeModelCost({
    requestId,
    provider: model.provider,
    model: model.model,
    serviceTier: 'standard',
    outcome: 'completed',
    usage: {
      prompt_tokens: event.inputTokens + event.cachedReadTokens,
      completion_tokens: event.outputTokens,
      cache_read_tokens: event.cachedReadTokens,
      ...(event.thoughtTokens ? { reasoning_tokens: event.thoughtTokens } : {}),
      total_tokens: event.inputTokens + event.cachedReadTokens + event.outputTokens,
    },
    getPrice: () => ({ found: false, reason: 'unknown_provider' }),
  });
}
