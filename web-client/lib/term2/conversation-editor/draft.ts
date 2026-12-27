import type {
  EditorChange,
  EditorSnapshot,
  EditorTool,
  EditorTurn,
} from '../../../../src/shared/contracts/conversation-editor';

export type {
  EditorSnapshot,
  EditorTurn,
  EditorTool,
  EditorResultPart,
} from '../../../../src/shared/contracts/conversation-editor';

/** Children stay in the draft when an ancestor is removed. Only the outermost removal goes on the wire. */
export type Draft = { removed: ReadonlySet<string>; edits: ReadonlyMap<string, string> };
export type Change =
  | { kind: 'remove'; ids: readonly string[] }
  | { kind: 'restore'; id: string }
  | { kind: 'edit'; turn: EditorTurn; text: string };
type History = { past: Draft[]; present: Draft; future: Draft[] };
export const initialHistory: History = { past: [], present: { removed: new Set(), edits: new Map() }, future: [] };

export function changeDraft({ past, present, future }: History, action: Change | 'undo' | 'redo'): History {
  if (action === 'undo') return { past: past.slice(0, -1), present: past.at(-1)!, future: [...future, present] };
  if (action === 'redo') return { past: [...past, present], present: future.at(-1)!, future: future.slice(0, -1) };
  const next = { ...present };
  if (action.kind === 'edit') {
    const edits = new Map(next.edits);
    if (action.turn.text === action.text) edits.delete(action.turn.id);
    else edits.set(action.turn.id, action.text);
    next.edits = edits;
  } else {
    const removed = new Set(next.removed);
    if (action.kind === 'restore') removed.delete(action.id);
    else for (const id of action.ids) removed.add(id);
    next.removed = removed;
  }
  return { past: [...past, present], present: next, future: [] };
}

export function count(n: number, item: string): string {
  return `${n} ${item}${n === 1 ? '' : 's'}`;
}

export type Scope = { ids: readonly string[]; label: string; description: string };

/** Count the still-present contents, including anything hidden by disclosure or outside the viewport. */
export function removalScope(targets: readonly (EditorTurn | EditorTool)[], draft: Draft) {
  let turns = 0,
    replies = 0,
    tools = 0,
    images = 0,
    texts = 0;
  for (const target of targets) {
    const blocks = 'blocks' in target ? target.blocks : [target];
    if ('blocks' in target) {
      turns++;
      images += target.images.filter((p) => !draft.removed.has(p.id)).length;
    }
    for (const block of blocks) {
      if (block.type === 'assistant') {
        replies++;
        continue;
      }
      if (draft.removed.has(block.id)) continue;
      tools++;
      for (const part of block.parts) {
        if (draft.removed.has(part.id)) continue;
        if (part.type === 'image') images++;
        else texts++;
      }
    }
  }
  const label = turns === 1 ? 'turn' : turns ? count(turns, 'turn') : 'tool interaction';
  const description = [
    turns && count(turns, 'turn'),
    replies && `${replies} ${replies === 1 ? 'reply' : 'replies'}`,
    tools && count(tools, 'tool interaction'),
    texts && count(texts, 'result text block'),
    images && count(images, 'image'),
  ]
    .filter(Boolean)
    .join(' · ');
  return { ids: targets.map((target) => target.id), label, description, tools, images };
}

/** Use model order, never rendering order (a batched tool's result can follow the next call). */
export function projectDraft(snapshot: EditorSnapshot, draft: Draft) {
  const changes: EditorChange[] = [];
  const invalid = new Set<string>();
  const modified = new Set<string>();
  const totals = { turn: 0, tool: 0, image: 0, 'text block': 0, edit: 0 };
  let firstOrder = Infinity,
    firstIndex = -1,
    firstId = '',
    lastOrder = -1,
    lastIndex = -1;
  snapshot.turns.forEach((turn, index) => {
    const changed = (target: { id: string; order: number }, type: keyof typeof totals) => {
      totals[type]++;
      modified.add(turn.id);
      if (target.order < firstOrder) {
        firstOrder = target.order;
        firstIndex = index;
        firstId = target.id;
      }
    };
    const removed = (target: { id: string; order: number }, type: keyof typeof totals) => {
      if (!draft.removed.has(target.id)) return false;
      changes.push({ kind: 'remove', id: target.id });
      changed(target, type);
      return true;
    };
    const retain = (order: number) => {
      if (lastOrder < order) {
        lastOrder = order;
        lastIndex = index;
      }
    };
    if (removed(turn, 'turn')) return;
    const text = draft.edits.get(turn.id);
    if (text !== undefined) {
      changes.push({ kind: 'edit', id: turn.id, text });
      changed(turn, 'edit');
    }
    retain(turn.order);
    if (turn.protectedThrough !== undefined) retain(turn.protectedThrough);
    let hasInput = Boolean((text ?? turn.text).trim() || turn.skill);
    for (const image of turn.images) {
      if (removed(image, 'image')) continue;
      hasInput = true;
      retain(image.order);
    }
    if (!hasInput && modified.has(turn.id)) invalid.add(turn.id);
    for (const block of turn.blocks) {
      if (block.type === 'assistant') {
        retain(block.order);
        continue;
      }
      if (removed(block, 'tool')) continue;
      retain(block.order);
      let empty = true;
      for (const part of block.parts) {
        if (removed(part, part.type === 'image' ? 'image' : 'text block')) continue;
        empty = false;
        retain(part.order);
      }
      // A result with no content becomes one placeholder at its original result position.
      if (empty && block.parts.length) retain(block.parts[0]!.order);
    }
  });
  const summary = Object.entries(totals)
    .filter(([, n]) => n)
    .map(([type, n]) => count(n, type) + (type === 'edit' ? '' : ' removed'))
    .join(' · ');
  if (snapshot.protectedThrough !== undefined && snapshot.protectedThrough > lastOrder) {
    lastOrder = snapshot.protectedThrough;
    lastIndex = snapshot.turns.findLastIndex((turn) => turn.order <= lastOrder);
  }
  const cache = firstOrder < lastOrder ? { firstId, firstIndex, lastIndex } : null;
  return { changes, invalid, modified, summary, cache };
}
