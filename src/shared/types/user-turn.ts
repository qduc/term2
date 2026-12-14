export type UserTurnImage = {
  id: string;
  data: string;
  mimeType: string;
  byteSize: number;
  displayNumber: number;
};

export type SkillAttachment = {
  name: string;
  description: string;
  body: string;
};

export type UserTurn = {
  /** Host receipt time for human input only; retained across queue waits and replay. */
  humanInputAt?: string;
  /** Inherited human arrival on a nonhuman rollover brief; never a new arrival. */
  humanInputBaseline?: string;
  text: string;
  images?: UserTurnImage[];
  skill?: SkillAttachment;
};

const IMAGE_SENTINEL_PATTERN = /\uE000[^\uE000\uE001]*\uE001\s*/g;
const ORPHANED_IMAGE_SENTINEL_MARKER_PATTERN = /[\uE000\uE001]/g;

function stripImageSentinels(text: string): string {
  return text.replace(IMAGE_SENTINEL_PATTERN, '').replace(ORPHANED_IMAGE_SENTINEL_MARKER_PATTERN, '');
}

export function normalizeUserTurn(input: string | UserTurn): UserTurn {
  if (typeof input === 'string') {
    return { text: stripImageSentinels(input) };
  }

  return {
    text: stripImageSentinels(input.text ?? ''),
    ...(input.images?.length ? { images: input.images } : {}),
    ...(input.skill ? { skill: input.skill } : {}),
    ...(input.humanInputAt !== undefined ? { humanInputAt: input.humanInputAt } : {}),
    ...(input.humanInputBaseline !== undefined ? { humanInputBaseline: input.humanInputBaseline } : {}),
  };
}

const SKILL_PREFIX = [
  '<system-notice>',
  'The user wants you to use this skill for the following request',
  '</system-notice>',
  '<skill>',
  '',
].join('\n');
const SKILL_SUFFIX = '\n</skill>\n\n---\n';

/** Recognize only the complete envelope emitted below. Keep the original prefix for edited resends. */
export function attachedSkill(text: string) {
  if (!text.startsWith(SKILL_PREFIX)) return;
  const end = text.indexOf(SKILL_SUFFIX, SKILL_PREFIX.length);
  if (end < 0) return;
  const offset = end + SKILL_SUFFIX.length;
  if (offset !== text.length && !text.startsWith('\n\n', offset)) return;
  const body = text.slice(SKILL_PREFIX.length, end);
  const label = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || 'Attached skill';
  return { label, body, prefix: text.slice(0, offset), request: text.slice(offset + 2) };
}

export function userRequest(text: string): string {
  const skill = attachedSkill(text);
  return skill ? skill.request.trim() || skill.label : text;
}

export function injectSkillIntoTurn(turn: UserTurn): UserTurn {
  if (!turn.skill) {
    return turn;
  }

  const wrapped = SKILL_PREFIX + turn.skill.body + SKILL_SUFFIX;

  return {
    ...turn,
    text: turn.text ? `${wrapped}\n\n${turn.text}` : wrapped,
  };
}
