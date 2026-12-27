/** Only explicitly registered public detail bodies are addressable. The order
 * includes protected content and distinguishes byte-identical occurrences. */
import { createHash } from 'node:crypto';
import type { Item } from '../../model/index.js';
import type { ConversationEditorResult, EditorImage } from '../../shared/contracts/conversation-editor.js';

type Detail = Extract<ConversationEditorResult, { kind: 'detail' }>['content'];

export class EditError extends Error {
  constructor(message: string, readonly id?: string) {
    super(message);
  }
}

export class EditorTargets {
  readonly details = new Map<string, () => Detail>();
  private readonly order: number[] = [];
  constructor(private readonly revision: string, history: readonly Item[]) {
    let cursor = 0;
    for (const item of history) {
      this.order.push(cursor++);
      if (item.type === 'user_message') cursor += item.content.length;
      if (item.type === 'tool_result') cursor += item.providerOutput?.length ?? 1;
    }
  }
  next(index: number, part = 0) {
    const order = this.order[index]! + part;
    const id = createHash('sha256').update(`${this.revision}:${order}`).digest('hex').slice(0, 32);
    return { id, order };
  }
  image(index: number, part: number, mediaType: string, data: string): EditorImage {
    const target = this.next(index, part);
    this.details.set(target.id, () => ({ type: 'image', mediaType, data }));
    return { ...target, type: 'image', mediaType };
  }
}
