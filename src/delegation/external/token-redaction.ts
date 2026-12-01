/**
 * Google OAuth token shapes, removed from everything an external agent reports (text and thought deltas, tool titles,
 * inputs and output, permission requests) before Term2 logs it or a model reads it. The floor refuses a command that
 * names agy's login files (approval-bridge.ts); this is the second line, for a token that reaches output anyway.
 *
 * Shapes: Google issues access tokens with the `ya29.` prefix and refresh tokens with the `1//` prefix (the forms in
 * Google's OAuth 2.0 documentation and its token responses); both are followed by URL-safe base64 characters. The
 * minimum length keeps ordinary text such as `1//` in a comment from matching. Term2 never reads a token file to
 * learn the value; it matches the shape only.
 */
const TOKENS = /\b(?:ya29\.[A-Za-z0-9_\-.]{20,}|1\/\/[A-Za-z0-9_-]{20,})/g;
/** A tail that may be the start of a token whose rest arrives in the next delta. */
const OPEN_TAIL = /\b(?:y|ya|ya2|ya29|ya29\.[A-Za-z0-9_\-.]*|1|1\/|1\/\/[A-Za-z0-9_-]*)$/;
const REDACTED = '[REDACTED Google token]';

export function redactGoogleTokens(text: string): string {
  return text.replace(TOKENS, REDACTED);
}

/** The value with every string in it redacted (objects and arrays copied; other values kept). */
export function redactTokensDeep<T>(value: T): T {
  if (typeof value === 'string') return redactGoogleTokens(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactTokensDeep(entry)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactTokensDeep(entry)]),
    ) as T;
  return value;
}

/**
 * Redacts a stream of deltas, where a token can be split across two of them: a tail that could still be a token is
 * held until the next delta shows its end, or until `flush` (another event, or the prompt's end).
 */
export class DeltaRedactor {
  #held = '';

  push(delta: string): string {
    const text = this.#held + delta;
    const open = OPEN_TAIL.exec(text);
    const cut = open ? open.index : text.length;
    this.#held = text.slice(cut);
    return redactGoogleTokens(text.slice(0, cut));
  }

  flush(): string {
    const rest = this.#held;
    this.#held = '';
    return redactGoogleTokens(rest);
  }
}
