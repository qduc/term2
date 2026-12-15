/**
 * The chat title every client shows: a short line drawn from what the person asked, with no model call.
 *
 * The first user message is often not the request itself: a skill envelope, a rollover briefing, a
 * pasted code block or error, a greeting. This reads past those to the person's own words, compacts
 * paths and links, and puts the point first, because the sidebar shows only about thirty characters.
 *
 * The web client bundles this file, so it imports nothing.
 */

export type ChatTitleMessage = { readonly text: string; readonly hasImage?: boolean };

/** Titles longer than this end at a word boundary with an ellipsis. */
const CHAT_TITLE_MAX = 80;
/** Only the opening messages decide a title, so it settles early and never tracks later turns. */
export const CHAT_TITLE_MESSAGES = 3;

const SKILL_END = '</skill>';
const BRIEFING_HEADING = '# Continuation briefing';
const SMALL_TALK =
  /^(?:hi|hello|hey|yo|good (?:day|morning|afternoon|evening)|nice to meet you|how are you|how can i help you today|thanks?(?: you)?|test(?:ing)?|ping)\W*$/i;
const FILLER =
  /^(?:(?:hey|hi|hello|ok(?:ay)?|so|now|alright)\b[,!.]?\s+)?(?:(?:can|could|would|will) (?:you|we) (?:please )?|please |i (?:want|need|would like) (?:you )?to |help me (?:to )?|let'?s )/i;

/** Title for a chat from its user messages in order, or undefined when none says anything yet. */
export function chatTitle(messages: Iterable<ChatTitleMessage>, max = CHAT_TITLE_MAX): string | undefined {
  let smallTalk: string | undefined;
  let considered = 0;
  for (const message of messages) {
    if (considered++ >= CHAT_TITLE_MESSAGES) break;
    const request = requestText(message.text);
    const title = request === undefined ? undefined : shorten(compact(request), max);
    if (!title) {
      if (message.hasImage) return smallTalk ?? '[image]';
      continue;
    }
    if (!SMALL_TALK.test(title)) return title;
    smallTalk ??= title;
  }
  return smallTalk;
}

/** The person's own words inside one message, past envelopes and pasted material. */
function requestText(raw: string): string | undefined {
  let text = raw;
  // A skill envelope (shared/types/user-turn) wraps the skill body; the request follows it, else the skill names it.
  const skillEnd = text.indexOf(SKILL_END);
  if (text.trimStart().startsWith('<system-notice>') && skillEnd >= 0) {
    const request = text.slice(skillEnd + SKILL_END.length).replace(/^\s*-{3,}\s*$/gm, '');
    text = request.trim() ? request : /<skill>\s*#\s+(.+)/.exec(text)?.[1] ?? '';
  }
  text = text.replace(/<system-notice>[\s\S]*?<\/system-notice>/g, '');
  if (text.trimStart().startsWith(BRIEFING_HEADING)) return briefingGoal(text);
  text = text.replace(/^\s*-{3,}\s*$/gm, '');
  // A fenced block is pasted material; a quoted block is usually a pasted error. Prefer the words around them.
  const own = text.replace(/```[\s\S]*?(?:```|$)/g, '\n');
  const lines = own.split('\n').filter((line) => line.trim());
  const prose = lines.filter((line) => !line.trimStart().startsWith('>'));
  if (prose.length) return prose.join('\n');
  return lines[0]?.replace(/^\s*>\s*/, '');
}

/** A rollover brief names its goal; fall back to the handoff's opening words. */
function briefingGoal(text: string): string | undefined {
  const goal = /^Goal:\s*(.+)$/m.exec(text)?.[1];
  if (goal) return goal;
  const handoff = /^## Handoff from the previous session\s*\n([\s\S]*?)(?:\n## |$)/m.exec(text)?.[1]?.trim();
  return handoff || undefined;
}

/** Shrink tokens that spend width without telling the chats apart. */
function compact(text: string): string {
  return text
    .replace(/\[([^\]\n]+)\]\((?:[^)\s]+)\)/g, '$1')
    .replace(/`(\S+:\/\/\S+?)`/g, '$1')
    .replace(/https?:\/\/github\.com\/[^/\s]+\/([^/\s]+)\/(?:pull|issues)\/(\d+)\S*/g, '$1#$2')
    .replace(/https?:\/\/github\.com\/[^/\s]+\/([^/\s#?]+)\S*/g, '$1')
    .replace(/https?:\/\/(?:www\.)?([^/\s]+)\S*/g, '$1')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '')
    .replace(/(?<![\w.])(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}\/?/g, (path) => path.replace(/\/$/, '').split('/').at(-1)!)
    .replace(/`([^`\n]{1,40})`/g, '$1')
    .replace(/^\s*#+\s+/, '')
    .replace(/^\s*\[[^\]\n]{1,20}\]\s+(?=\S)/, '');
}

/** First sentence, without conversational lead-ins, cut at a word boundary. */
function shorten(text: string, max: number): string | undefined {
  let title = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = title.split(/(?<=[.?!])\s+/, 1)[0]!;
  if (sentence.length >= 12) title = sentence;
  title = title
    .replace(FILLER, '')
    .trim()
    .replace(/[\s.,:;]+$/, '');
  if (title.length > max) {
    const cut = title.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
    const space = cut.lastIndexOf(' ');
    title = `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,.;:—-]+$/, '')}…`;
  }
  return title ? title[0]!.toUpperCase() + title.slice(1) : undefined;
}
