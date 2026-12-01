/**
 * Fixed leads of Term2's own re-login sentences (grok-auth.ts, codex-token-manager.ts).
 * ACP may return an authentication message only when it starts with one of these.
 * A provider body that merely mentions `term2 --` does not.
 */
export const GROK_NOT_LOGGED_IN_OPENING = 'Not logged in to Grok. Run `term2 --grok-login`';
export const GROK_IMPORTED_TOKEN_EXPIRED_OPENING =
  'The access token imported from the `grok` CLI has expired. Run `term2 --grok-login`';
export const GROK_NO_REFRESH_TOKEN_OPENING =
  'Grok access token expired and no refresh token is stored. Run `term2 --grok-login`';
export const CODEX_NOT_LOGGED_IN_OPENING = 'Not logged in to Codex. Run `term2 --codex-login`';
export const CODEX_IMPORTED_TOKEN_EXPIRED_OPENING =
  'The access token imported from the `codex` CLI has expired. Run `term2 --codex-login`';
export const CODEX_NO_REFRESH_TOKEN_OPENING =
  'Codex access token is expired or expiring soon, but no refresh token is stored. Run `term2 --codex-login`';

const RELOGIN_NOTICE_OPENINGS = [
  GROK_NOT_LOGGED_IN_OPENING,
  GROK_IMPORTED_TOKEN_EXPIRED_OPENING,
  GROK_NO_REFRESH_TOKEN_OPENING,
  CODEX_NOT_LOGGED_IN_OPENING,
  CODEX_IMPORTED_TOKEN_EXPIRED_OPENING,
  CODEX_NO_REFRESH_TOKEN_OPENING,
] as const;

export function isTerm2ReloginNotice(message: string): boolean {
  return RELOGIN_NOTICE_OPENINGS.some((opening) => message.startsWith(opening));
}
