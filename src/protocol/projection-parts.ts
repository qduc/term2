import type { DirectSessionRotationFact } from '../session/session-rotation.js';
import type { Fact } from '../session/facts.js';
import { directDraftId } from '../session/state.js';
import type {
  WireConfiguration,
  WireEvent,
  WireEventPayloads,
  WireEventType,
  WireModel,
  WireSnapshot,
} from './wire.js';
import { publicJson, publicMessage, publicToolContent } from './public.js';

/** Carry only public identities across a provider history edit, never the provider history itself. */
export function publicHistoryEdit(
  fact: Extract<Fact, { type: 'history_replaced' }>,
  state: WireSnapshot,
): WireEventPayloads['history_replaced'] {
  const known = fact.retainTranscript ? null : new Set(state.messages.map((message) => message.id));
  let editedMessage: WireEventPayloads['history_replaced']['editedMessage'];
  if (fact.editedMessageId) {
    const existing = state.messages.find((message) => message.id === fact.editedMessageId);
    const item = fact.history.find((entry) => entry.id === fact.editedMessageId);
    if (!existing || !item || item.type !== 'user_message') throw new Error('Edited public message is missing');
    const projected = publicMessage(item, existing.turnId ?? '');
    if (!projected) throw new Error('Edited public message cannot be projected');
    editedMessage = {
      ...existing,
      content: projected.content,
      text: projected.text,
      ...(fact.editedTurnId ? { turnId: fact.editedTurnId } : {}),
    };
  }
  return {
    reason: fact.reason,
    ...(known ? { retainedMessageIds: fact.history.filter((item) => known.has(item.id)).map((item) => item.id) } : {}),
    ...(fact.retainTranscript ? { retainTranscript: true as const } : {}),
    ...(fact.compactionId !== undefined ? { compactionId: fact.compactionId } : {}),
    ...(fact.supersededTurnId !== undefined ? { supersededTurnId: fact.supersededTurnId } : {}),
    ...(editedMessage ? { editedMessage } : {}),
  };
}

type EventFactory = <K extends WireEventType>(
  type: K,
  payload: WireEventPayloads[K],
  seq: number | null,
  turnId: string | null,
) => WireEvent;
type ToolIdentity = (executionId: string) => Partial<WireEventPayloads['tool_finished']>;

/** Public configuration copied from an accepted configuration or rotation; never intent/profile. */
export function rotationConfiguration(
  fact: DirectSessionRotationFact | Extract<Fact, { type: 'configuration_changed' }>,
): WireConfiguration & { readonly model: WireModel } {
  return {
    model: { provider: fact.configuration.model.provider, model: fact.configuration.model.model },
    ...(fact.configuration.reasoning !== undefined ? { reasoning: fact.configuration.reasoning } : {}),
    ...(fact.configuration.temperature !== undefined ? { temperature: fact.configuration.temperature } : {}),
  };
}

export function projectItem(
  fact: Extract<Fact, { type: 'item' }>,
  seq: number,
  event: EventFactory,
  toolIdentity: ToolIdentity,
): readonly WireEvent[] {
  if (fact.display === false) return [];
  const { item, executionId, turnId } = fact;
  if (item.type === 'tool_call') {
    if (!executionId) throw new Error('Tool call fact has no execution identity');
    return [
      event(
        'tool_called',
        {
          tool: {
            executionId,
            turnId,
            callId: item.callId,
            toolName: item.toolName,
            input: publicJson(item.input),
            status: 'called',
          },
        },
        seq,
        turnId,
      ),
    ];
  }
  if (item.type === 'tool_result') {
    if (!executionId) throw new Error('Tool result fact has no execution identity');
    // The provider-facing result is a separate accepted fact. Upsert by occurrence
    // instead of suppressing it using current capture state during historical replay.
    return [
      event(
        'tool_finished',
        {
          executionId,
          ...toolIdentity(executionId),
          output: item.output,
          isError: item.isError,
          ...(item.providerOutput ? { content: publicToolContent(item.providerOutput) } : {}),
        },
        seq,
        turnId,
      ),
    ];
  }
  if (item.type === 'reasoning')
    return [
      event('reasoning', { text: item.summary, messageId: item.id, modelStep: fact.modelStep ?? null }, seq, turnId),
    ];
  const message = publicMessage(item, turnId, fact.modelStep, executionId);
  if (!message) return [];
  if (item.type !== 'assistant_message') return [event('message', { message }, seq, turnId)];
  return [event('message', { message, replacesDraftId: directDraftId(turnId, fact.modelStep) }, seq, turnId)];
}

/** Withdrawal settles display only; it is not an accepted model answer. */
export function projectTextDelta(
  fact: Extract<Fact, { type: 'text_delta' }>,
  seq: number,
  state: WireSnapshot,
  event: EventFactory,
): readonly WireEvent[] {
  const messageId = directDraftId(fact.turnId, fact.modelStep);
  if (fact.withdrawn) {
    const message = state.messages.find((item) => item.id === messageId);
    return message
      ? [
          event(
            'message',
            {
              message: {
                ...message,
                draft: false,
                presentation: { ...message.presentation, withdrawn: true },
              },
            },
            seq,
            fact.turnId,
          ),
        ]
      : [];
  }
  return [event('text_delta', { delta: fact.delta, modelStep: fact.modelStep ?? 1, messageId }, seq, fact.turnId)];
}
