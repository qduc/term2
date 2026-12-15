import { PassThrough } from 'node:stream';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInputContext } from './input-context.js';
import { useSelection } from './use-selection.js';
import type {
  MenuOAuthAccount as OAuthAccountSummary,
  MenuProviderDraft as CustomProviderDraft,
  MenuProviderItem as ProviderSelectionItem,
} from '../integration.js';
import {
  buildProviderMenuItems,
  type ProviderSelectionMenuItem,
  type ProviderSelectionPhase,
} from './provider-menu-model.js';
import { providerEditor, useProviderDraft } from './use-provider-editor.js';

type OAuthAccountProviderId = string;
/** The menu's handle on legacy settings: only the session it reads, through `menus.providers`. */
type SettingsService = { readonly sessionId: string };

/** What the sign-in screen shows: the link once the provider has produced it, and why a pasted line was refused. */
export type ProviderLoginView = { url: string | null; pasteMessage: string | null };

export type ProviderExportView = {
  readonly bundle: string;
  readonly providerIds: readonly string[];
  readonly copied: boolean;
};

const BUNDLE_PREFIX = 'term2-providers-v1:';

function formatImportSummary(res: {
  readonly imported: readonly string[];
  readonly overwritten: readonly string[];
  readonly skipped: readonly string[];
}): string {
  const parts: string[] = [];
  if (res.imported.length > 0) parts.push(`imported ${res.imported.length} (${res.imported.join(', ')})`);
  if (res.overwritten.length > 0) parts.push(`overwrote ${res.overwritten.length} (${res.overwritten.join(', ')})`);
  if (res.skipped.length > 0) parts.push(`skipped ${res.skipped.length} existing (${res.skipped.join(', ')})`);
  if (parts.length === 0) return 'No providers found in bundle.';
  const joined = parts.join('; ');
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

type LoginRun = { abort: AbortController; paste: PassThrough };

export type { CustomProviderDraft, ProviderSelectionItem, ProviderSelectionMenuItem, ProviderSelectionPhase };

/**
 * The /providers manager: phase, selection, the provider list and OAuth
 * accounts. The draft phases (presets, wizard, fields, confirmations) belong
 * to providerEditor; this hook routes their keys there.
 */
export const useProviderSelection = (
  settingsService: SettingsService,
  options?: {
    onProviderSelected?: (provider: string) => void;
    allowCodexSelection?: boolean;
    onSystemMessage?: (message: string) => void;
  },
) => {
  const { mode, input, controller, setInput, menus } = useInputContext();
  // Legacy service calls, bound to the app's adapter (data access is the only change to this hook).
  const api = menus.providers!;
  const { sessionId } = settingsService;
  const providerSession = useMemo(() => ({ list: () => api.list(sessionId) }), [api, sessionId]);
  const getProviderLabel = api.label;
  const isOAuthAccountProvider = api.isOAuthAccountProvider;
  const listOAuthAccounts = useCallback(
    (providerId: string) => api.listAccounts(sessionId, providerId),
    [api, sessionId],
  );
  const removeOAuthAccount = api.removeAccount;
  const setActiveOAuthAccount = api.setActiveAccount;
  const getSessionAccount = useCallback(
    (providerId: string) => api.sessionAccount(sessionId, providerId),
    [api, sessionId],
  );

  const [phase, setPhase] = useState<ProviderSelectionPhase>('list');
  const [items, setItems] = useState<ProviderSelectionItem[]>([]);
  const draftState = useProviderDraft();
  const { draft, editingOriginalName, fieldErrors, draftModified, discardFromPhase, resetDraft } = draftState;
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [accountProviderId, setAccountProviderId] = useState<OAuthAccountProviderId | null>(null);
  const [accounts, setAccounts] = useState<OAuthAccountSummary[]>([]);
  const [login, setLogin] = useState<ProviderLoginView | null>(null);
  const loginRun = useRef<LoginRun | null>(null);
  const [exportResult, setExportResult] = useState<ProviderExportView | null>(null);
  const [importBundleText, setImportBundleText] = useState('');
  const [importPasswordText, setImportPasswordText] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);

  const cancelLogin = useCallback(() => {
    const run = loginRun.current;
    loginRun.current = null;
    run?.abort.abort();
    run?.paste.destroy();
    setLogin(null);
  }, []);

  // A login holds a loopback port and a pending browser callback: never outlive the menu.
  useEffect(() => cancelLogin, [cancelLogin]);

  const activeItems = useMemo(
    (): ProviderSelectionMenuItem[] =>
      buildProviderMenuItems(
        { phase, input, items, draft, editingOriginalName, accounts, accountProviderId },
        api,
        sessionId,
      ),
    [phase, input, items, draft, editingOriginalName, accounts, accountProviderId, api, sessionId],
  );

  const checkIsInactive = useCallback(
    (item: ProviderSelectionMenuItem) => {
      if (item.kind === 'note') return true;
      return item.kind === 'provider' && item.id === 'codex' && !options?.allowCodexSelection;
    },
    [options?.allowCodexSelection],
  );

  const {
    selectedIndex,
    setSelectedIndex,
    moveUp: selectionMoveUp,
    moveDown: selectionMoveDown,
  } = useSelection(activeItems, {
    isInactive: checkIsInactive,
  });

  // Reset scrollOffset when phase changes
  useEffect(() => {
    setScrollOffset(0); // eslint-disable-line react-hooks/set-state-in-effect
  }, [phase]);

  // Sync scrollOffset with selectedIndex
  useEffect(() => {
    if (selectedIndex < scrollOffset) {
      setScrollOffset(selectedIndex); // eslint-disable-line react-hooks/set-state-in-effect
    } else if (selectedIndex >= scrollOffset + 10) {
      setScrollOffset(selectedIndex - 10 + 1);
    }
  }, [selectedIndex, scrollOffset]);

  useEffect(() => {
    if (phase === 'presets') setSelectedIndex(0);
  }, [phase, input, setSelectedIndex]);

  const isOpen = mode === 'provider_selection';

  // Load provider items from service
  const loadProviderList = useCallback(() => {
    setItems(providerSession.list());
  }, [providerSession]);

  // A host that applies provider writes after `save` returns reports the new list through `subscribe`.
  useEffect(() => {
    if (!isOpen || !api.subscribe) return;
    return api.subscribe(sessionId, loadProviderList);
  }, [isOpen, api, sessionId, loadProviderList]);

  // Sync list of providers on open — resets wizard state when the menu opens.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    if (isOpen) {
      loadProviderList();
      setPhase('list');
      setSelectedIndex(0);
      setErrorMessage(null);
      setExportResult(null);
      setImportBundleText('');
      setImportPasswordText('');
      setTransferBusy(false);
      resetDraft();
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [isOpen, loadProviderList, setSelectedIndex, resetDraft]);

  const open = useCallback(() => {
    controller.open({ kind: 'providers' });
  }, [controller]);

  const close = useCallback(() => {
    if (mode === 'provider_selection') {
      controller.closeAll();
    }
  }, [controller, mode]);

  // Key navigation handlers
  const moveUp = useCallback(() => {
    selectionMoveUp();
  }, [selectionMoveUp]);

  const moveDown = useCallback(() => {
    selectionMoveDown();
  }, [selectionMoveDown]);

  const editor = providerEditor(
    draftState,
    api,
    sessionId,
    {
      phase,
      setPhase,
      setSelectedIndex,
      setInput,
      setErrorMessage,
      loadProviderList,
      openAccounts: (providerId) => {
        setAccountProviderId(providerId);
        setAccounts(listOAuthAccounts(providerId));
        setPhase('accounts');
      },
    },
    options,
  );

  const startLogin = useCallback(() => {
    if (!accountProviderId || loginRun.current) return;
    const providerId = accountProviderId;
    const run: LoginRun = { abort: new AbortController(), paste: new PassThrough() };
    loginRun.current = run;
    const current = () => loginRun.current === run;
    setErrorMessage(null);
    setInput('');
    setLogin({ url: null, pasteMessage: null });
    setPhase('account_login');
    api
      .login(sessionId, providerId, {
        signal: run.abort.signal,
        pasteInput: run.paste,
        onAuthorizationUrl: (url) => {
          if (current()) setLogin({ url, pasteMessage: null });
        },
        onPasteRejected: (message) => {
          if (current()) setLogin((view) => (view ? { ...view, pasteMessage: message } : view));
        },
      })
      .then(
        () => {
          if (!current()) return;
          cancelLogin();
          setAccounts(listOAuthAccounts(providerId));
          setPhase('accounts');
          setSelectedIndex(0);
          options?.onSystemMessage?.(`Logged in to ${getProviderLabel(providerId) ?? providerId}.`);
        },
        (error: unknown) => {
          if (!current()) return;
          cancelLogin();
          setAccounts(listOAuthAccounts(providerId));
          setPhase('accounts');
          setErrorMessage(error instanceof Error ? error.message : String(error));
        },
      );
  }, [
    accountProviderId,
    api,
    cancelLogin,
    getProviderLabel,
    listOAuthAccounts,
    options,
    sessionId,
    setInput,
    setSelectedIndex,
  ]);

  const submitPastedRedirect = useCallback(
    (text: string) => {
      const run = loginRun.current;
      if (!run || !text.trim()) return;
      setInput('');
      run.paste.write(`${text.trim()}\n`);
    },
    [setInput],
  );

  const runExport = useCallback(
    (password: string) => {
      if (!api.exportBundle || transferBusy) return;
      if (!password) {
        setErrorMessage('Password is required.');
        return;
      }
      setErrorMessage(null);
      setInput('');
      setTransferBusy(true);
      void api
        .exportBundle(sessionId, password)
        .then(async (res) => {
          setTransferBusy(false);
          if (!res.ok) {
            setErrorMessage(res.error);
            return;
          }
          let copied = false;
          try {
            await menus.copy(res.bundle);
            copied = true;
          } catch {
            copied = false;
          }
          setExportResult({ bundle: res.bundle, providerIds: res.providerIds, copied });
          setPhase('export_result');
        })
        .catch((error: unknown) => {
          setTransferBusy(false);
          setErrorMessage(error instanceof Error ? error.message : String(error));
        });
    },
    [api, menus, sessionId, setInput, transferBusy],
  );

  const runImport = useCallback(
    (overwrite: boolean) => {
      if (!api.importBundle || transferBusy) return;
      setErrorMessage(null);
      setTransferBusy(true);
      void api
        .importBundle(sessionId, importBundleText, importPasswordText, overwrite)
        .then((res) => {
          setTransferBusy(false);
          if (!res.ok) {
            setImportPasswordText('');
            setErrorMessage(res.error);
            setPhase('import_password');
            return;
          }
          setImportBundleText('');
          setImportPasswordText('');
          loadProviderList();
          setPhase('list');
          setSelectedIndex(0);
          options?.onSystemMessage?.(formatImportSummary(res));
        })
        .catch((error: unknown) => {
          setTransferBusy(false);
          setImportPasswordText('');
          setErrorMessage(error instanceof Error ? error.message : String(error));
          setPhase('import_password');
        });
    },
    [api, importBundleText, importPasswordText, loadProviderList, options, sessionId, setSelectedIndex, transferBusy],
  );

  const selectItem = useCallback(() => {
    if (phase === 'export_result') {
      if (exportResult) {
        void menus
          .copy(exportResult.bundle)
          .then(() => {
            setExportResult((prev) => (prev ? { ...prev, copied: true } : prev));
            options?.onSystemMessage?.('Copied encrypted provider string to clipboard.');
          })
          .catch(() => {
            setErrorMessage('Could not access clipboard; copy the string shown above.');
          });
      }
      return;
    }

    const listCount = activeItems.length;
    if (listCount === 0) return;
    const index = Math.min(selectedIndex, listCount - 1);

    if (phase === 'list') {
      const selected = activeItems[index];
      if (!selected) return;
      if (selected.kind === 'add-provider') {
        editor.startNewProvider();
      } else if (selected.kind === 'action' && selected.label === 'Export Providers') {
        setErrorMessage(null);
        setInput('');
        setExportResult(null);
        setPhase('export_password');
      } else if (selected.kind === 'action' && selected.label === 'Import Providers') {
        setErrorMessage(null);
        setInput('');
        setImportBundleText('');
        setImportPasswordText('');
        setPhase('import_bundle');
      } else if (selected.kind === 'provider') {
        // Provider selected
        const provider = items[index]!;
        options?.onProviderSelected?.(provider.id);
        if (isOAuthAccountProvider(provider.id)) {
          // OAuth providers hold several logins rather than one key, so this is
          // the slot where key-based providers open their key editor.
          setErrorMessage(null);
          setAccountProviderId(provider.id);
          setAccounts(listOAuthAccounts(provider.id));
          setPhase('accounts');
          setSelectedIndex(0);
          setInput('');
          return;
        }
        editor.editProvider(provider);
      }
    } else if (phase === 'import_mode') {
      runImport(index === 1);
    } else if (phase === 'accounts') {
      const item = activeItems[index];
      if (item?.kind === 'add-provider') {
        startLogin();
        return;
      }
      if (!item || item.kind !== 'account' || !accountProviderId) return;
      if (item.isSelected) {
        close();
        return;
      }
      if (!setActiveOAuthAccount(accountProviderId, item.id)) {
        setErrorMessage('That account is no longer stored.');
        setAccounts(listOAuthAccounts(accountProviderId));
        return;
      }
      const label = getProviderLabel(accountProviderId) ?? accountProviderId;
      // The running session stays pinned to the account it started with, so
      // this selection is reported as pending rather than applied: provider
      // response chaining is bound to the identity that opened the chain.
      options?.onSystemMessage?.(
        `Selected ${item.label} for ${label}. This session keeps using the current account; the change takes effect in your next term2 session.`,
      );
      setAccounts(listOAuthAccounts(accountProviderId));
    } else {
      editor.select(index, activeItems);
    }
  }, [
    phase,
    selectedIndex,
    items,
    activeItems,
    accountProviderId,
    close,
    options,
    setSelectedIndex,
    editor,
    startLogin,
    exportResult,
    menus,
    runImport,
    setInput,
  ]);

  const goBack = useCallback(() => {
    setErrorMessage(null);
    setInput('');
    if (phase === 'list') {
      close();
    } else if (phase === 'export_password' || phase === 'export_result' || phase === 'import_bundle') {
      setExportResult(null);
      setImportBundleText('');
      setImportPasswordText('');
      setPhase('list');
      setSelectedIndex(0);
    } else if (phase === 'import_password') {
      setImportPasswordText('');
      setPhase('import_bundle');
    } else if (phase === 'import_mode') {
      setImportPasswordText('');
      setPhase('import_password');
    } else if (phase === 'account_login') {
      cancelLogin();
      setPhase('accounts');
    } else if (phase === 'accounts') {
      setErrorMessage(null);
      setPhase('list');
      setSelectedIndex(0);
      setAccountProviderId(null);
      setAccounts([]);
    } else {
      editor.goBack();
    }
  }, [phase, close, cancelLogin, setInput, setSelectedIndex, editor]);

  const handleTextInputSubmit = useCallback(
    (text: string) => {
      if (phase === 'account_login') {
        submitPastedRedirect(text);
      } else if (phase === 'export_password') {
        runExport(text);
      } else if (phase === 'import_bundle') {
        const cleaned = text.replace(/\s+/g, '');
        if (!cleaned.startsWith(BUNDLE_PREFIX) || cleaned.length <= BUNDLE_PREFIX.length) {
          setErrorMessage(`Invalid format. Paste a string starting with ${BUNDLE_PREFIX}`);
          return;
        }
        setErrorMessage(null);
        setImportBundleText(cleaned);
        setInput('');
        setPhase('import_password');
      } else if (phase === 'import_password') {
        if (!text) {
          setErrorMessage('Password is required.');
          return;
        }
        setErrorMessage(null);
        setImportPasswordText(text);
        setInput('');
        setSelectedIndex(0);
        setPhase('import_mode');
      } else {
        editor.submit(text);
      }
    },
    [phase, submitPastedRedirect, runExport, setInput, setSelectedIndex, editor],
  );

  const requestDelete = useCallback(() => {
    if (phase === 'accounts') {
      const item = activeItems[selectedIndex];
      if (!item || item.kind !== 'account' || !accountProviderId) return;
      // Forgetting a credential is local and re-doable with another login, so
      // it does not get a confirmation step the way deleting a provider does.
      const wasInUse = getSessionAccount(accountProviderId) === item.id;
      const ok = removeOAuthAccount(accountProviderId, item.id);
      const remaining = listOAuthAccounts(accountProviderId);
      setAccounts(remaining);
      // Clamp to remaining accounts; when none remain, 0 points to the note row.
      setSelectedIndex(Math.max(0, Math.min(selectedIndex, Math.max(0, remaining.length - 1))));
      if (!ok) {
        setErrorMessage('That account is no longer stored.');
        return;
      }
      if (wasInUse && remaining.length > 0) {
        options?.onSystemMessage?.(
          `Signed out of ${item.label} (this session was using it — next request will use ${
            remaining[0]?.label ?? 'the selected account'
          }).`,
        );
      } else if (wasInUse) {
        options?.onSystemMessage?.(`Signed out of ${item.label} (this session was using it — no accounts remain).`);
      } else {
        options?.onSystemMessage?.(`Signed out of ${item.label}.`);
      }
      return;
    }
    if (phase !== 'list') return;
    const index = Math.min(selectedIndex, items.length - 1);
    if (index < 0 || index >= items.length) return;
    const provider = items[index]!;
    if (!provider.isCustom) return; // only custom providers can be deleted
    editor.requestDelete(provider.id);
  }, [phase, selectedIndex, items, setSelectedIndex, activeItems, accountProviderId, options, editor]);

  const getActiveItems = useCallback(() => activeItems, [activeItems]);

  const selectedProviderName =
    (phase === 'accounts' || phase === 'account_login') && accountProviderId
      ? getProviderLabel(accountProviderId) ?? accountProviderId
      : editingOriginalName ?? undefined;

  return {
    isOpen,
    phase,
    items,
    selectedIndex,
    scrollOffset,
    presetQuery: phase === 'presets' ? input : '',
    draft,
    errorMessage,
    fieldErrors,
    draftModified,
    discardFromPhase,
    selectedProviderName,
    login,
    exportResult,
    transferBusy,
    open,
    close,
    moveUp,
    moveDown,
    selectItem,
    goBack,
    requestDelete,
    getActiveItems,
    handleTextInputSubmit,
  };
};
