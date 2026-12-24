/** Live provider failures. Only the portable ModelError fields belong in facts. */
import { APIConnectionError, APIError } from 'openai';
import type { ModelCapabilities, ModelError } from './index.js';
import { describeError, isAbortLikeError } from './error-helpers.js';
import {
  isMissingServerToolOutputError,
  isNetworkProtocolError,
  isPreviousResponseNotFoundError,
  isRecoverableIncompleteStreamClose,
  isRetryableTransportError,
  isTerminatedError,
} from './failure/retry-error-classification.js';
import {
  isMissingChainedToolOutputError,
  isOrphanedChainedToolOutputError,
} from '../shared/lib/chained-input-filter.js';
import { classifyUpstreamRetryableError } from './failure/upstream-retry-policy.js';
import { decideRecoverableModelRetry } from './failure/conversation-retry-policy.js';
import { findReauthenticationRequiredError } from './providers/common/provider-errors.js';
import { UnsentWebSocketRequestError } from './providers/websocket-request-dispatch.js';
import { AmbiguousModelOutcomeError } from './failure/retry-errors.js';
import { isRetryRecoveryBudgetExhaustedError } from './failure/retry-recovery-budget.js';

/** Legacy's ProviderContextOverflowError text (src/engine/agent-runtime/request-input-limit.ts). */
const PROVIDER_CONTEXT_OVERFLOW =
  'Provider rejected context capacity. Work is retained. Compact or choose a model with verified larger capacity before resuming.';

import { ModelFailure, type ModelRecoveryEvidence } from '@qduc/agent-core';
export { ModelFailure, type ModelRecoveryEvidence } from '@qduc/agent-core';

export type FailureScope = {
  readonly capabilities: ModelCapabilities;
  readonly websocket: boolean;
  readonly flex: boolean;
};

