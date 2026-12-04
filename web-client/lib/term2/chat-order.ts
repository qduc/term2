import type { SessionListItem } from './types';

/**
 * When the person last spoke in a chat. Sidebar order and the time shown beside each row use this, not `updatedAt`,
 * which every assistant token and background task also moves: with several chats running, ordering by it reshuffles
 * the list constantly. A chat with no human message yet falls back to when it was created.
 */
export function chatActivityAt(session: Pick<SessionListItem, 'lastUserMessageAt' | 'createdAt'>): string {
  return session.lastUserMessageAt ?? session.createdAt;
}

/** Newest human message first; the id breaks ties so the order is stable. */
export function compareChats(a: SessionListItem, b: SessionListItem): number {
  const left = chatActivityAt(a);
  const right = chatActivityAt(b);
  return left > right ? -1 : left < right ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
