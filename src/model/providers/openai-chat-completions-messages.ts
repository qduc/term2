import { isDeepStrictEqual } from 'node:util';
import type { Item } from '../index.js';
import { historyToInput } from '../provider-items.js';
import {
  OPENAI_RESPONSES_OPAQUE_TAG,
  acceptsProviderOpaqueTag,
  providerOpaqueLane,
} from './provider-opaque-compatibility.js';
import type { StreamedModelTurnRequest } from '../streamed-model-turn.js';

/**
 * Serializes application history into chat-completions `messages`: content
 * parts, tool calls and results, and each turn's reasoning continuity payload
 * replayed in the spelling its provider sent. The stream side lives in
 * `openai-chat-completions-model.ts`.
 */

/**
 * Term2's own key inside a chat-completions `provider_opaque` payload: the tool
 * call ids of the response that produced it (`[]` for a response without tool
 * calls). Replay matches the payload to its turn by these ids and strips the key
 * before the payload reaches the wire. Payloads persisted before the key existed
 * lack it and fall back to positional matching, which cannot tell a payload-less
 * earlier turn from a split parallel batch.
 */
export const OPAQUE_TURN_TOOL_CALL_IDS_KEY = 'term2_turn_tool_call_ids';

/** The wire spellings a continuity payload may use for reasoning. */
const REASONING_WIRE_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'] as const;

const isOwnOpaqueTag = (tag: unknown, providerId: string): boolean =>
  typeof tag === 'string' && acceptsProviderOpaqueTag(tag, providerId);

/** Chat turns before the call-id stamp carried just the native reasoning fields, not a typed Responses item. */
function isChatPayload(item: Item): item is Extract<Item, { type: 'provider_opaque' }> {
  return (
    item.type === 'provider_opaque' &&
    (Array.isArray(item.item[OPAQUE_TURN_TOOL_CALL_IDS_KEY]) ||
      (item.item.type === undefined && REASONING_WIRE_FIELDS.some((field) => item.item[field] != null)))
  );
}

/** Use replay itself for chat continuity. A foreign payload alone does not identify the destination
 * protocol: keep the readable item in the fallback estimate, but not its non-replayable native twin. */
export function projectHistoryForEstimate(
  history: readonly Item[],
  provider: string,
  fallback: (items: readonly Item[]) => unknown[],
): unknown[] {
  const lane = providerOpaqueLane(provider);
  let foreign = false;
  for (const item of history) {
    if (!isChatPayload(item)) continue;
    if (lane !== OPENAI_RESPONSES_OPAQUE_TAG && isOwnOpaqueTag(item.provider, lane))
      return openAICompatibleMessages(historyToInput(history, provider), provider);
    foreign = true;
  }
  return fallback(foreign ? history.filter((item) => !isChatPayload(item)) : history);
}

const opaqueMarkerOf = (item: any): { provider: unknown } | undefined =>
  item.providerOpaque ?? (item.type === 'provider_opaque' ? { provider: item.provider } : undefined);

/** The SDK stored these on reasoning items and the first tool call, not opaque items. */
function legacyOpenRouterDetails(item: any, providerId: string): unknown[] | undefined {
  if (providerId !== 'openrouter') return undefined;
  const details = item.providerMetadata?.openrouter?.reasoning_details;
  return Array.isArray(details) ? details : undefined;
}

function appendLegacyDetails(existing: unknown[], incoming: unknown[]): unknown[] {
  const result = [...existing];
  for (const detail of incoming) {
    // Old tool-call copies can contain null-data encrypted placeholders. The
    // SDK rejected those; retain the complete reasoning-item copy instead.
    if (!detail || typeof detail !== 'object') continue;
    if (
      'type' in detail &&
      detail.type === 'reasoning.encrypted' &&
      (!('data' in detail) || typeof detail.data !== 'string')
    )
      continue;
    if (!result.some((previous) => isDeepStrictEqual(previous, detail))) result.push(detail);
  }
  return result;
}

/** Build the chat-completions image_url for an application image reference. */
function toChatImageUrl(image: unknown): string | undefined {
  if (typeof image === 'string') return image;
  if (!image || typeof image !== 'object') return undefined;
  const record = image as { url?: unknown; id?: unknown; data?: unknown; mediaType?: unknown };
  if (typeof record.url === 'string') return record.url;
  if (typeof record.id === 'string') return record.id;
  if (typeof record.data === 'string' || record.data instanceof Uint8Array) {
    const data = typeof record.data === 'string' ? record.data : Buffer.from(record.data).toString('base64');
    const mediaType = typeof record.mediaType === 'string' ? record.mediaType : 'application/octet-stream';
    return `data:${mediaType};base64,${data}`;
  }
  return undefined;
}

