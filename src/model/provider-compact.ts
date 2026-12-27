/** Codex native compaction through legacy's compactHistory. Legacy keeps that output verbatim. */
import { randomUUID } from 'node:crypto';
import type { Item, ItemId, Model, ModelRef } from './index.js';
import { toModelFailure } from './failure.js';
import type { ISettingsService } from '../shared/service-interfaces.js';
import { resolveImageInput } from './model-service.js';
import { withoutImages } from './images/image-fallback.js';
import { historyToInput } from './provider-items.js';

export function codexCompact(
  ref: ModelRef,
  settings: ISettingsService,
  turnModel: (transport: string) => Promise<{
    compactHistory?(request: {
      readonly input: ReturnType<typeof historyToInput>;
      readonly signal?: AbortSignal;
    }): Promise<{ readonly history: readonly unknown[] }>;
  }>,
): NonNullable<Model['compact']> {
  return async (request, signal, onDispatched) => {
    const transport = request.downgradeTransport ? 'http' : settings.get('agent.transport') ?? 'websocket';
    try {
      const input = historyToInput(request.input, ref.provider);
      const turn = await turnModel(transport);
      if (!turn.compactHistory) throw new Error('Codex compact endpoint is unavailable');
      signal.throwIfAborted();
      onDispatched?.();
      const { history } = await turn.compactHistory({
        input: resolveImageInput(settings, ref.provider, ref.model) === false ? withoutImages(input) : input,
        signal,
      });
      if (history.length === 0) throw new Error('Codex compact endpoint returned an empty history');
      return compactedHistoryToItems(history, ref.provider);
    } catch (error) {
      throw toModelFailure(error, signal);
    }
  };
}

function compactedHistoryToItems(history: readonly unknown[], providerId: string): Item[] {
  return history.map((entry) => {
    const { providerOpaque, ...record } = entry as Record<string, unknown> & {
      providerOpaque?: { provider?: string; sourceProvider?: string };
    };
    const id = `item_${randomUUID()}` as ItemId;
    return providerOpaque
      ? {
          type: 'provider_opaque',
          id,
          provider: providerOpaque.provider ?? providerId,
          ...(providerOpaque.sourceProvider ? { sourceProvider: providerOpaque.sourceProvider } : {}),
          item: record,
        }
      : { type: 'provider_input', id, provider: providerId, input: record };
  });
}
