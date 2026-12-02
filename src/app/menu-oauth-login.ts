import type { MenuOAuthLogin } from '../clients/tui/integration.js';
import { isOAuthAccountProvider, loginOAuthAccount } from '../model/providers/oauth-accounts.js';
import { copyToClipboard } from '../shared/utils/clipboard.js';

/**
 * The `/providers` menu's browser login: the model's OAuth login, with the menu's link/paste/cancel hooks.
 * The sign-in link also goes to the clipboard, because a host the browser cannot be opened from (SSH, a
 * container) leaves the person copying a long URL out of wrapped terminal text.
 */
export function loginFromMenu(providerId: string, options: MenuOAuthLogin): Promise<void> {
  if (!isOAuthAccountProvider(providerId)) return Promise.reject(new Error('That provider has no browser login.'));
  return loginOAuthAccount(providerId, {
    signal: options.signal,
    pasteInput: options.pasteInput,
    onPrompt: (url) => {
      options.onAuthorizationUrl(url);
      void copyToClipboard(url).catch(() => undefined);
    },
    onPasteRejected: options.onPasteRejected,
  });
}