/** A single chat-completions content part produced from an application part. */
type ChatContentPart = { type: 'image_url'; image_url: { url: string } } | { type: 'text'; text: string };

/**
 * Serialize a tool-result output for the chat-completions wire.
 *
 * The Chat Completions tool message contract only accepts text content; an
 * `image_url` part inside a `tool` message is rejected by strict providers
 * (for example `messages[133].content did not match any supported type`).
 * Carry the text in the tool message and return the images separately so the
 * caller can send them in a following user message.
 */
function toChatToolResult(output: unknown): { content: string; images: ChatContentPart[] } {
  if (typeof output === 'string') return { content: output, images: [] };
  if (!Array.isArray(output)) return { content: JSON.stringify(output), images: [] };
  const text: string[] = [];
  const images: ChatContentPart[] = [];
  for (const part of output as any[]) {
    if (typeof part === 'string') {
      text.push(part);
      continue;
    }
    if (part?.type === 'image') {
      const url = toChatImageUrl(part.image);
      // An unrecognized image reference has no URL to send. Emitting
      // `image_url: { url: undefined }` would put a malformed part on the wire
      // and fail the whole request, so describe it as text instead.
      if (url === undefined) text.push('[unsupported image content omitted]');
      else images.push({ type: 'image_url', image_url: { url } });
      continue;
    }
    text.push(part?.text ?? '');
  }
  const content = text.join('\n');
  return {
    content: content || (images.length ? '[image content is attached in the following message]' : ''),
    images,
  };
}

