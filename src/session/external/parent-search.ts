/**
 * The session's half of the Term2 bridge (docs/plans/subagents/acp-external-agents.md §6 Phase 4): what an external
 * agent's `term2_report_progress` and `term2_search_session` reach. The delegation side
 * (delegation/external/term2-bridge.ts) carries the calls and bounds their size and rate; this side decides what they
 * may read and show.
 *
 * Read scope: the parent conversation's user and assistant messages as the parent's model sees them, the text a
 * parent could put in a task itself. Tool calls and results, reasoning, other branches and other sessions are not
 * searched, so the bridge reads nothing the agent's sandbox or the parent's own words would not already give it.
 * Nothing here writes.
 */
import type { Item } from '../../model/index.js';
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
        .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
        .trim()
        .slice(0, MAX_PROGRESS_CHARS);
      if (line) progress(`${line}\n`);
    },
    searchSession: (query, limit) => searchConversation(history(), query, limit),
  };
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
    const text = item.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n')
      .trim();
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
