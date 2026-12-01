/** Legacy's live notice lines for compaction and retries, folded into the snapshot. */
import type { WireEvent, WireMessage, WireNotice, WireNotifications, WireSnapshot } from './wire-types.js';

export const COMPACTION_NOTICE = 'context_compaction';
export const COMPACTING = 'Compacting context...';

/** The accepted row a new notice follows, so a replayed notice lands where it was said, not at the end. */
function noticeAnchor(state: WireSnapshot): { readonly after?: string } {
  const last = state.timeline?.at(-1);
  return last ? { after: `${last.kind}:${last.id}` } : {};
}

/**
 * The timeline entry belonging to `turnId` that a background notice delivery followed when accepted.
 * Present for mid-turn injections (after `turnId` already emitted rows); absent for pre-turn deliveries.
 */
export function deliveryAnchor(state: WireSnapshot, turnId: string): { readonly after?: string } {
  const timeline = state.timeline;
  if (!timeline?.length) return {};
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i]!;
    const entryTurnId =
      entry.kind === 'message'
        ? state.messages.find((message) => message.id === entry.id)?.turnId
        : state.tools.find((tool) => tool.executionId === entry.id)?.turnId;
    if (entryTurnId === turnId) return { after: `${entry.kind}:${entry.id}` };
  }
  return {};
}

/** An anchor as the row it now names: a notice said after a streaming draft follows the message that replaced it. */
export function settledNoticeAnchor(after: string, messages: readonly WireMessage[]): string {
  const prefix = 'message:';
  if (!after.startsWith(prefix)) return after;
  const draft = after.slice(prefix.length);
  const accepted = messages.find((message) => message.replacesDraftId === draft);
  return accepted ? `${prefix}${accepted.id}` : after;
}

/**
 * Public notifications across a rollover: only notices still waiting for delivery. A delivered notice belongs to a
 * predecessor turn the successor never shows, so a client would have nowhere to place it but the end. The host keeps
 * them (a drain dedupes on its earlier deliveries); the public snapshot does not.
 */
export function settledNotifications(notifications: WireNotifications | undefined): WireNotifications | undefined {
  if (!notifications) return notifications;
  const delivered = new Set(notifications.deliveries.flatMap((delivery) => delivery.notificationIds));
  return { notices: notifications.notices.filter((notice) => !delivered.has(notice.id)), deliveries: [] };
}

/** A notice line anchored to the transcript position it was said at. */
export function appendedNotice(state: WireSnapshot, kind: string, message: string): WireNotice {
  return { kind, message, ...noticeAnchor(state) };
}

export function compactionOutcome(
  state: WireSnapshot,
  event: Extract<WireEvent, { type: 'compaction_completed' | 'compaction_failed' }>,
): WireSnapshot {
  const index = state.notices
    .map((notice) => notice.kind === COMPACTION_NOTICE && notice.message === COMPACTING)
    .lastIndexOf(true);
  if (index === -1) return state;
  const seconds = event.payload.durationMs > 0 ? ` (${(event.payload.durationMs / 1000).toFixed(1)}s)` : '';
  const before = event.payload.requests.find((request) => request.usage)?.usage?.inputTokens;
  const message =
    event.type === 'compaction_completed'
      ? event.payload.strategy === 'native' && before !== undefined
        ? `Compacted from ${before.toLocaleString('en-US')} tokens${seconds}.`
        : `Compacted context${seconds}.`
      : event.payload.failure.kind === 'failed' || event.payload.failure.kind === 'blocked'
      ? 'Context compaction failed (request). The turn continues with the full context.'
      : undefined;
  const notices = state.notices.slice();
  // Keep the started line's anchor: the outcome replaces it in place where the compaction began.
  if (message === undefined) notices.splice(index, 1);
  else notices[index] = { ...notices[index]!, message };
  return { ...state, notices };
}

export const ENDS_RETRY: ReadonlySet<string> = new Set([
  'text_delta',
  'reasoning_delta',
  'tool_call_streaming_delta',
  'tool_called',
  'turn_ended',
]);

/** Legacy's upstream retry line (conversation-event-handler.ts). */
function retryMessage(retry: Extract<WireEvent, { type: 'retrying' }>['payload']): string {
  if (retry.retryType === 'connection_interrupted')
    return `Connection was interrupted before the response completed. Rebuilding context and retrying... (Attempt ${
      retry.attempt
    }/${retry.maxRetries ?? '?'})`;
  const prefix =
    retry.error.kind === 'network'
      ? 'Network connection unavailable'
      : retry.error.kind === 'rate_limit'
      ? 'Rate limited'
      : retry.error.kind === 'provider'
      ? 'Provider unavailable'
      : 'Upstream error';
  return `${prefix} — retrying ${retry.attempt}/${retry.maxRetries ?? '?'} in ${Math.ceil(retry.delayMs / 1000)}s`;
}

/** Legacy's retry line, plus the live countdown its working indicator shows. */
export function retrying(state: WireSnapshot, event: Extract<WireEvent, { type: 'retrying' }>): WireSnapshot {
  const { attempt, maxRetries, delayMs } = event.payload;
  return {
    ...state,
    thinking: false,
    notices: [...state.notices, appendedNotice(state, 'retrying', retryMessage(event.payload))],
    ...(maxRetries !== undefined ? { retry: { id: state.notices.length, attempt, maxRetries, delayMs } } : {}),
  };
}