export function openAICompatibleMessages(
  input: StreamedModelTurnRequest['input'],
  providerId = 'openai-compatible',
): any[] {
  const messages: any[] = [];
  // Depending on whether history came straight from the run loop or persistence,
  // a continuity payload can lead or trail the assistant group it describes.
  // Keep only the open group association; do not pair whole-history arrays by
  // position because assistant groups can be coalesced.
  let pendingOpaqueTarget: any | undefined;
  let pendingOpaquePayload: Record<string, unknown> | undefined;
  let leadingPayloadGroupOpen = false;
  // Payloads stamped with their turn's tool call ids attach by id after the
  // walk, whichever side of their turn they sit on. A stamped payload with no
  // ids belongs to a text-only turn and attaches to the next assistant message.
  const identifiedPayloads: { callIds: ReadonlySet<string>; payload: Record<string, unknown>; position: number }[] = [];
  let pendingTextTurnPayload: Record<string, unknown> | undefined;
  const turnCallIds = new WeakMap<object, ReadonlySet<string>>();
  const registerAssistant = (message: any): void => {
    if (pendingOpaquePayload) {
      attachOpaquePayload(message, pendingOpaquePayload);
      pendingOpaquePayload = undefined;
      leadingPayloadGroupOpen = true;
      return;
    }
    if (leadingPayloadGroupOpen) return;
    if (!pendingOpaqueTarget) pendingOpaqueTarget = message;
  };
  // Native reasoning restored from a conversation persisted before the opaque
  // lane existed, recognized by its `providerMetadata` marker.
  let pendingLegacyNativeReasoning = '';
  let pendingLegacyOpenRouter = false;
  let pendingLegacyOpenRouterDetails: unknown[] = [];
  let pendingLegacyOpenRouterText = '';
  const legacyAssistantGroups = new Set<unknown>();

  const attachLegacyOpenRouter = (message: any, item: any): void => {
    const details = legacyOpenRouterDetails(item, providerId);
    if (!pendingLegacyOpenRouter && details === undefined) return;
    const merged = appendLegacyDetails(
      appendLegacyDetails(message.reasoning_details ?? [], pendingLegacyOpenRouterDetails),
      details ?? [],
    );
    if (merged.length) {
      message.reasoning_details = merged;
      if (pendingLegacyOpenRouterText) message.reasoning = pendingLegacyOpenRouterText;
      if (!('content' in message)) message.content = null;
    }
    legacyAssistantGroups.add(message);
    // An explicit legacy group is complete, even when its state array is empty.
    // A subsequent leading opaque payload belongs to the next assistant group.
    if (pendingOpaqueTarget === message) pendingOpaqueTarget = undefined;
    leadingPayloadGroupOpen = false;
    pendingLegacyOpenRouter = false;
    pendingLegacyOpenRouterDetails = [];
    pendingLegacyOpenRouterText = '';
  };

  // Whether this history carries any continuity payload of ours. When it does,
  // every bare `reasoning` item in it is the normalized twin of a payload
  // rather than another provider's reasoning, and replaying it as text would
  // send the same tokens twice.
  const historyCarriesOwnOpaque = (input as any[]).some((item) =>
    isOwnOpaqueTag(opaqueMarkerOf(item)?.provider, providerId),
  );

  const reasoningFields = (): Record<string, unknown> =>
    pendingLegacyNativeReasoning ? { reasoning_content: pendingLegacyNativeReasoning } : {};
  const hasReasoningFields = () => pendingLegacyNativeReasoning.length > 0;
  // Tool-result images cannot live in a Chat Completions `tool` message. Track
  // them per tool message and emit the synthetic user messages after opaque
  // matching and batch coalescing, so inserting them never changes message
  // boundaries, splits a parallel tool batch, or blocks turn coalescing.
  const toolResultImages = new Map<object, ChatContentPart[]>();

  for (const rawItem of input as any[]) {
    const item = rawItem as any;
    const providerOpaque = opaqueMarkerOf(item);
    if (providerOpaque) {
      const tag = providerOpaque.provider;
      // A continuity payload from another provider is inert baggage left by a
      // provider switch, not a fault. Drop it and keep replaying the rest of
      // the history. See `provider-opaque-compatibility.ts`.
      if (!isOwnOpaqueTag(tag, providerId)) continue;
      const rawPayload = item.type === 'provider_opaque' ? item.item : item;
      const {
        providerOpaque: _marker,
        type: _type,
        [OPAQUE_TURN_TOOL_CALL_IDS_KEY]: stampedCallIds,
        ...payload
      } = rawPayload as any;
      if (Array.isArray(stampedCallIds)) {
        // A stamped payload names its own turn, so it also retires whatever the
        // positional fallback was holding for an older, payload-less turn.
        pendingOpaqueTarget = undefined;
        pendingOpaquePayload = undefined;
        leadingPayloadGroupOpen = false;
        if (stampedCallIds.length > 0) {
          identifiedPayloads.push({
            callIds: new Set(stampedCallIds.map(String)),
            payload,
            position: messages.length,
          });
        } else {
          pendingTextTurnPayload = payload;
        }
        continue;
      }
      // A normalized reasoning item immediately before the payload is its
      // leading twin. It is also an explicit boundary that retires any older
      // assistant group which emitted no opaque payload.
      if (hasReasoningFields()) {
        pendingOpaqueTarget = undefined;
        pendingOpaquePayload = payload;
        leadingPayloadGroupOpen = false;
      } else if (pendingOpaqueTarget) {
        attachOpaquePayload(pendingOpaqueTarget, payload);
        pendingOpaqueTarget = undefined;
        leadingPayloadGroupOpen = false;
      } else {
        pendingOpaquePayload = payload;
        leadingPayloadGroupOpen = false;
      }
      continue;
    }
    if (item.type === 'reasoning') {
      const legacyDetails = legacyOpenRouterDetails(item, providerId);
      if (legacyDetails !== undefined) {
        pendingLegacyOpenRouter = true;
        pendingLegacyOpenRouterDetails = appendLegacyDetails(pendingLegacyOpenRouterDetails, legacyDetails);
        if (typeof item.text === 'string') pendingLegacyOpenRouterText += item.text;
        continue;
      }
      const directNativeReasoning = item.providerMetadata?.reasoning_content;
      // Persistence intentionally removes the duplicate text field from a
      // standalone reasoning item, so the marker is what identifies restored
      // native reasoning from before the opaque lane.
      const legacyNativeReasoning =
        typeof directNativeReasoning === 'string'
          ? directNativeReasoning
          : item.providerMetadata?.openai_compatible_reasoning_content === true
          ? item.text
          : undefined;
      if (typeof legacyNativeReasoning === 'string') {
        pendingLegacyNativeReasoning += legacyNativeReasoning;
      } else if (!historyCarriesOwnOpaque && typeof item.text === 'string') {
        // Reasoning from a provider with no chat-completions wire form (an
        // Anthropic thinking block restored across a model switch, say). It is
        // not this provider's `reasoning_content`, and inventing that field
        // would hand one provider another's private state. Retain it as plain
        // assistant text, the only shape this wire has for it.
        messages.push({ role: 'assistant', content: item.text });
      }
      continue;
    }
    if (item.type === 'message') {
      const content = item.content.map((part: any) => {
        if (part.type === 'image') {
          const image = part.image;
          const url = typeof image === 'string' ? image : image?.id;
          return { type: 'image_url', image_url: { url } };
        }
        return { type: 'text', text: part.text };
      });
      const message = {
        role: item.role,
        content,
        ...(item.role === 'assistant' && hasReasoningFields() ? reasoningFields() : {}),
      };
      messages.push(message);
      if (item.role === 'user') {
        pendingOpaqueTarget = undefined;
        pendingOpaquePayload = undefined;
        pendingTextTurnPayload = undefined;
        leadingPayloadGroupOpen = false;
        pendingLegacyOpenRouter = false;
        pendingLegacyOpenRouterDetails = [];
        pendingLegacyOpenRouterText = '';
      }
      if (item.role === 'assistant') {
        if (pendingTextTurnPayload) {
          attachOpaquePayload(message, pendingTextTurnPayload);
          pendingTextTurnPayload = undefined;
        } else registerAssistant(message);
        attachLegacyOpenRouter(message, item);
      }
      if (item.role === 'assistant') pendingLegacyNativeReasoning = '';
      continue;
    }
    if (item.type === 'tool_call') {
      const toolCall = { id: item.id, type: 'function', function: { name: item.name, arguments: item.arguments } };
      const previous = messages[messages.length - 1];
      if (previous?.role === 'assistant' && Array.isArray(previous.tool_calls)) {
        previous.tool_calls.push(toolCall);
        attachLegacyOpenRouter(previous, item);
      } else if (previous?.role === 'assistant' && previous.content != null) {
        // Prose the same turn produced, immediately before its tool calls: a
        // user or tool message would separate two different turns. One turn
        // must stay one assistant message so its continuity payload and tool
        // calls remain on the same wire message.
        previous.tool_calls = [toolCall];
        registerAssistant(previous);
        attachLegacyOpenRouter(previous, item);
      } else {
        const message = {
          role: 'assistant',
          ...(hasReasoningFields() ? { content: null, ...reasoningFields() } : {}),
          tool_calls: [toolCall],
        };
        messages.push(message);
        registerAssistant(message);
        attachLegacyOpenRouter(message, item);
      }
      pendingLegacyNativeReasoning = '';
      continue;
    }
    if (item.type === 'tool_result') {
      const result = toChatToolResult(item.output);
      const message = { role: 'tool', tool_call_id: item.id, content: result.content };
      messages.push(message);
      if (result.images.length) toolResultImages.set(message, result.images);
    }
  }
  // Chat Completions requires assistant messages to contain content or tool
  // calls. Native reasoning is continuation metadata for the matching assistant
  // message/tool call, not a valid standalone message; if no such item follows
  // — an interrupted turn — omit it rather than inventing a message to carry
  // it or back-dating it onto an earlier one that did not produce it.
  // Providers may reuse tool call ids across responses, so an id alone does not
  // name a turn. Search outward from where the payload sat, only as far as the
  // nearest user message or other stamped payload: forward first (the order the
  // producer emits), then backward (a payload trailing its turn's results).
  const boundaries = new Set<number>(identifiedPayloads.map(({ position }) => position));
  messages.forEach((message, index) => {
    if (message.role === 'user') boundaries.add(index);
  });
  const ownsCall = (message: any, callIds: ReadonlySet<string>): boolean =>
    message.role === 'assistant' &&
    !turnCallIds.has(message) &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.some((call: any) => callIds.has(call.id));
  for (const { callIds, payload, position } of identifiedPayloads) {
    let target: any;
    for (let index = position; index < messages.length && !target; index += 1) {
      if ((index > position && boundaries.has(index)) || messages[index].role === 'user') break;
      if (ownsCall(messages[index], callIds)) target = messages[index];
    }
    // Trailing: the payload follows its turn's results. A batch that history
    // split into call/result pairs is several messages, so keep walking back to
    // the earliest of them (coalescing re-merges the rest forward), but stop at
    // a repeated id, which belongs to an earlier turn.
    const seen = new Set<string>();
    for (let index = position - 1; index >= 0 && target === undefined; index -= 1) {
      if (!ownsCall(messages[index], callIds)) {
        if (boundaries.has(index)) break;
        continue;
      }
      let earliest = index;
      for (let earlier = index; earlier >= 0; earlier -= 1) {
        const message = messages[earlier];
        if (message.role === 'tool') continue;
        if (!ownsCall(message, callIds)) break;
        const ids = message.tool_calls.map((call: any) => call.id);
        if (ids.some((id: string) => seen.has(id))) break;
        ids.forEach((id: string) => seen.add(id));
        earliest = earlier;
      }
      target = messages[earliest];
    }
    if (!target) continue;
    attachOpaquePayload(target, payload);
    turnCallIds.set(target, callIds);
  }
  const coalesced = coalesceReasoningToolCallBatches(messages, legacyAssistantGroups, turnCallIds);
  if (!toolResultImages.size) return coalesced;
  const withImages: any[] = [];
  for (let index = 0; index < coalesced.length; index += 1) {
    const message = coalesced[index];
    withImages.push(message);
    if (message?.role !== 'tool') continue;
    // Batch images for the whole contiguous tool-result run that ends here so
    // no tool result is left unanswered while the user message speaks.
    const images: ChatContentPart[] = [];
    let end = index;
    while (end + 1 < coalesced.length && coalesced[end + 1]?.role === 'tool') {
      end += 1;
      withImages.push(coalesced[end]);
    }
    for (let cursor = index; cursor <= end; cursor += 1) {
      const pending = toolResultImages.get(coalesced[cursor]);
      if (pending) images.push(...pending);
    }
    if (images.length) withImages.push({ role: 'user', content: images });
    index = end;
  }
  return withImages;
}

