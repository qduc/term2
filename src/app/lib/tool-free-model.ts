import { randomUUID } from 'node:crypto';
import type { ModelRegistry, ItemId } from '../../model/index.js';
import type { AgentClientChatOptions } from '../../session/conversation-agent-client.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';

/** A single request with its own affinity, no tool definitions or agent loop. */
export function toolFreeModel(
  models: ModelRegistry,
  settings: ISettingsService,
  surfaceSignal: AbortSignal,
  key: string,
  purpose: 'approval' | 'introduction',
) {
  const affinity = { conversationKey: key, cacheKey: key, routingKey: key };
  return {
    async chat(message: string, options: AgentClientChatOptions = {}) {
      const configured = settings.get('agent.modelSelection');
      const model = { provider: options.provider ?? configured.provider, model: options.model ?? configured.model };
      const effort = options.reasoningEffort;
      const signal = options.signal ? AbortSignal.any([options.signal, surfaceSignal]) : surfaceSignal;
      signal.throwIfAborted();
      let deltas = '';
      const completed: string[] = [];
      let ended = false;
      for await (const event of models.resolve(model).stream(
        {
          model,
          instructions: options.instructions ?? '',
          affinity,
          tools: [],
          input: [
            {
              type: 'user_message',
              id: `${purpose}:${randomUUID()}` as ItemId,
              content: [{ type: 'text', text: message }],
            },
          ],
          ...(effort && effort !== 'default' ? { reasoning: effort } : {}),
          ...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
        },
        signal,
      )) {
        if (event.type === 'text_delta') deltas += event.delta;
        if (event.type === 'item' && event.item.type === 'assistant_message') {
          completed.push(
            event.item.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join(''),
          );
        }
        if (event.type === 'done') {
          if (event.stopReason !== 'end_turn') throw new Error(`${purpose} model stopped with ${event.stopReason}`);
          ended = true;
        }
      }
      if (!ended) throw new Error(`${purpose} model ended without a completion`);
      return completed.length > 0 ? completed.join('') : deltas;
    },
  };
}
