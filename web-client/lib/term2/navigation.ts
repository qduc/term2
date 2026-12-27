/**
 * The settings page's address-bar writes (`?settings=`, `?provider=`). They are not the open chat: the machine keeps
 * no copy of either, so they stay plain functions (docs/plans/web-client/web-shell-decomposition-part2.md, section
 * 5.4). The open chat's writes are in chat-navigation.ts. No React here.
 */
import type { SettingsSectionId } from '../../components/term2/settings/settings-catalog';

let leave: (() => boolean) | undefined;

/** Called before the router consumes Back or Forward. The address bar already shows the destination. */
export function protectHistoryTraversal(event: PopStateEvent): void {
  if (leave && !leave()) event.stopImmediatePropagation();
}

/** Only the active full-screen workspace can own a pending draft. */
export function guardHistoryTraversal(confirmLeave: () => boolean): () => void {
  const source = window.location.href;
  const navigation = (window as Window & { navigation?: { currentEntry: NavigationHistoryEntry | null } }).navigation;
  const original = navigation?.currentEntry;
  let returning = false;
  const check = () => {
    const current = navigation?.currentEntry;
    // The router never saw the cancelled traversal. Hide the return trip as well.
    if (returning && current?.key === original?.key) {
      returning = false;
      return false;
    }
    if (confirmLeave()) return true;
    if (original && current && original.index >= 0 && current.index >= 0 && original.index !== current.index) {
      // A new entry here would erase the user's Forward history.
      returning = true;
      window.history.go(original.index - current.index);
    } else {
      // Older browsers expose no history position. Always keep the draft on its source URL.
      window.history.pushState({}, '', source);
    }
    return false;
  };
  leave = check;
  return () => { if (leave === check) leave = undefined; };
}

/** The current URL with the settings page's parameters set (or removed when `section` is null). */
export function settingsUrl(section: SettingsSectionId | null, provider?: string | null): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('settings');
  url.searchParams.delete('provider');
  if (section) {
    url.searchParams.set('settings', section);
    if (provider) url.searchParams.set('provider', provider);
  }
  return url.toString();
}

/** Opens the settings page as a new history entry, so browser Back returns to the chat. */
export function openSettings(section: SettingsSectionId = 'providers', provider?: string | null): void {
  window.history.pushState({ term2Settings: true }, '', settingsUrl(section, provider));
}

/** Moves within settings without adding history entries. */
export function navigateSettings(section: SettingsSectionId, provider?: string | null): void {
  window.history.replaceState(
    { term2Settings: Boolean((window.history.state as { term2Settings?: boolean } | null)?.term2Settings) },
    '',
    settingsUrl(section, provider),
  );
}

export function closeSettings(): void {
  // Opened from the chat: go back to that entry. Opened from a link or a refresh: drop the parameters.
  if ((window.history.state as { term2Settings?: boolean } | null)?.term2Settings) {
    window.history.back();
    return;
  }
  window.history.replaceState({}, '', settingsUrl(null));
}
