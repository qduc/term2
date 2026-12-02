/**
 * OAuth and API token shapes, removed from prompts sent to external agents and from their reports before Term2
 * logs those events or a model reads them. The approval floor also refuses commands that name an agent's login
 * files. Both directions check every shape: Claude can see a Google token, and the reverse.
 *
 * Shapes:
 * - Google issues access tokens with the `ya29.` prefix and refresh tokens with the `1//` prefix (the forms in Google's
 *   OAuth 2.0 documentation and its token responses); both are followed by URL-safe base64 characters.
 * - Anthropic's keys and tokens start `sk-ant-` and a kind with a version: `oat01` (OAuth access token, what `claude`
 *   signs in with), `ort01` (OAuth refresh token), `api03` (API key), `admin01` (admin key); then URL-safe base64.
 * - GitHub's classic personal, OAuth and app tokens start `ghp_`, `gho_`, `ghu_`, `ghs_` or `ghr_` then alphanumerics;
 *   a fine-grained personal token starts `github_pat_` and may have underscores in its payload.
 * The minimum length keeps ordinary text such as `1//` in a comment from matching. Term2 never reads a token file to
 * learn a value; it matches the shape only.
 */
const TOKENS =
  /\b(?:ya29\.[A-Za-z0-9_\-.]{20,}|1\/\/[A-Za-z0-9_-]{20,}|sk-ant-(?:oat|ort|api|admin)\d{2}-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
/** A tail that may be the start of a token whose rest arrives in the next delta. */
const OPEN_TAIL =
  /\b(?:y|ya|ya2|ya29|ya29\.[A-Za-z0-9_\-.]*|1|1\/|1\/\/[A-Za-z0-9_-]*|s|sk|sk-|sk-a|sk-an|sk-ant|sk-ant-[a-z0-9]*|sk-ant-(?:oat|ort|api|admin)\d{2}-[A-Za-z0-9_-]*|g|gh|gh[pousr]|gh[pousr]_[A-Za-z0-9]*|gi|git|gith|githu|github|github_|github_p|github_pa|github_pat|github_pat_[A-Za-z0-9_]*)$/;

function redacted(token: string): string {
  if (token.startsWith('sk-ant-')) return '[REDACTED Anthropic token]';
  if (token.startsWith('gh') || token.startsWith('github_pat_')) return '[REDACTED GitHub token]';
  return '[REDACTED Google token]';
}

export function redactAgentTokens(text: string): string {
  return text.replace(TOKENS, redacted);
}

/** The value with every string in it redacted (objects and arrays copied; other values kept). */
export function redactTokensDeep<T>(value: T): T {
  if (typeof value === 'string') return redactAgentTokens(value) as T;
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
    return redactAgentTokens(text.slice(0, cut));
  }

  flush(): string {
    const rest = this.#held;
    this.#held = '';
    return redactAgentTokens(rest);
  }
}
