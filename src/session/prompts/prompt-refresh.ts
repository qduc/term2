import { randomUUID } from 'node:crypto';
import type { Item, ItemId } from '../../model/index.js';

// Only strip our own transient messages, never a client-supplied item with a similar ID.
const prefix = `prompt-refresh:${randomUUID()}:`;
export const isPromptUpdate = (item: Item) => item.type === 'user_message' && item.id.startsWith(prefix);

/** One live prompt baseline. A rebuilt surface reads fresh sources, so its old
 * overlays must never be replayed into it or persisted as human messages. */
export type PromptSource = {
  name: string;
  initial: string;
  read: () => string | undefined; // undefined means unavailable, not removed
};

export function createPromptRefresh(sources: PromptSource[]) {
  const current = sources.map((source) => source.initial);
  const updates = new Map<ItemId, Item>();
  let compacted: Item | undefined;
  function notice(id: string, prior: string[]): Item | undefined {
    const changes = sources.flatMap(({ name }, i) =>
      current[i] === prior[i]
        ? []
        : [
            current[i]
              ? `${name} (full replacement):\n${current[i]}`
              : `${name} removed. Its previous contents no longer apply.`,
          ],
    );
    if (!changes.length) return undefined;
    return {
      type: 'user_message',
      id: `${prefix}${id}` as ItemId,
      content: [{ type: 'text', text: `[Automatic context update]\n${changes.join('\n\n')}` }],
    };
  }
  return {
    admit(anchor: ItemId) {
      const prior = current.slice();
      for (const [i, source] of sources.entries()) {
        try {
          current[i] = source.read() ?? prior[i]!;
        } catch {
          // Never fail a committed turn or treat a transient read error as deletion.
        }
      }
      const update = notice(anchor, prior);
      if (update) updates.set(anchor, update);
    },
    rebase(history: readonly Item[], force: boolean) {
      if (!force && [...updates.keys()].every((id) => history.some((item) => item.id === id))) return;
      updates.clear();
      compacted = notice(
        'baseline',
        sources.map((source) => source.initial),
      );
    },
    project(input: readonly Item[]): readonly Item[] {
      // A live-prefix compaction request can pass through preparation twice.
      if (!updates.size && !compacted && !input.some(isPromptUpdate)) return input;
      const result: Item[] = [];
      for (const item of input) {
        if (isPromptUpdate(item)) continue;
        const update = updates.get(item.id);
        if (update) result.push(update);
        result.push(item);
      }
      // Keep the replacement after the checkpoint, not inside its discarded prefix.
      if (compacted)
        result.splice(result[0]?.type === 'summary' || result[0]?.type === 'provider_opaque' ? 1 : 0, 0, compacted);
      return result;
    },
  };
}

export type PromptRefresh = ReturnType<typeof createPromptRefresh>;
