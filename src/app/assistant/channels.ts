import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ItemId, Model, ModelEvent, ModelRegistry, ModelRequest } from '../../model/index.js';
import { ASSISTANT_DELIVERY_PREFIX } from '../../shared/assistant-delivery.js';
import type { DirectToolDefinition } from '../../tools/types.js';

const message = z
  .object({
    message: z.string().trim().min(1).max(32_000),
    progress: z
      .boolean()
      .optional()
      .describe('True for plans and progress. Omit or use false for the answer, question or blocker.'),
  })
  .strict();

// The adapter publishes the validated message as a native assistant item. Keep
// the call and its receipt so execution can continue in the same turn.
export const tellUser: DirectToolDefinition<'tell_user'> = {
  name: 'tell_user',
  description:
    'The only way to reply. Call first with progress=true before work, then with the result (progress=false). For a quick question send just the answer. This does not end your turn.',
  parameters: message,
  needsApproval: () => false,
  execute: () => 'Message sent.',
  formatCommandMessage: () => [],
};

const policy = `Assistant desk communication:
- The user sees ONLY tell_user(message). Plain text, including a final answer, is discarded. Use the user's language.
- Quick question you can answer immediately? Call tell_user once with the answer. Skip the preamble.
- Need tools, delegation, investigation or a substantial answer? Your FIRST action must be tell_user(progress=true) with one short sentence naming your first step. For example, "I'll check the failing test and trace the change that broke it." Then do the work. Skip empty receipts and tool narration.
- Before stopping, check what the user actually received. A plan is not an answer. Call tell_user(progress=false) with the result, decision needed or blocker. Never repeat a delivered answer or share private reasoning. After delivery, stop calling tools. This ends the turn silently.
- Worker notifications are not new user requests. Skip acknowledgements. Report a useful outcome with tell_user if the user is waiting. While waiting for a worker, stop calling tools. Completion wakes you automatically. Never poll, wait or run a no-op.
- Delegate with run_subagent. Foreground roles cannot pin a model. For a required provider/model use execution: background and agent_spec.model: {provider, model}, without a role. If unavailable, do not substitute another model.
- For a file review give the worker read_file and list the required workspace-relative paths in agent_spec.permissions.filesystem.read. For supplied excerpts use agent_spec.context with tools: []. Do not broaden access to work around a denial.
- Use tools.send_message through run_code for agent communication when available. Use normal approval mechanisms; a message is not approval.`;

const recovery =
  'The user still needs an answer. Call tell_user once with the answer or blocker (progress=false) based on the existing conversation and results. Do not repeat work, send a plan or call other tools.';

// Older desk generations published plain prose after reconfiguration. Counter that
// example beside the new question without editing the journal or inventing a tool call.
function remindAfterPlainReply(input: ModelRequest['input']): ModelRequest['input'] {
  const question = input.at(-1);
  if (question?.type !== 'user_message') return input;
  for (let i = input.length - 2; i >= 0; i--) {
    const item = input[i];
    if (item.type !== 'assistant_message') continue;
    if (item.id.startsWith(ASSISTANT_DELIVERY_PREFIX)) return input;
    return [
      ...input.slice(0, -1),
      {
        type: 'summary',
        id: `${question.id}:delivery` as ItemId,
        replaces: [],
        text: '[Assistant desk] Earlier plain replies are from a previous session configuration. Only tell_user delivers messages now. Call tell_user(progress=true) before work and tell_user(progress=false) with the answer.',
      },
      question,
    ];
  }
  return input;
}

function acknowledgement(tool: string): string {
  switch (tool) {
    case 'read_file':
      return 'I’ll check the relevant files first.';
    case 'run_subagent':
      return 'I’ll ask a worker to look into this and review the result.';
    case 'apply_patch':
      return 'I’ll start on the requested changes.';
    default:
      return 'I’ll work on this and report back.';
  }
}

// A single draft per step keeps parallel sends together on the wire and on replay.
function* publish(text: string): Generator<ModelEvent> {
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

/** One instance per root turn. Keep worker notifications silent unless explicitly delivered. */
export function withChannels(models: ModelRegistry, human: boolean) {
  let delivery: 'off' | 'waiting' | 'progress' | 'answered' = 'off';
  let recovering = false;
  const started = performance.now();

  async function* stream(
    model: Model,
    request: ModelRequest,
    signal: AbortSignal,
    dispatched?: () => void,
  ): AsyncGenerator<ModelEvent> {
    const send = request.tools.find((tool) => tool.name === tellUser.name);
    if (request.toolChoice === 'none' || !send) {
      yield* model.stream(request, signal, dispatched);
      return;
    }
    if (delivery === 'off') delivery = 'waiting';
    const events = model.stream(
      {
        ...request,
        input: human && delivery === 'waiting' ? remindAfterPlainReply(request.input) : request.input,
        instructions: `${request.instructions}\n\n${recovering ? recovery : policy}`,
        tools: recovering ? [send] : request.tools,
        disableChaining: true,
      },
      signal,
      dispatched,
    );
    const calls: Extract<ModelEvent, { type: 'item' }>[] = [];
    for await (const event of events) {
      if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
        // A long answer can be entirely tool-free. Never forward any part of a private draft.
        if (human && delivery === 'waiting' && !recovering && performance.now() - started >= 5000) {
          delivery = 'progress';
          yield* publish('I’m working through your request.');
        }
        continue;
      }
      if (event.type === 'item') {
        if (event.item.type === 'assistant_message' || event.item.type === 'reasoning') continue;
        if (event.item.type === 'tool_call') {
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
      const messages: z.infer<typeof message>[] = [];
      let work: string | undefined;
      for (const { item } of calls) {
        if (item.type !== 'tool_call') continue;
        if (item.toolName !== tellUser.name) {
          work ??= item.toolName;
          continue;
        }
        const parsed = message.safeParse(item.input);
        if (parsed.success && !(recovering && parsed.data.progress)) messages.push(parsed.data);
      }
      if (messages.length) {
        // A message sent alongside work precedes its result, even if the model omitted progress.
        delivery = (!recovering && work) || messages.every((entry) => entry.progress) ? 'progress' : 'answered';
        yield* publish(messages.map((entry) => entry.message).join('\n\n'));
      } else if (!recovering && work) {
        const acknowledge = human && delivery === 'waiting';
        delivery = 'progress';
        if (acknowledge) yield* publish(acknowledgement(work));
      } else if (recovering && delivery === 'progress') {
        throw new Error(
          'The Assistant could not deliver a final answer. Ask it to report the result without repeating the work.',
        );
      }
      // Recovery uses tell_user as structured output only. Never dispatch a second
      // operation, even if a provider emits a call outside the advertised tools.
      if (!recovering) yield* calls;
      yield { ...event, continuation: undefined, stopReason: !recovering && calls.length ? 'tool_use' : 'end_turn' };
    }
  }

  const wrapped: ModelRegistry = {
    list: () => models.list(),
    resolve(ref) {
      const model = models.resolve(ref);
      return {
        ...model,
        stream: (request, signal, dispatched) => stream(model, request, signal, dispatched),
      };
    },
  };
  return {
    models: wrapped,
    recover() {
      if (!human || recovering || delivery === 'off' || delivery === 'answered') return;
      recovering = true;
      return recovery;
    },
  };
}
