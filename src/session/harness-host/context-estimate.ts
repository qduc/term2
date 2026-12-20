/**
 * Estimate ceil(bytes / 4) of { instructions, tools, history }. Use the chat serializer for chat continuity
 * so readable reasoning and its wire payload count once. Keep the legacy estimate for other histories.
 */
import type { ContextEstimator, Item, ToolSpec } from '@qduc/agent-core';
import { projectHistoryForEstimate } from '../../model/providers/openai-chat-completions-messages.js';

/** Legacy stores the time a person typed each message; its estimate counts that ISO stamp's bytes. */
const HUMAN_INPUT_AT = new Date(0).toISOString();
/** Host-written user messages carry no humanInputAt in legacy; the harness names its summary requests `compact_request_*`. */
const HOST_USER_MESSAGE = /^compact_request_/;
/** The engine names a tool result `<turnId>:exec:<n>:result`; legacy tags both halves with the turn. */
const RESULT_ID = /^(.+):exec:\d+:result$/;

function legacyContent(parts: Extract<Item, { type: 'user_message' }>['content'], textType: string): unknown {
  if (parts.length === 1 && parts[0]!.type === 'text' && textType === 'input_text') return parts[0]!.text;
  return parts.map((part) =>
    part.type === 'text'
      ? { type: textType, text: part.text }
      : { type: 'input_image', image: `data:${part.mediaType};base64,${part.data}` },
  );
}

/** History as legacy's ProviderInputItem list (user/assistant/system messages, function calls and results). */
function legacyEstimateHistory(history: readonly Item[]): unknown[] {
  const turnOf = new Map<string, string>();
  const names = new Map<string, string>();
  for (const item of history) {
    if (item.type === 'tool_call') names.set(item.callId, item.toolName);
    const turn = item.type === 'tool_result' ? RESULT_ID.exec(item.id)?.[1] : undefined;
    if (item.type === 'tool_result' && turn) turnOf.set(item.callId, turn);
  }
  const occurrences = new Map<string, number>();
  // Legacy tags a call with its turn and ordinal once the turn settles it; an open call has neither.
  const tags = (callId: string, opens: boolean) => {
    const turnId = turnOf.get(callId);
    if (!turnId) return {};
    const key = `${turnId ?? ''}\u0000${callId}`;
    const occurrence = (occurrences.get(key) ?? 0) + (opens || !occurrences.has(key) ? 1 : 0);
    occurrences.set(key, occurrence);
    return { ...(turnId ? { turnId } : {}), occurrence };
  };
  return history.flatMap((item): unknown[] => {
    switch (item.type) {
      case 'user_message':
        return [
          {
            role: 'user',
            type: 'message',
            content: legacyContent(item.content, 'input_text'),
            ...(HOST_USER_MESSAGE.test(item.id) ? {} : { humanInputAt: HUMAN_INPUT_AT }),
          },
        ];
      case 'assistant_message':
        return [{ type: 'message', role: 'assistant', content: legacyContent(item.content, 'output_text') }];
      case 'summary':
        return [{ role: 'system', type: 'message', content: item.text }];
      case 'tool_call':
        return [
          {
            type: 'function_call',
            callId: item.callId,
            name: item.toolName,
            arguments: item.rawArguments ?? JSON.stringify(item.input ?? {}),
            ...tags(item.callId, true),
          },
        ];
      case 'tool_result':
        return [
          {
            type: 'function_call_result',
            callId: item.callId,
            name: names.get(item.callId) ?? 'unknown',
            output: item.output,
            ...tags(item.callId, false),
          },
        ];
      case 'reasoning':
        // Legacy's estimate drops opaque reasoning; a readable summary is the only part it would count.
        return item.summary ? [{ type: 'reasoning', content: [{ type: 'input_text', text: item.summary }] }] : [];
      default:
        return [item.type === 'provider_input' ? item.input : item.item];
    }
  });
}

/** Tool declarations as legacy's request context holds them. */
function legacyTools(tools: readonly ToolSpec[] | undefined): unknown[] {
  return (tools ?? []).map((tool) =>
    tool.modelTool
      ? { type: 'custom', name: tool.name, description: tool.description, format: tool.modelTool.format }
      : { type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema },
  );
}

function legacyEstimateBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '');
}

export function term2ContextEstimator(provider: string): ContextEstimator {
  const project = (history: readonly Item[]) => projectHistoryForEstimate(history, provider, legacyEstimateHistory);
  return {
    requestTokens: (request) =>
      Math.ceil(
        legacyEstimateBytes({
          instructions: request.instructions ?? '',
          tools: legacyTools(request.tools),
          history: project(request.input),
        }) / 4,
      ),
    historyTokens: (history) => Math.ceil(legacyEstimateBytes(project(history)) / 4),
  };
}
