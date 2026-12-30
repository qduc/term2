import { CHAT_TITLE_MESSAGES, chatTitle, type ChatTitleMessage } from '../../shared/conversation/chat-title.js';
/** Lightweight title projection and bounded reads for resume rows. */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Fact } from '../facts.js';
import { directLogicalEnds } from '../log/rolling-log.js';

const TITLE_CAP_BYTES = 8 * 1024 * 1024;

/** The resume list's shorter title: the same chat title, cut for the TUI's narrower row. */
const SHORT_TITLE_MAX = 60;

export function firstPromptFromFacts(facts: readonly Fact[]): string | undefined {
  return chatTitle(userMessagesOf(facts), SHORT_TITLE_MAX);
}

/** The Client API title: the shared chat title over the opening user messages. */
export function canonicalTitleFromFacts(facts: readonly Fact[]): string | undefined {
  return chatTitle(userMessagesOf(facts));
}

function* userMessagesOf(facts: readonly Fact[]): Generator<ChatTitleMessage> {
  for (const fact of facts) {
    if (fact.type !== 'turn_started') continue;
    for (const item of fact.input) {
      if (item.type !== 'user_message') continue;
      yield {
        text: item.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
        hasImage: item.content.some((part) => part.type === 'image'),
      };
    }
  }
}

type LoggedTurnStart = {
  type?: string;
  input?: readonly { type?: string; content?: readonly { type?: string; text?: string }[] }[];
};

function turnStartFromLine(line: Buffer): LoggedTurnStart | undefined {
  if (!line.includes('turn_started')) return undefined;
  let fact: LoggedTurnStart;
  try {
    fact = JSON.parse(line.toString('utf8')).fact;
  } catch {
    return undefined;
  }
  return fact?.type === 'turn_started' && fact.input ? fact : undefined;
}

function* loggedUserMessages(fact: LoggedTurnStart): Generator<readonly { type?: string; text?: string }[]> {
  for (const item of fact.input ?? []) if (item.type === 'user_message' && item.content) yield item.content;
}

const partsText = (content: readonly { type?: string; text?: string }[], separator: string): string =>
  content.flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join(separator);

/** The chat title from the start of the root log, or absent when its opening is not in the cap. */
export function readDirectResumeTitle(filePath: string, byteLimit = TITLE_CAP_BYTES): string | undefined {
  const messages: ChatTitleMessage[] = [];
  scanTurnStarts(
    filePath,
    (fact) => {
      for (const content of loggedUserMessages(fact)) {
        messages.push({ text: partsText(content, ''), hasImage: content.some((part) => part.type === 'image') });
      }
      return messages.length >= CHAT_TITLE_MESSAGES;
    },
    byteLimit,
  );
  return chatTitle(messages, SHORT_TITLE_MAX);
}

/**
 * `--resume ls` row details legacy reads from the file: the whole first prompt (legacy shortens it
 * itself) and the head file's mtime (legacy ages rows by mtime, not by the last line's time).
 */
export function readDirectListDetails(
  directory: string,
  logicalIds: readonly string[],
): ReadonlyMap<string, { readonly firstUserMessage?: string; readonly updatedAt?: string }> {
  const ends = directLogicalEnds(path.resolve(directory));
  return new Map(
    logicalIds.map((id) => {
      const end = ends.get(id);
      let firstUserMessage: string | undefined;
      let updatedAt: string | undefined;
      try {
        firstUserMessage = end ? readFirstPrompt(end.rootPath) : undefined;
        updatedAt = end ? statSync(end.headPath).mtime.toISOString() : undefined;
      } catch {
        /* The catalogue row still lists it. */
      }
      return [
        id,
        {
          ...(firstUserMessage === undefined ? {} : { firstUserMessage }),
          ...(updatedAt === undefined ? {} : { updatedAt }),
        },
      ];
    }),
  );
}

/** The whole first prompt, whitespace collapsed, as legacy `--resume ls` reads it. */
function readFirstPrompt(filePath: string): string | undefined {
  let prompt: string | undefined;
  scanTurnStarts(filePath, (fact) => {
    for (const content of loggedUserMessages(fact)) {
      const text = partsText(content, ' ').replace(/\s+/g, ' ').trim();
      if (text) {
        prompt = text;
        return true;
      }
    }
    return false;
  });
  return prompt;
}

/** Visits each `turn_started` fact from the start of a log, within the cap, until `visit` returns true. */
function scanTurnStarts(
  filePath: string,
  visit: (fact: LoggedTurnStart) => boolean,
  byteLimit = TITLE_CAP_BYTES,
): void {
  const fd = openSync(filePath, 'r');
  try {
    let pending = Buffer.alloc(0);
    let position = 0;
    while (position < byteLimit) {
      const want = Math.min(64 * 1024, byteLimit - position);
      const chunk = Buffer.alloc(want);
      const n = readSync(fd, chunk, 0, want, position);
      if (n <= 0) return;
      position += n;
      pending = Buffer.concat([pending, chunk.subarray(0, n)]);
      let start = 0;
      while (start < pending.length) {
        const end = pending.indexOf(0x0a, start);
        if (end < 0) break;
        const fact = turnStartFromLine(pending.subarray(start, end));
        if (fact && visit(fact)) return;
        start = end + 1;
      }
      pending = pending.subarray(start);
      if (pending.length >= byteLimit) return;
    }
  } finally {
    closeSync(fd);
  }
}
