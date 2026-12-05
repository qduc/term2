/** Store contract, message projection, and short-reference resolution for the canonical session browser. */
import type { Kind } from '../../tools/session-browser/session-browser-port.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX = /^[0-9a-f-]{4,36}$/i;

export type ProjectedMessage = { index: number; kind: Kind; text: string; toolName?: string };

export type BrowsableMessage = {
  sender?: string;
  text?: unknown;
  command?: unknown;
  output?: unknown;
  toolName?: string;
  task?: unknown;
  finalText?: unknown;
};

export interface BrowsableConversation {
  id: string;
  createdAt: string;
  updatedAt?: string;
  projectPath?: string;
  model?: string;
  provider?: string;
  rolloverFrom?: string;
  messages: readonly BrowsableMessage[];
}

export type LoadConversationForProjectResult =
  | { status: 'loaded'; conversation: BrowsableConversation; sourceVersion?: string }
  | { status: 'not_found' }
  | { status: 'ambiguous'; candidates: Array<{ id: string; shortRef: string }> }
  | { status: 'project_mismatch'; conversation: BrowsableConversation }
  | { status: 'unreadable'; error: unknown };

export type BrowseConversationsForProjectResult = {
  conversations: BrowsableConversation[];
  unavailable: number;
  sourceVersions: Map<string, string>;
  directoryVersion?: string;
};

export type ConversationLockDiagnostic =
  | { status: 'held'; pid: number; startedAt: string; host: string }
  | { status: 'stale'; pid: number; startedAt: string; host: string }
  | { status: 'corrupt' };

/** The conversation store the session browser reads. */
export interface SessionBrowserStore {
  browse(projectPath: string, sshHost?: string, idPrefix?: string): BrowseConversationsForProjectResult;
  sourceVersion(id: string): string | null;
  directoryVersion(): string | null;
  loadForProject(id: string, projectPath: string, sshHost?: string): LoadConversationForProjectResult;
  loadUnscoped(id: string): LoadConversationForProjectResult;
  lock(id: string): ConversationLockDiagnostic | null;
}

export function resolveConversationReference(
  reference: string,
  conversations: readonly Pick<BrowsableConversation, 'id'>[],
): { kind: 'resolved'; id: string } | { kind: 'ambiguous'; candidates: Array<{ id: string; shortRef: string }> } {
  const exact = conversations.find((conversation) => conversation.id === reference);
  if (exact || UUID.test(reference) || !UUID_PREFIX.test(reference)) {
    return { kind: 'resolved', id: exact?.id ?? reference };
  }
  const matches = conversations.filter(
    (conversation) => UUID.test(conversation.id) && conversation.id.toLowerCase().startsWith(reference.toLowerCase()),
  );
  if (matches.length === 1) return { kind: 'resolved', id: matches[0]!.id };
  if (matches.length > 1) {
    const refs = uniqueConversationShortRefs(conversations);
    return {
      kind: 'ambiguous',
      candidates: matches.map((conversation) => ({
        id: conversation.id,
        shortRef: refs.get(conversation.id) ?? conversation.id,
      })),
    };
  }
  return { kind: 'resolved', id: reference };
}

export function uniqueConversationShortRefs(
  conversations: readonly Pick<BrowsableConversation, 'id'>[],
): Map<string, string> {
  const ids = conversations.map((conversation) => conversation.id);

  // Group candidates with length >= 8 by their lowercased 8-character prefix.
  const prefixBuckets = new Map<string, string[]>();
  for (const id of ids) {
    if (id.length >= 8) {
      const prefix8 = id.slice(0, 8).toLowerCase();
      const bucket = prefixBuckets.get(prefix8);
      if (bucket) {
        bucket.push(id);
      } else {
        prefixBuckets.set(prefix8, [id]);
      }
    }
  }

  return new Map(
    ids.map((id) => {
      if (!UUID.test(id)) return [id, id];
      const prefix8 = id.slice(0, 8).toLowerCase();
      const bucket = prefixBuckets.get(prefix8);
      if (!bucket || bucket.length === 1) {
        return [id, id.slice(0, 8)];
      }
      let length = 8;
      while (length < id.length) {
        const targetPrefix = id.slice(0, length).toLowerCase();
        const hasCollision = bucket.some(
          (candidate) => candidate !== id && candidate.toLowerCase().startsWith(targetPrefix),
        );
        if (!hasCollision) break;
        length += 1;
      }
      return [id, id.slice(0, length)];
    }),
  );
}

export function projectConversation(conversation: BrowsableConversation) {
  const records: ProjectedMessage[] = [];
  let skipped = 0;
  for (let index = 0; index < conversation.messages.length; index++) {
    const message = conversation.messages[index]!;
    switch (message.sender) {
      case 'user':
        if (typeof message.text !== 'string') return null;
        records.push({ index, kind: 'user', text: message.text });
        break;
      case 'bot':
        if (typeof message.text !== 'string') return null;
        records.push({ index, kind: 'assistant', text: message.text });
        break;
      case 'reasoning':
        if (typeof message.text !== 'string') return null;
        records.push({ index, kind: 'reasoning', text: message.text });
        break;
      case 'system':
        if (typeof message.text !== 'string') return null;
        records.push({ index, kind: 'system', text: message.text });
        break;
      case 'command':
        if (typeof message.command !== 'string' || (message.output !== undefined && typeof message.output !== 'string'))
          return null;
        records.push({
          index,
          kind: 'tool',
          ...(message.toolName ? { toolName: message.toolName } : {}),
          text: message.output ? `${message.command}\n${message.output}` : message.command,
        });
        break;
      case 'subagent':
        if (
          typeof message.task !== 'string' ||
          (message.finalText !== undefined && typeof message.finalText !== 'string')
        )
          return null;
        records.push({
          index,
          kind: 'subagent',
          text: message.finalText !== undefined ? `${message.task}\n${message.finalText}` : message.task,
        });
        break;
      default:
        skipped++;
    }
  }
  return { records, skipped };
}
