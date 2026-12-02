import {
  getActiveCodexAccount,
  listCodexAccounts,
  loginToCodex,
  removeCodexAccount,
  setActiveCodexAccount,
} from './codex-auth.js';
import {
  getActiveGrokAccount,
  listGrokAccounts,
  loginToGrok,
  removeGrokAccount,
  setActiveGrokAccount,
} from './grok-auth.js';
import type { PkceLoginOptions } from './oauth-pkce.js';

/**
 * The provider-neutral view of stored OAuth logins, so the account switcher UI
 * depends on one module instead of on each provider's credential file.
 *
 * Only providers term2 logs in to over OAuth appear here. API-key providers
 * hold one credential in settings and are managed by the existing key editor.
 */
const OAUTH_ACCOUNT_PROVIDERS = ['codex', 'grok'] as const;
export type OAuthAccountProviderId = (typeof OAUTH_ACCOUNT_PROVIDERS)[number];

export type OAuthAccountSummary = {
  id: string;
  label: string;
  /** Selected by the user; applies from the next session onwards. */
  isSelected: boolean;
  /** Actually authenticating this run. Differs from `isSelected` after a switch. */
  isInUse: boolean;
};

export function isOAuthAccountProvider(providerId: string): providerId is OAuthAccountProviderId {
  return (OAUTH_ACCOUNT_PROVIDERS as readonly string[]).includes(providerId);
}

/** The command that adds another account for this provider. */
export function oauthLoginCommand(providerId: OAuthAccountProviderId): string {
  return providerId === 'codex' ? 'term2 --codex-login' : 'term2 --grok-login';
}

export function listOAuthAccounts(
  providerId: OAuthAccountProviderId,
  inUse: string | null = null,
): OAuthAccountSummary[] {
  const [accounts, active] =
    providerId === 'codex'
      ? [listCodexAccounts(), getActiveCodexAccount()]
      : [listGrokAccounts(), getActiveGrokAccount()];
  return accounts.map((account) => ({
    id: account.id,
    label: account.label,
    isSelected: account.id === active?.id,
    isInUse: account.id === inUse,
  }));
}

export function setActiveOAuthAccount(providerId: OAuthAccountProviderId, accountId: string): boolean {
  return providerId === 'codex' ? setActiveCodexAccount(accountId) : setActiveGrokAccount(accountId);
}

/**
 * Runs the provider's browser login and stores the result as an account, selected for the next session.
 * Resolves only after the person finishes in the browser (or pastes the redirect), so it is a long,
 * human-paced call; abort it through `options.signal`.
 */
export async function loginOAuthAccount(providerId: OAuthAccountProviderId, options: PkceLoginOptions): Promise<void> {
  if (providerId === 'codex') await loginToCodex(options);
  else await loginToGrok(options);
}

export function removeOAuthAccount(providerId: OAuthAccountProviderId, accountId: string): boolean {
  return providerId === 'codex' ? removeCodexAccount(accountId) : removeGrokAccount(accountId);
}