/** Classify at the provider boundary while raw errors still retain their types. */
export function toModelFailure(error: unknown, signal?: AbortSignal, scope?: FailureScope): ModelFailure {
  if (error instanceof ModelFailure && !signal?.aborted) return error;
  const upstream = classifyUpstreamRetryableError(error);
  const status = upstream.status ?? statusOf(error);
  const rawMessage = isModelError(error) ? error.message : describeError(error);
  let message = rawMessage;
  try {
    const parsed: unknown = JSON.parse(rawMessage);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const detail = parsed.error;
      if (detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string')
        message = detail.message;
    }
  } catch {
    // Non-JSON provider errors are already human-readable.
  }
  const reauthentication = findReauthenticationRequiredError(error);
  const typed = typedDispatchFailure(error);
  const code = providerCode(error);
  // A quota or balance fact is not a rate limit, even when the HTTP status is 429.
  const billing = billingClass(code, status, message);
  // An in-band quota or balance frame ends the stream too, but no retry clears it.
  const evidence = billing ? undefined : recoveryEvidence(error, typed, scope, status);
  const described = describedFailure(error, typed, evidence);
  const kind: ModelError['kind'] =
    signal?.aborted || isAbortLikeError(error)
      ? 'cancelled'
      : reauthentication || status === 401 || status === 403
      ? 'authentication'
      : billing
      ? 'provider'
      : isModelError(error)
      ? error.kind
      : status === 429
      ? 'rate_limit'
      : isProviderContextOverflow(error) || isContextOverflowRefusal(status, message, isInBandStreamError(error))
      ? 'context_overflow'
      : [400, 404, 413, 422].includes(status ?? 0)
      ? 'invalid_request'
      : isNetworkProtocolError(described) || isConnectionError(described)
      ? 'network'
      : 'provider';
  const exhausted = isRetryRecoveryBudgetExhaustedError(error);
  const retryable =
    !billing &&
    !exhausted &&
    !['cancelled', 'authentication', 'context_overflow', 'invalid_request'].includes(kind) &&
    (isModelError(error) ? error.retryable : upstream.retryable || isNetworkProtocolError(described));
  const retryAfterMs = billing
    ? undefined
    : upstream.retryAfterMs !== undefined
    ? upstream.retryAfterMs
    : isModelError(error) && error.retryAfterMs !== undefined
    ? error.retryAfterMs
    : undefined;
  const portable: ModelError = {
    kind,
    // The provider sentence stays. A term2 remedy is appended from the typed status or code.
    message: recoveryMessage({
      kind,
      message,
      overflow: isModelError(error),
      code,
      status,
      retryAfterMs,
    }),
    retryable,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  if (exhausted || kind === 'cancelled' || kind === 'authentication' || kind === 'context_overflow')
    return new ModelFailure(portable, error);
  return new ModelFailure(portable, typed ?? error, evidence);
}

function recoveryEvidence(
  error: unknown,
  typed: Error | undefined,
  scope?: FailureScope,
  status?: number,
): ModelRecoveryEvidence | undefined {
  if (typed instanceof UnsentWebSocketRequestError) return 'request_unsent';
  if (
    isPreviousResponseNotFoundError(error) ||
    isMissingServerToolOutputError(error) ||
    isMissingChainedToolOutputError(error) ||
    isOrphanedChainedToolOutputError(error)
  )
    return 'provider_state_rejected';
  if (isRecoverableIncompleteStreamClose(error)) return 'connection_interrupted';
  if (typed instanceof AmbiguousModelOutcomeError) return 'ambiguous_outcome';
  // undici reports a socket that died while the response body was streaming
  // (RST, a dropped Wi-Fi link, an idle proxy cut) as `TypeError: terminated`;
  // failures before the response headers surface as `fetch failed` instead.
  // That is the same event as a clean close without the protocol terminal
  // above, so it gets the same evidence. Without it, a reset after the first
  // streamed character ended the whole turn while a FIN at the same point
  // was rolled back and retried.
  if (!typed && isTerminatedError(error)) return 'connection_interrupted';
  // A transient error frame inside an already-started stream ends it before
  // its terminal event too; the provider closed the stream rather than the network.
  if (!typed && isInBandStreamError(error) && classifyUpstreamRetryableError(error).retryable)
    return 'connection_interrupted';
  if (decideRecoverableModelRetry(error, 0).kind === 'retry') return 'model_behavior';
  if (scope?.capabilities.standardServiceTier && scope.flex && status === 503) return 'service_tier_rejected';
  if (
    scope?.capabilities.httpTransportDowngrade &&
    scope.websocket &&
    isRetryableTransportError(error).transportFallback
  ) {
    return 'transport_downgrade';
  }
  return undefined;
}

/**
 * The error to classify kind and retryable from. Codex wraps a WebSocket closed before the terminal event in
 * AmbiguousModelOutcomeError so it is never replayed on the same chain; the stored fields describe the close
 * itself, as on the OpenAI lane. Only that case is unwrapped: the engine recovers it from its
 * connection_interrupted evidence, not from retryable. Other wrapped causes keep the wrapper's classification,
 * because a compaction summary retry reads retryable without evidence and would start retrying them.
 */
function describedFailure(error: unknown, typed: Error | undefined, evidence: ModelRecoveryEvidence | undefined) {
  return evidence === 'connection_interrupted' && typed instanceof AmbiguousModelOutcomeError && typed.cause
    ? typed.cause
    : error;
}

/** Preserve the nearest actual typed dispatch failure through SDK cause wrappers. */
function typedDispatchFailure(error: unknown): Error | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    if (current instanceof UnsentWebSocketRequestError || current instanceof AmbiguousModelOutcomeError) return current;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const QUOTA_SENTENCE = 'The model provider account has insufficient quota. Check your provider plan and billing.';
const BALANCE_SENTENCE =
  'The model provider rejected the request due to insufficient balance. Check your provider billing.';
const MODEL_ID_HINT = 'The model provider does not recognize the selected model. Check the model id.';
const PREFERRED_PROVIDER_CODES = new Set(['insufficient_quota', 'insufficient_balance', 'model_not_found']);

/**
 * Quota wins over both 402 and 429. A balance code or HTTP 402 is next.
 * The prose match is only Z.AI's untyped shape: HTTP 429, no error code, and that sentence.
 */
function billingClass(
  code: string | undefined,
  status: number | undefined,
  message: string,
): 'quota' | 'balance' | undefined {
  if (code === 'insufficient_quota') return 'quota';
  if (code === 'insufficient_balance' || status === 402) return 'balance';
  if (status === 429 && /\binsufficient[_ -](?:balance|credits)\b/i.test(message)) return 'balance';
  return undefined;
}

function appendHint(message: string, hint: string): string {
  if (!message) return hint;
  if (message === hint || message.endsWith(`\n${hint}`)) return message;
  return `${message}\n${hint}`;
}

/** Keep the provider sentence. Append a term2 remedy only when the sentence does not already say it. */
function recoveryMessage(input: {
  kind: ModelError['kind'];
  message: string;
  overflow: boolean;
  code?: string;
  status?: number;
  retryAfterMs?: number;
}): string {
  if (input.kind === 'context_overflow') {
    return `provider_context_overflow: ${input.overflow ? input.message : PROVIDER_CONTEXT_OVERFLOW}`;
  }
  const billing = billingClass(input.code, input.status, input.message);
  if (billing === 'quota') return appendHint(input.message, QUOTA_SENTENCE);
  if (billing === 'balance') return appendHint(input.message, BALANCE_SENTENCE);
  // "The selected model is not supported" already names the model. Repeating the id hint hides the plan.
  if (input.code === 'model_not_found' && !/\bmodel\b/i.test(input.message)) {
    return appendHint(input.message, MODEL_ID_HINT);
  }
  if (input.kind === 'rate_limit') return rateLimitMessage(input.message, input.retryAfterMs);
  if (input.kind === 'network') return networkMessage(input.message);
  return input.message;
}

/**
 * Transport errors reach the user as undici/SDK fragments ("terminated: other side
 * closed", "Connection error.: getaddrinfo ENOTFOUND host"). Say which phase failed
 * and keep the raw detail in parentheses for diagnosis.
 */
function networkMessage(message: string): string {
  if (/^terminated\b/i.test(message))
    return `The connection to the model provider dropped while the response was streaming (${message}).`;
  if (!/^Connection error\./i.test(message)) return message;
  const detail = message.replace(/^Connection error\.:?\s*/i, '');
  return detail ? `Could not reach the model provider (${detail}).` : 'Could not reach the model provider.';
}

/** Append the typed retry-after when the producer sentence does not already state it. */
function rateLimitMessage(message: string, retryAfterMs?: number): string {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return message;
  if (/retry-after=\d|Retry after \d/i.test(message)) return message;
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return `${message} Retry after ${seconds} seconds.`;
}

/**
 * A provider error code carried on the thrown value or its cause. Network
 * errnos are not provider codes. The message is not consulted.
 */
function providerCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const found: string[] = [];
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; error?: { code?: unknown }; cause?: unknown };
    const code = typeof value.code === 'string' ? value.code : value.error?.code;
    // Network errnos are all-caps. A wrapper's rate_limit_exceeded must not hide a known code on the cause.
    if (typeof code === 'string' && code.length > 0 && !/^[A-Z][A-Z0-9_]*$/.test(code)) found.push(code);
    current = value.cause;
  }
  return found.find((code) => PREFERRED_PROVIDER_CODES.has(code)) ?? found[0];
}

