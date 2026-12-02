/**
 * The session's half of the Term2 bridge (docs/plans/subagents/acp-external-agents.md §6 Phase 4): what an external
 * agent's `term2_report_progress` and `term2_search_session` reach. The delegation side
 * (delegation/external/term2-bridge.ts) carries the calls and bounds their size and rate; this side decides what they
 * may read and show.
 *
 * Read scope (`searchableHistory`): the messages a person typed into the parent conversation and the parent model's
 * replies, the text a parent could put in a task itself. Everything else in the history is left out, by allow-list:
 * tool calls and results, reasoning, and the user-role items Term2 writes itself (background task and shell
 * completions, which carry tool output; the personal-memory snapshot; a rollover brief; an orchestrator's message).
 * Other branches and other sessions are not searched. Nothing here writes.
 */
import type { Item } from '../../model/index.js';
import { redactAgentTokens } from '../../shared/lib/agent-token-redaction.js';
import type { DirectOrigin } from '../facade-types.js';
import type { DirectQueueState } from '../queue-types.js';
import type { ExternalBridgeHost, ExternalSessionMatches } from './external-agent-port.js';

const MAX_QUERY_CHARS = 500;
const MAX_TERMS = 20;
const MAX_RESULTS = 10;
const SNIPPET_CHARS = 300;
const MAX_PROGRESS_CHARS = 500;

export function bridgeHost(history: () => readonly Item[], progress: (line: string) => void): ExternalBridgeHost {
  return {
    progress(message) {
      const line = message
        .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ')
        .trim()
        .slice(0, MAX_PROGRESS_CHARS);
      if (line) progress(`${line}\n`);
    },
    searchSession: (query, limit) => searchConversation(history(), query, limit),
  };
}

/**
 * The history items the bridge may search. A person's message is admitted through the queue, and its item carries the
 * queue record's message id; an item Term2 injects as user-role text (ids `background:…`, `personal-memory:…`, a
 * check-in or a hook's notice) has no record, so it is not searched however its text reads.
 */
export function searchableHistory(replay: {
  readonly history: readonly Item[];
  readonly queue: DirectQueueState;
}): readonly Item[] {
  const typed = new Set(
    replay.queue.records.filter((record) => personTyped(record.request.origin)).map((record) => record.messageId),
  );
  return replay.history.filter(
    (item) => item.type === 'assistant_message' || (item.type === 'user_message' && typed.has(item.id)),
  );
}

/**
 * A submission a person wrote, by explicit allow-list of origins: the TUI, the headless CLI, an ACP client, the web
 * API, and a Discord human. Not `control` (Term2's rollover brief, an orchestrator, the control socket), not another
 * Discord agent or a reaction, and not a submission without an origin (none in this tree sends one; records from
 * before origins existed stay unsearched rather than guessed at).
 */
function personTyped(origin: DirectOrigin | undefined): boolean {
  if (!origin) return false;
  if (origin.kind === 'discord') return origin.source === 'human';
  return origin.kind === 'tui' || origin.kind === 'cli' || origin.kind === 'acp' || origin.kind === 'api';
}

/**
 * Messages matching any whitespace-separated term (case-insensitive), most terms matched first, newest first among
 * equals; each result is a snippet around its first match.
 */
function searchConversation(items: readonly Item[], query: string, limit: number): ExternalSessionMatches {
  const terms = [...new Set(query.slice(0, MAX_QUERY_CHARS).toLowerCase().split(/\s+/).filter(Boolean))].slice(
    0,
    MAX_TERMS,
  );
  if (!terms.length) return { results: [], total: 0 };
  const matches: { index: number; kind: 'user' | 'assistant'; text: string; score: number }[] = [];
  items.forEach((item, index) => {
    if (item.type !== 'user_message' && item.type !== 'assistant_message') return;
    // Scrub the full message: clipping first could leave a token fragment its shape would no longer match.
    const text = redactAgentTokens(
      item.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
        .trim(),
    );
    const lower = text.toLowerCase();
    const score = terms.filter((term) => lower.includes(term)).length;
    if (score) matches.push({ index, kind: item.type === 'user_message' ? 'user' : 'assistant', text, score });
  });
  matches.sort((a, b) => b.score - a.score || b.index - a.index);
  const count = Math.min(Math.max(Math.floor(limit) || 5, 1), MAX_RESULTS);
  return {
    results: matches.slice(0, count).map(({ index, kind, text }) => ({ index, kind, snippet: snippet(text, terms) })),
    total: matches.length,
  };
}

function snippet(text: string, terms: readonly string[]): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const lower = text.toLowerCase();
  const at = Math.min(...terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0));
  const start = Math.max(0, Math.min(text.length - SNIPPET_CHARS, at - Math.floor(SNIPPET_CHARS / 3)));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + SNIPPET_CHARS)}${
    start + SNIPPET_CHARS < text.length ? '…' : ''
  }`;
}