function attachOpaquePayload(target: any, payload: Record<string, unknown>): void {
  // The payload carries this turn's reasoning in the provider's own spelling,
  // so it supersedes any normalized `reasoning_content` reconstructed for the
  // same message — keeping both would send the same tokens twice, in two
  // different fields.
  for (const field of REASONING_WIRE_FIELDS) {
    if (!(field in payload)) delete target[field];
  }
  Object.assign(target, payload);
  // A reasoning-bearing tool-call message states `content: null` explicitly
  // rather than omitting it; a payload that adds the reasoning has to carry
  // that pairing too, or the two ways a message can acquire reasoning would
  // serialize differently.
  if (Array.isArray(target.tool_calls) && !('content' in target)) target.content = null;
}

/**
 * Re-merge a reasoning turn's tool calls that history split across several
 * assistant messages. When the turn's call ids are known (`turnCallIds`), only
 * messages whose calls all belong to that turn merge; otherwise any following
 * payload-less tool-call message does, which is the positional fallback.
 */
function coalesceReasoningToolCallBatches(
  messages: any[],
  legacyAssistantGroups: ReadonlySet<unknown>,
  turnCallIds: WeakMap<object, ReadonlySet<string>>,
): any[] {
  const result: any[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const hasReasoning =
      message?.role === 'assistant' &&
      (message.reasoning_content != null || message.reasoning != null || message.reasoning_details != null);
    // Legacy groups are already formed from consecutive assistant/tool-call
    // items. Do not absorb a later response across their tool-result boundary.
    if (!hasReasoning || !Array.isArray(message.tool_calls) || legacyAssistantGroups.has(message)) {
      result.push(message);
      continue;
    }

    const ownCallIds = turnCallIds.get(message);
    const toolResults: any[] = [];
    while (index + 1 < messages.length) {
      const next = messages[index + 1];
      if (next?.role === 'tool') {
        toolResults.push(next);
        index += 1;
        continue;
      }
      if (
        next?.role === 'assistant' &&
        !legacyAssistantGroups.has(next) &&
        Array.isArray(next.tool_calls) &&
        next.reasoning_content == null &&
        next.reasoning == null &&
        next.reasoning_details == null &&
        next.content == null &&
        (!ownCallIds ||
          next.tool_calls.every(
            (call: any) =>
              ownCallIds.has(call.id) && !message.tool_calls.some((existing: any) => existing.id === call.id),
          ))
      ) {
        message.tool_calls.push(...next.tool_calls);
        index += 1;
        continue;
      }
      break;
    }
    result.push(message, ...toolResults);
  }
  return result;
}