function statusOf(error: unknown): number | undefined {
  const value = error as { status?: unknown; statusCode?: unknown } | null;
  const status = value?.status ?? value?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

/** The OpenAI SDK raises a stream's `data: {"error": ...}` frame as an APIError with no HTTP status. */
function isInBandStreamError(error: unknown): boolean {
  return error instanceof APIError && error.status === undefined && !(error instanceof APIConnectionError);
}

function isConnectionError(error: unknown): boolean {
  const value = error as { name?: unknown; code?: unknown } | null;
  return (
    value?.name === 'APIConnectionError' ||
    value?.name === 'APIConnectionTimeoutError' ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'].includes(String(value?.code))
  );
}

function isModelError(error: unknown): error is ModelError {
  const value = error as Partial<ModelError> | null;
  return (
    !!value &&
    [
      'authentication',
      'rate_limit',
      'network',
      'context_overflow',
      'invalid_request',
      'provider',
      'cancelled',
    ].includes(value.kind ?? '') &&
    typeof value.message === 'string' &&
    typeof value.retryable === 'boolean'
  );
}

/**
 * Gateways such as LiteLLM answer an oversized prompt with a bare HTTP 400 (`code: "400"`) and say why only in
 * prose, so no structured code names the overflow. Prose counts as evidence only on a request-refusal status or an error frame inside a stream, and
 * only for sentences that name the context limit being exceeded; any other 400 stays an invalid request.
 */
const CONTEXT_OVERFLOW_PROSE: readonly RegExp[] = [
  /\bexceeds? (?:the |this )?(?:available |(?:model'?s )?(?:maximum )?)context (?:window|length|size|limit)\b/i,
  /\bmaximum context length\b.*\bexceed|\bexceed.*\bmaximum context length\b/i,
  /\bcontext (?:window|length|size) (?:was |is )?exceeded\b/i,
  /\bprompt is too long\b/i,
  // vLLM, DeepSeek and OpenRouter: "maximum context length is N tokens. However, you requested M".
  /\bmaximum (?:context|prompt) length is \d+/i,
  /\btoo large for model with \d+ maximum context length\b/i,
  /\binput token count\b.*\bexceeds the maximum number of tokens\b/i,
  /\bexceeded model token limit\b/i,
  /\bprompt exceeds max(?:imum)? length\b/i,
  /\binput is too long for requested model\b/i,
];

function isContextOverflowRefusal(status: number | undefined, message: string, inBand: boolean): boolean {
  return (
    (inBand || [400, 413, 422].includes(status ?? 0)) &&
    message.length < 20000 &&
    CONTEXT_OVERFLOW_PROSE.some((p) => p.test(message))
  );
}

/** Native provider-boundary classification; do not depend on legacy engine admission. */
function isProviderContextOverflow(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; error?: { code?: unknown }; responseBody?: unknown; cause?: unknown };
    let body: { code?: unknown; error?: { code?: unknown } } | undefined;
    if (typeof value.responseBody === 'string' && value.responseBody.length < 100000) {
      try {
        body = JSON.parse(value.responseBody) ?? undefined;
      } catch {
        // A non-JSON body is not structured capacity evidence.
      }
    }
    if (
      [value.code, value.error?.code, body?.code, body?.error?.code].some((code) =>
        [
          'provider_context_overflow',
          'context_length_exceeded',
          'context_window_exceeded',
          'max_context_length_exceeded',
          'prompt_too_long',
          'input_too_long',
        ].includes(code as string),
      )
    )
      return true;
    current = value.cause;
  }
  return false;
}
