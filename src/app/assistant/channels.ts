import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { ItemId, ModelEvent, ModelRegistry, ToolSpec } from '../../model/index.js';
import type { DirectToolDefinition } from '../../tools/types.js';

// Only called after verifying that this is the local Assistant workspace.
export const channelDesk = (root: string) => path.basename(path.dirname(root)) === 'assistant-channels';

const message = z.object({ message: z.string().trim().min(1).max(32_000) }).strict();

// The adapter publishes the validated message as a native assistant item. Keep
// the call and its receipt so execution can continue in the same turn.
export const tellUser: DirectToolDefinition<'tell_user'> = {
  name: 'tell_user',
  description: 'Send a message to the user in this conversation. This does not end your turn.',
  parameters: message,
  needsApproval: () => false,
  execute: () => 'Message sent.',
  formatCommandMessage: () => [],
};

const finish: ToolSpec = {
  name: 'finish_silently',
  description: 'End this turn without sending another message. Call alone. Background tasks keep running.',
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
};

const policy = `Communication protocol: only tell_user sends text to the user. Use it for answers, meaningful progress, decisions and blockers. Do not narrate work or output private reasoning. Plain text is discarded. Use run_subagent for assignments and tools.send_message through run_code for agent communication when available. Use the normal approval mechanisms; a message is not approval. After delivering the answer, or when waiting for a worker notification, call finish_silently alone. Do not repeat messages.`;

/** Opt-in root model adapter. Keep auxiliary requests, workers, approval gates,
 * accounting and background notifications on the existing runtime. */
export function withChannels(models: ModelRegistry): ModelRegistry {
  return {
    list: () => models.list(),
    resolve(ref) {
      const model = models.resolve(ref);
      return {
        ...model,
        async *stream(request, signal, onDispatched): AsyncGenerator<ModelEvent> {
          if (request.toolChoice === 'none' || !request.tools.some((tool) => tool.name === tellUser.name)) {
            yield* model.stream(request, signal, onDispatched);
            return;
          }
          const events = model.stream(
            {
              ...request,
              instructions: `${request.instructions}\n\n${policy}`,
              tools: [...request.tools, finish],
              disableChaining: true,
            },
            signal,
            onDispatched,
          );
          const calls: Extract<ModelEvent, { type: 'item' }>[] = [];
          let ending = false;
          for await (const event of events) {
            if (event.type === 'text_delta' || event.type === 'reasoning_delta') continue;
            if (event.type === 'item') {
              const { item } = event;
              if (item.type === 'assistant_message' || item.type === 'reasoning') continue;
              if (item.type === 'tool_call') {
                if (item.toolName === finish.name) {
                  if (ending || !z.object({}).strict().safeParse(item.input).success)
                    throw new Error('Call finish_silently once with no arguments.');
                  ending = true;
                } else calls.push(event);
                continue;
              }
            }
            if (event.type !== 'done') {
              yield event;
              continue;
            }
            if (ending && calls.length) throw new Error('finish_silently must be called alone.');
            if (!ending && !calls.length)
              throw new Error('Assistant did not use a communication tool. No message sent.');
            if (event.stopReason === 'max_tokens' || event.stopReason === 'refusal') {
              throw new Error(`Assistant response ended with ${event.stopReason}. No message sent.`);
            }
            // Wait for the complete provider response before exposing any message.
            for (const { item } of calls) {
              if (item.type !== 'tool_call' || item.toolName !== tellUser.name) continue;
              const parsed = message.safeParse(item.input);
              if (!parsed.success) continue; // Native tool validation returns the error to the model.
              const text = parsed.data.message;
              yield { type: 'text_delta', delta: text };
              yield {
                type: 'item',
                item: {
                  type: 'assistant_message',
                  id: `item_${randomUUID()}` as ItemId,
                  content: [{ type: 'text', text }],
                },
              };
            }
            yield* calls;
            yield { ...event, continuation: undefined, stopReason: ending ? 'end_turn' : 'tool_use' };
          }
        },
      };
    },
  };
}
