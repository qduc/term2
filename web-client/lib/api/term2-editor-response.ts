import type {
  ConversationEditorRequest,
  ConversationEditorResult,
  EditorImage,
  EditorResultPart,
  EditorTurn,
} from '../../../src/shared/contracts/conversation-editor';
import { id, object, only, Term2ApiError } from './term2-response';

function invalid(): never {
  throw new Term2ApiError(503, 'Invalid conversation editor response');
}

function body(value: unknown): string {
  return typeof value === 'string' ? value : invalid();
}

function target(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/u.test(value) ? value : invalid();
}

function position(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

function mediaType(value: unknown): string {
  return typeof value === 'string' && /^image\/(?:png|jpeg|gif|webp)$/u.test(value) ? value : invalid();
}

function image(value: unknown): EditorImage {
  const part = object(value);
  only(part, ['type', 'id', 'order', 'mediaType']);
  if (part.type !== 'image') invalid();
  return { type: 'image', id: target(part.id), order: position(part.order), mediaType: mediaType(part.mediaType) };
}

function resultPart(value: unknown): EditorResultPart {
  const part = object(value);
  if (part.type === 'image') return image(part);
  only(part, ['type', 'id', 'order', 'text']);
  if (part.type !== 'text') invalid();
  return {
    type: 'text', id: target(part.id), order: position(part.order),
    ...(part.text === undefined ? {} : { text: body(part.text) }),
  };
}

function block(value: unknown): EditorTurn['blocks'][number] {
  const item = object(value);
  if (item.type === 'assistant') {
    only(item, ['type', 'text', 'order']);
    return { type: 'assistant', text: body(item.text), order: position(item.order) };
  }
  only(item, ['type', 'id', 'name', 'order', 'isError', 'parts', 'readOnly', 'removalBlocked']);
  if (item.type !== 'tool' || typeof item.isError !== 'boolean' || !Array.isArray(item.parts)) invalid();
  return {
    type: 'tool', id: target(item.id), order: position(item.order), name: body(item.name),
    isError: item.isError, parts: item.parts.map(resultPart),
    ...(item.removalBlocked === undefined ? {} : { removalBlocked: body(item.removalBlocked) }),
    ...(item.readOnly === undefined ? {} : { readOnly: body(item.readOnly) }),
  };
}

function turn(value: unknown): EditorTurn {
  const item = object(value);
  only(item, ['id', 'order', 'text', 'images', 'blocks', 'readOnly', 'skill', 'tokens', 'protectedThrough']);
  if (!Array.isArray(item.images) || !Array.isArray(item.blocks)) invalid();
  return {
    id: target(item.id), order: position(item.order), text: body(item.text),
    images: item.images.map(image), blocks: item.blocks.map(block),
    ...(item.protectedThrough === undefined ? {} : { protectedThrough: position(item.protectedThrough) }),
    ...(item.skill === undefined ? {} : { skill: body(item.skill) }),
    ...(item.readOnly === undefined ? {} : { readOnly: body(item.readOnly) }),
    ...(item.tokens === undefined ? {} : { tokens: position(item.tokens) }),
  };
}

/** Never interpret an unrelated success envelope as a completed or absent fork. */
export function parseEditorResponse(request: ConversationEditorRequest, value: unknown): ConversationEditorResult {
  const result = object(value);
  if (result.kind === 'error') {
    only(result, ['kind', 'code', 'message', 'id']);
    const { code } = result;
    if (code !== 'stale' && code !== 'busy' && code !== 'invalid' && code !== 'conflict' && code !== 'unavailable') invalid();
    return { kind: 'error', code, message: body(result.message), ...(result.id === undefined ? {} : { id: target(result.id) }) };
  }
  if (request.kind === 'lookup' && result.kind === 'missing') {
    only(result, ['kind']);
    return { kind: 'missing' };
  }
  if ((request.kind === 'lookup' || request.kind === 'commit') && result.kind === 'committed') {
    only(result, ['kind', 'sessionId']);
    return { kind: 'committed', sessionId: id(result.sessionId) };
  }
  if (request.kind === 'detail' && result.kind === 'detail') {
    only(result, ['kind', 'content']);
    const content = object(result.content);
    if (content.type === 'text') {
      only(content, ['type', 'text']);
      return { kind: 'detail', content: { type: 'text', text: body(content.text) } };
    }
    only(content, ['type', 'mediaType', 'data']);
    if (content.type !== 'image') invalid();
    return { kind: 'detail', content: { type: 'image', mediaType: mediaType(content.mediaType), data: body(content.data) } };
  }
  if (request.kind !== 'snapshot' || result.kind !== 'snapshot' || !Array.isArray(result.turns)) invalid();
  only(result, ['kind', 'turns', 'revision', 'notice', 'protectedThrough']);
  return {
    kind: 'snapshot', turns: result.turns.map(turn), revision: target(result.revision),
    ...(result.protectedThrough === undefined ? {} : { protectedThrough: position(result.protectedThrough) }),
    ...(result.notice === undefined ? {} : { notice: body(result.notice) }),
  };
}
