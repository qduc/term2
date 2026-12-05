/** Explicit public DTO construction. Never spread provider items, settings or engine handles. */
import type { InteractionRequest } from '../engine/types.js';
import type { DirectTaskInteraction } from '../session/background/background-types.js';
import type { Item } from '../model/index.js';
import { isWireGrant, parseWireOrigin } from './parse.js';
import { interactionQuestions } from './questions.js';
import type { JsonValue, WireContent, WireInteraction, WireMessage, WireTerminal } from './wire.js';

/** Copy plain tool presentation/input into JSON data; no truncation or live objects. */
export function publicJson(value: unknown): JsonValue {
  if (value === undefined) return null;
  // Source objects are immutable once accepted, and every snapshot re-projects all of history,
  // so the public copy is made once per source object and shared.
  const cacheable = typeof value === 'object' && value !== null;
  if (cacheable) {
    const hit = publicJsonCopies.get(value);
    if (hit !== undefined) return hit;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError('Public tool data must be JSON serializable');
  const copy = JSON.parse(encoded) as JsonValue;
  if (cacheable) publicJsonCopies.set(value, copy);
  return copy;
}
const publicJsonCopies = new WeakMap<object, JsonValue>();
const finalWindowCopies = new WeakMap<object, unknown>();
function finalWindowCopy<T extends object>(window: T): T {
  let copy = finalWindowCopies.get(window) as T | undefined;
  if (copy === undefined) finalWindowCopies.set(window, (copy = structuredClone(window)));
  return copy;
}
export function publicContent(content: readonly WireContent[]): readonly WireContent[] {
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image', mediaType: part.mediaType, data: part.data, ...(part.detail ? { detail: part.detail } : {}) },
  );
}
export function contentText(content: readonly WireContent[]): string {
  return content.map((part) => (part.type === 'text' ? part.text : '[image]')).join('');
}
export function publicInteraction(
  request: InteractionRequest & Partial<Pick<DirectTaskInteraction, 'taskId' | 'sessionId' | 'origin'>>,
): WireInteraction {
  return {
    requestId: request.requestId,
    turnId: request.turnId,
    ...(request.taskId ? { taskId: request.taskId } : {}),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.origin ? { origin: parseWireOrigin(request.origin) } : {}),
    ...(request.executionId ? { executionId: request.executionId } : {}),
    ...(request.parentExecutionId ? { parentExecutionId: request.parentExecutionId } : {}),
    supportedGrants: (request.grants ?? []).filter(isWireGrant),
    ...(interactionQuestions(request) ? { questions: interactionQuestions(request) } : {}),
    kind: request.kind,
    toolName: request.toolName,
    input: publicJson(request.input),
    summary: request.summary,
    ...(request.detail !== undefined ? { detail: request.detail } : {}),
    ...(request.risk ? { risk: request.risk } : {}),
    ...(request.presentation
      ? { presentation: publicJson(request.presentation) as NonNullable<WireInteraction['presentation']> }
      : {}),
  };
}
/** Opaque provider/reasoning/call items are never exposed as transcript messages. */
export function publicMessage(
  item: Item,
  turnId: string,
  modelStep?: number,
  _executionId?: string,
): WireMessage | null {
  if (item.type === 'user_message' || item.type === 'assistant_message') {
    const content = publicContent(item.content);
    return {
      id: item.id,
      role: item.type === 'user_message' ? 'user' : 'assistant',
      content,
      text: contentText(content),
      turnId,
      ...(modelStep !== undefined ? { modelStep } : {}),
    };
  }
  return null;
}

/** Normalize only known tool-result text/image parts, not opaque provider frames. */
export function publicToolContent(
  parts: readonly Readonly<Record<string, unknown>>[] | undefined,
): readonly WireContent[] | undefined {
  if (!parts) return undefined;
  const content: WireContent[] = [];
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    if (part.type === 'image' && part.image && typeof part.image === 'object') {
      const image = part.image as Record<string, unknown>;
      if (typeof image.data === 'string' && typeof image.mediaType === 'string') {
        content.push({ type: 'image', data: image.data, mediaType: image.mediaType });
      }
    }
  }
  return content;
}

/** Retain native stop reasons only when the accepted terminal actually supplies them.
 * A selected resolution stop is not cancellation; protocol never calls cancel for it.
 */
export function publicTerminal(terminal: WireTerminal): WireTerminal {
  return {
    outcome: terminal.outcome,
    ...(terminal.error
      ? {
          error: {
            kind: terminal.error.kind,
            message: terminal.error.message,
            retryable: terminal.error.retryable,
            ...(terminal.error.retryAfterMs !== undefined ? { retryAfterMs: terminal.error.retryAfterMs } : {}),
          },
        }
      : {}),
    ...(terminal.terminalCause !== undefined ? { terminalCause: terminal.terminalCause } : {}),
    ...(terminal.notice !== undefined ? { notice: terminal.notice } : {}),
    ...(terminal.finalText !== undefined ? { finalText: terminal.finalText } : {}),
    ...(terminal.finalWindow !== undefined ? { finalWindow: finalWindowCopy(terminal.finalWindow) } : {}),
  };
}
