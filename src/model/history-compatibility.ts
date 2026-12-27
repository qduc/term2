/** Native compaction can replace portable history; unlike reasoning, it cannot be silently dropped. */
import type { Item } from './index.js';
import { OPAQUE_TURN_TOOL_CALL_IDS_KEY } from './providers/openai-chat-completions-messages.js';
import {
  isForeignProviderOpaque,
  providerOpaqueLane,
  providerOpaqueSourceOf,
  providerOpaqueTagOf,
} from './providers/provider-opaque-compatibility.js';

/**
 * Chat Completions can attach reasoning to an assistant group by a reused call
 * id, or by position for older records. Removing that group could silently
 * give another call its payload. Keep opaque and signed groups together.
 * Changing result content leaves the owning call in place.
 */
export function protectedToolCalls(items: readonly Item[]): 'all' | ReadonlySet<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.type === 'reasoning' && (item.opaque !== undefined || item.providerMetadata)) return 'all';
    if (item.type === 'tool_call' && item.providerMetadata) ids.add(item.callId);
    if (item.type === 'provider_input' && (item.input.type === 'provider_opaque' || item.input.providerOpaque))
      return 'all';
    if (item.type !== 'provider_opaque' || item.item.type === 'compaction') continue;
    const stamped = item.item[OPAQUE_TURN_TOOL_CALL_IDS_KEY];
    if (!Array.isArray(stamped) || !stamped.every((id) => typeof id === 'string')) return 'all';
    for (const id of stamped) ids.add(id);
  }
  return ids;
}

/** The same lane/source policy as the legacy input planner, without changing accepted history. */
export function foreignCompactionRefusal(history: readonly Item[], targetProvider: string): string | undefined {
  const lane = providerOpaqueLane(targetProvider);
  for (const item of history) {
    const candidate = item.type === 'provider_input' ? item.input : item;
    const native = candidate.type === 'provider_opaque' ? candidate.item : candidate;
    if (!native || typeof native !== 'object' || !('type' in native) || native.type !== 'compaction') continue;
    if (!isForeignProviderOpaque(candidate, lane, targetProvider)) continue;
    const sourceProvider = providerOpaqueSourceOf(candidate) ?? providerOpaqueTagOf(candidate);
    return (
      `Cannot switch this conversation from ${sourceProvider} to ${targetProvider}: native provider history ` +
      `has no verified portable coverage, so sending it would omit earlier context. Switch back to ${sourceProvider} ` +
      `to continue, or start a fresh conversation on ${targetProvider}.`
    );
  }
  return undefined;
}
