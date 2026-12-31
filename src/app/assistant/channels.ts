import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ItemId, ModelEvent, ModelRegistry } from '../../model/index.js';
import { ASSISTANT_DELIVERY_PREFIX } from '../../shared/assistant-delivery.js';
import type { DirectToolDefinition } from '../../tools/types.js';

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

const policy = `Assistant desk communication:
- Only tell_user delivers messages. Answer a direct question with tell_user before going idle. Plain text is discarded, including ordinary final answers. Send meaningful progress, decisions and blockers, not tool narration or private reasoning. Do not repeat messages.
- For a quick question, answer directly. When a new user request will take a while, start with one short tell_user message in the user's language saying what you'll do first, then get started. Skip generic receipts and don't acknowledge worker notifications as new requests.
- When done or waiting for a worker notification, stop calling tools. The turn ends silently. Worker completion wakes you automatically: do not run a wait command, a no-op, or a polling loop. On wake, report the outcome if the user is waiting for it.
- Delegate with run_subagent. Foreground roles cannot pin a model. For a required provider/model use execution: background and agent_spec.model: {provider, model}, without a role. If unavailable, do not substitute another model.
- For a file review give the worker read_file and list the required workspace-relative paths in agent_spec.permissions.filesystem.read. For supplied excerpts use agent_spec.context with tools: []. Do not broaden access to work around a denial.
- Use tools.send_message through run_code for agent communication when available. Use normal approval mechanisms; a message is not approval.`;

/** Assistant root model adapter. Keep auxiliary requests, workers, approval gates,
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
              disableChaining: true,
            },
            signal,
            onDispatched,
          );
          const calls: Extract<ModelEvent, { type: 'item' }>[] = [];
          for await (const event of events) {
            if (event.type === 'text_delta' || event.type === 'reasoning_delta') continue;
            if (event.type === 'item') {
              const { item } = event;
              if (item.type === 'assistant_message' || item.type === 'reasoning') continue;
              if (item.type === 'tool_call') {
                calls.push(event);
                continue;
              }
            }
            if (event.type !== 'done') {
              yield event;
              continue;
            }
            if (event.stopReason === 'max_tokens' || event.stopReason === 'refusal') {
              throw new Error(`Assistant response ended with ${event.stopReason}. No message sent.`);
            }
            // The wire has one streaming draft per model step. Preserve the boundary
            // between parallel sends in both the live draft and its accepted text.
            const messages: string[] = [];
            for (const { item } of calls) {
              if (item.type !== 'tool_call' || item.toolName !== tellUser.name) continue;
              const parsed = message.safeParse(item.input);
              if (parsed.success) messages.push(parsed.data.message); // Native validation reports invalid calls.
            }
            if (messages.length) {
              const text = messages.join('\n\n');
              yield { type: 'text_delta', delta: text };
              yield {
                type: 'item',
                item: {
                  type: 'assistant_message',
                  id: `${ASSISTANT_DELIVERY_PREFIX}${randomUUID()}` as ItemId,
                  content: [{ type: 'text', text }],
                },
              };
            }
            yield* calls;
            yield { ...event, continuation: undefined, stopReason: calls.length ? 'tool_use' : 'end_turn' };
          }
        },
      };
    },
  };
}
