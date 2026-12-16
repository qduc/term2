'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleAlert, ExternalLink, Loader2, Plus, RefreshCw } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useServerData } from '../shell/ShellContext';
import type { ModelSummary, ProviderPresetEntry, SettingsProjection } from '../../../lib/term2/types';
import { CredentialField, credentialSourceText } from './CredentialField';
import { AddProvider, ProviderForm, errorText, firstError } from './ProviderForm';
import { ProviderTransferActions } from './ProviderTransferDialogs';

type Provider = SettingsProjection['settings']['providers'][number];
type Tone = 'ok' | 'warn' | 'error' | 'off' | 'pending';

/** `?provider=new` opens the add-provider gallery instead of a provider. */
export const ADD_PROVIDER_ROUTE = 'new';

const DOT: Record<Tone, string> = {
  ok: 'bg-success',
  warn: 'bg-warning',
  error: 'bg-destructive',
  off: 'bg-input',
  pending: 'bg-input animate-pulse',
};

function modelNameMatchesId(name: string, id: string): boolean {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return norm(name) === norm(id);
}

interface ProviderState {
  tone: Tone;
  text: string;
  shortText: string;
}

function providerState(
  provider: Provider,
  isOAuth: boolean,
  modelCount: number,
  modelsChecked: boolean,
  modelsLoading: boolean,
): ProviderState {
  if (provider.disabled) return { tone: 'off', text: 'Off', shortText: 'Off' };
  const credential = provider.credential;
  if (!credential.configured)
    return isOAuth
      ? { tone: 'warn', text: 'Not signed in', shortText: 'Not signed in' }
      : { tone: 'warn', text: 'Needs an API key', shortText: 'Needs a key' };
  const how =
    credential.source === 'token-file'
      ? 'Connected with sign-in'
      : credential.source === 'local'
      ? 'Connected to local server'
      : credential.source === 'external'
      ? 'Connected'
      : 'Connected with API key';
  if (modelCount > 0)
    return {
      tone: 'ok',
      text: `${how} · ${modelCount} model${modelCount === 1 ? '' : 's'}`,
      shortText: `${modelCount} model${modelCount === 1 ? '' : 's'}`,
    };
  if (modelsLoading || !modelsChecked)
    return { tone: 'pending', text: `${how} · checking models…`, shortText: 'Checking…' };
  return {
    tone: 'error',
    text: "Couldn't load models. Check the key or the server address.",
    shortText: "Can't load models",
  };
}

function docsUrlFor(provider: Provider, presets: ProviderPresetEntry[]): string | undefined {
  return (
    presets.find((preset) => preset.builtinProviderId === provider.id)?.docsUrl ??
    presets.find((preset) => preset.id === provider.id)?.docsUrl
  );
}

interface ConfirmRequest {
  title: string;
  description: string;
  confirmLabel: string;
  action: () => Promise<void>;
}

export function ProvidersSection({
  projection,
  models,
  modelsLoading,
  modelsChecked,
  presets,
  providerTypes,
  routeProvider,
  onNavigate,
  setupPath,
  onModelChosen,
  chosenModelId = null,
}: {
  projection: SettingsProjection;
  models: ModelSummary[];
  modelsLoading: boolean;
  modelsChecked: boolean;
  presets: ProviderPresetEntry[];
  providerTypes: string[];
  /** The `?provider=` URL value: a provider id, the add gallery, or nothing (list only on narrow screens). */
  routeProvider: string | null;
  onNavigate: (provider: string | null) => void;
  setupPath?: 'sign-in' | 'api-key' | 'server';
  /** Setup only: report the model picked in the detail's model list. */
  onModelChosen?: (modelId: string) => void;
  chosenModelId?: string | null;
}) {
  const data = useServerData();
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const providers = projection.settings.providers;
  const oauth = projection.settings.oauthAccounts;
  const defaultProvider = (
    projection.settings.safeDefaults['agent.modelSelection']?.value as { provider?: string } | undefined
  )?.provider;

  const modelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
    return counts;
  }, [models]);

  const sorted = useMemo(() => {
    const rank = (provider: Provider) =>
      provider.id === defaultProvider ? 0 : provider.disabled ? 3 : provider.credential.configured ? 1 : 2;
    return [...providers].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, 'en'));
  }, [providers, defaultProvider]);

  const stateOf = (provider: Provider) =>
    providerState(provider, provider.id in oauth, modelCounts.get(provider.id) ?? 0, modelsChecked, modelsLoading);

  const adding = routeProvider === ADD_PROVIDER_ROUTE;
  const selected = adding ? null : providers.find((p) => p.id === routeProvider) ?? (routeProvider ? null : sorted[0]);
  // A settings column under 42rem (its `@container`) shows the list until a provider is chosen, then only the detail page.
  const detailOpen = routeProvider !== null;

  return (
    <div className="flex min-h-0 flex-col gap-4 @2xl:flex-row @2xl:gap-6">
      <div className={cn('@2xl:w-60 @2xl:shrink-0', setupPath ? 'hidden' : detailOpen && 'hidden @2xl:block')}>
        <ul aria-label="Providers" className="space-y-0.5">
          {sorted.map((provider) => {
            const state = stateOf(provider);
            const isSelected = !adding && selected?.id === provider.id;
            return (
              <li key={provider.id}>
                <button
                  type="button"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onNavigate(provider.id)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui transition-colors hover:bg-muted',
                    isSelected && 'bg-muted',
                  )}
                >
                  <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[state.tone])} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{provider.label}</span>
                      {provider.isCustom && (
                        <Badge variant="outline" className="h-4 px-1.5 text-meta font-normal text-muted-foreground">
                          custom
                        </Badge>
                      )}
                    </span>
                    <span className="block truncate text-meta text-muted-foreground">
                      {provider.id === defaultProvider ? `Default · ${state.shortText}` : state.shortText}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <Button
          type="button"
          variant={adding ? 'secondary' : 'ghost'}
          size="sm"
          className="mt-2 w-full justify-start text-muted-foreground"
          onClick={() => onNavigate(ADD_PROVIDER_ROUTE)}
        >
          <Plus />
          Add provider
        </Button>
        {!setupPath && <ProviderTransferActions />}
      </div>

      <div className={cn('min-w-0 flex-1', !detailOpen && 'hidden @2xl:block')}>
        {detailOpen && !setupPath && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 mb-3 @2xl:hidden"
            onClick={() => onNavigate(null)}
          >
            <ArrowLeft />
            All providers
          </Button>
        )}
        {adding ? (
          <AddProvider
            presets={presets}
            providerTypes={providerTypes}
            allowCustom={setupPath !== 'api-key'}
            existingIds={new Set(providers.map((p) => p.id))}
            onOpenExisting={onNavigate}
            onAdded={async (before) => {
              // The write has already re-read settings and the model list.
              const latest = data.settings.get().data;
              const added = latest?.settings.providers.find((p) => !before.has(p.id));
              onNavigate(added?.id ?? null);
            }}
          />
        ) : selected ? (
          <ProviderDetail
            key={selected.id}
            provider={selected}
            state={stateOf(selected)}
            isDefault={selected.id === defaultProvider}
            canEditKey={selected.id in projection.settings.credentials}
            accounts={oauth[selected.id]}
            models={models.filter((m) => m.provider === selected.id)}
            modelsLoading={modelsLoading}
            presets={presets}
            providerTypes={providerTypes}
            onConfirm={setConfirm}
            onRemoved={() => onNavigate(null)}
            setup={Boolean(setupPath)}
            onModelChosen={onModelChosen}
            chosenModelId={chosenModelId}
          />
        ) : (
          <p className="text-ui text-muted-foreground">
            That provider no longer exists.{' '}
            <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onNavigate(null)}>
              Show all providers
            </Button>
          </p>
        )}
      </div>

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirm?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const pending = confirm;
                setConfirm(null);
                if (pending) void pending.action();
              }}
            >
              {confirm?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SectionBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t py-4">
      <h3 className="mb-2 text-meta font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function ProviderDetail({
  provider,
  state,
  isDefault,
  canEditKey,
  accounts,
  models,
  modelsLoading,
  presets,
  providerTypes,
  onConfirm,
  onRemoved,
  setup = false,
  onModelChosen,
  chosenModelId = null,
}: {
  provider: Provider;
  state: ProviderState;
  isDefault: boolean;
  canEditKey: boolean;
  accounts?: SettingsProjection['settings']['oauthAccounts'][string];
  models: ModelSummary[];
  modelsLoading: boolean;
  presets: ProviderPresetEntry[];
  providerTypes: string[];
  onConfirm: (request: ConfirmRequest) => void;
  onRemoved: () => void;
  setup?: boolean;
  onModelChosen?: (modelId: string) => void;
  chosenModelId?: string | null;
}) {
  const data = useServerData();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);
  // In setup the model list is the next step, not a reference table: show it right after connecting.
  const showSetupModels = setup && provider.credential.configured && !provider.disabled;
  const [editingConnection, setEditingConnection] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [pendingLogin, setPendingLogin] = useState<{
    loginId: string;
    authUrl: string;
    popupBlocked: boolean;
  } | null>(null);
  const [showPasteCallback, setShowPasteCallback] = useState(false);
  const [callbackInput, setCallbackInput] = useState('');
  const [callbackError, setCallbackError] = useState<string | null>(null);
  const [submittingCallback, setSubmittingCallback] = useState(false);
  const pendingLoginRef = useRef(pendingLogin);
  pendingLoginRef.current = pendingLogin;
  const submittingCallbackRef = useRef(submittingCallback);
  submittingCallbackRef.current = submittingCallback;
  const docsUrl = docsUrlFor(provider, presets);
  const isOAuth = accounts !== undefined;
  const connectionAddress =
    provider.baseUrl ??
    (provider.endpoint ? `${provider.endpoint.host}${provider.endpoint.path ?? ''}` : undefined);

  useEffect(() => {
    if (!pendingLogin) return;
    let cancelled = false;
    let polling = false;
    const poll = async () => {
      if (cancelled || polling || submittingCallbackRef.current) return;
      polling = true;
      try {
        const result = await data.providers.oauthLogin(provider.id, {
          action: 'status',
          loginId: pendingLogin.loginId,
        });
        if (cancelled) return;
        if (result.status === 'completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          setNotice({ tone: 'ok', text: `Signed in to ${provider.label}.` });
        } else if (result.status === 'not_completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          setNotice({ tone: 'error', text: 'Sign-in was not completed. Try again.' });
        }
      } catch {
        // Keep polling through transient network glitches until the user cancels or the session settles.
      } finally {
        polling = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [data.providers, pendingLogin, provider.id, provider.label]);

  useEffect(() => {
    return () => {
      const active = pendingLoginRef.current;
      if (active) {
        void data.providers
          .oauthLogin(provider.id, { action: 'cancel', loginId: active.loginId })
          .catch(() => undefined);
      }
    };
  }, [data.providers, provider.id]);

  const startSignIn = () => {
    // Open the tab synchronously inside the click gesture so browser popup blockers allow it.
    const popup = window.open('about:blank', '_blank');
    setSigningIn(true);
    setNotice(null);
    setCallbackError(null);
    setCallbackInput('');
    setShowPasteCallback(false);
    void (async () => {
      try {
        const result = await data.providers.oauthLogin(provider.id, { action: 'start' });
        if (result.status === 'pending' && result.loginId && result.authUrl) {
          let popupBlocked = true;
          if (popup && !popup.closed) {
            try {
              popup.opener = null;
            } catch {
              // Ignore cross-browser restrictions on clearing opener.
            }
            popup.location.href = result.authUrl;
            popupBlocked = false;
          }
          setPendingLogin({ loginId: result.loginId, authUrl: result.authUrl, popupBlocked });
          return;
        }
        popup?.close();
        if (result.status === 'completed') {
          setNotice({ tone: 'ok', text: `Signed in to ${provider.label}.` });
          return;
        }
        setNotice({
          tone: 'error',
          text: 'Sign-in could not start. Close any other sign-in in progress and try again.',
        });
      } catch (reason) {
        popup?.close();
        setNotice({ tone: 'error', text: errorText(reason, 'Sign-in failed.') });
      } finally {
        setSigningIn(false);
      }
    })();
  };

  const cancelSignIn = () => {
    const active = pendingLogin;
    setPendingLogin(null);
    setShowPasteCallback(false);
    setCallbackInput('');
    setCallbackError(null);
    setNotice(null);
    if (active) {
      void data.providers
        .oauthLogin(provider.id, { action: 'cancel', loginId: active.loginId })
        .catch(() => undefined);
    }
  };

  const submitCallback = () => {
    if (!pendingLogin || submittingCallback) return;
    const trimmed = callbackInput.trim();
    if (!trimmed) return;
    setSubmittingCallback(true);
    setCallbackError(null);
    void (async () => {
      try {
        const result = await data.providers.oauthLogin(provider.id, {
          action: 'complete',
          loginId: pendingLogin.loginId,
          callbackInput: trimmed,
        });
        if (result.status === 'completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          setNotice({ tone: 'ok', text: `Signed in to ${provider.label}.` });
        } else if (result.status === 'pending' && result.invalidCallback) {
          setCallbackError('Paste the redirected localhost URL from the browser address bar.');
        } else if (result.status === 'not_completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          setNotice({ tone: 'error', text: 'Sign-in was not completed. Try again.' });
        }
      } catch (reason) {
        setCallbackError(errorText(reason, 'Could not complete sign-in.'));
      } finally {
        setSubmittingCallback(false);
      }
    })();
  };

  /** Runs one change; each write re-reads settings and the model list itself, so the status line is current. */
  const run = async (
    operation: () => Promise<string | null>,
    failure: string,
    startNotice: string | null = null,
  ): Promise<boolean> => {
    setBusy(true);
    setNotice(startNotice ? { tone: 'ok', text: startNotice } : null);
    try {
      const done = await operation();
      if (done) setNotice({ tone: 'ok', text: done });
      return true;
    } catch (reason) {
      setNotice({ tone: 'error', text: errorText(reason, failure) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = (enabled: boolean) =>
    void run(async () => {
      const result = await data.providers.saveProvider({ action: 'toggle', id: provider.id, disabled: !enabled });
      if (!result.ok) throw new Error(result.error ?? `Could not turn ${provider.label} ${enabled ? 'on' : 'off'}.`);
      return null;
    }, `Could not turn ${provider.label} ${enabled ? 'on' : 'off'}.`);

  const testConnection = () =>
    void (async () => {
      setBusy(true);
      setNotice(null);
      try {
        await data.models.load();
        const failed =
          provider.credential.configured &&
          !provider.disabled &&
          !data.models.get().data.some((model) => model.provider === provider.id);
        setNotice(
          failed
            ? { tone: 'error', text: 'Could not load models. Check the key or the server address.' }
            : { tone: 'ok', text: 'Checked just now. The status line above shows the result.' },
        );
      } finally {
        setBusy(false);
      }
    })();

  const visibleModels = showAllModels ? models : models.slice(0, 10);

  return (
    <div>
      <div className="flex items-start justify-between gap-4 pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-body font-semibold text-foreground">{provider.label}</h2>
            {isDefault && !setup && (
              <Badge variant="secondary" title="The saved default model comes from this provider">
                Default
              </Badge>
            )}
            {provider.isCustom && (
              <Badge variant="outline" className="font-normal text-muted-foreground">
                custom
              </Badge>
            )}
          </div>
          <p className="mt-1 flex items-center gap-2 text-ui text-muted-foreground" role="status">
            <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[state.tone])} />
            {state.text}
          </p>
        </div>
        {/* First connect has one job; on/off, test and remove live in Settings.
            The one exception: a provider that already exists but is turned off must be
            turnable-on here, or setup would dead-end with no way forward. */}
        {setup && provider.disabled ? (
          <Button type="button" size="sm" disabled={busy} onClick={() => toggle(true)} className="mt-1 shrink-0">
            Turn on {provider.label}
          </Button>
        ) : (
          !setup && (
            <Switch
              checked={!provider.disabled}
              disabled={busy}
              aria-label={provider.disabled ? `Turn ${provider.label} on` : `Turn ${provider.label} off`}
              onCheckedChange={toggle}
              className="mt-1.5"
            />
          )
        )}
      </div>

      {notice && (
        <p
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={cn(
            'mb-3 flex items-center gap-1.5 text-ui',
            notice.tone === 'error' ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {notice.tone === 'error' && <CircleAlert className="size-4 shrink-0" />}
          {notice.text}
        </p>
      )}

      <SectionBlock title="Connection">
        {canEditKey && (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-ui font-medium text-foreground">API key</p>
              {!provider.credential.configured && (
                <p className="text-ui text-muted-foreground">Paste a key from your {provider.label} account.</p>
              )}
            </div>
            <CredentialField
              id={provider.id}
              label={`${provider.label} API key`}
              credential={provider.credential}
              disabled={busy}
              onSave={(value) =>
                run(async () => {
                  await data.providers.setCredential(provider.id, value);
                  return 'API key saved.';
                }, 'The API key was not saved.')
              }
              onRemove={() =>
                onConfirm({
                  title: `Remove ${provider.label} API key`,
                  description: `term2 forgets the saved key for ${provider.label}. Chats using it stop working until you add a key again.`,
                  confirmLabel: 'Remove key',
                  action: async () => {
                    await run(async () => {
                      await data.providers.deleteCredential(provider.id);
                      return 'API key removed.';
                    }, 'The API key was not removed.');
                  },
                })
              }
            />
          </div>
        )}

        {isOAuth && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-ui font-medium text-foreground">Sign-in accounts</p>
                <p className="text-ui text-muted-foreground">
                  {accounts.length === 0
                    ? `Sign in with your ${provider.label} subscription. A browser tab opens to finish.`
                    : 'term2 uses the active account.'}
                </p>
              </div>
              {pendingLogin ? (
                <Button type="button" variant="outline" size="sm" disabled={submittingCallback} onClick={cancelSignIn}>
                  Cancel
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={accounts.length === 0 ? 'default' : 'outline'}
                  size="sm"
                  disabled={busy || signingIn}
                  onClick={startSignIn}
                >
                  {signingIn && <Loader2 className="animate-spin" />}
                  {accounts.length === 0 ? 'Sign in' : 'Add account'}
                </Button>
              )}
            </div>
            {pendingLogin && (
              <div className="mt-3 space-y-2.5 rounded-control border bg-muted p-3 text-ui">
                <p className="flex items-center gap-2 text-foreground">
                  <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
                  {pendingLogin.popupBlocked
                    ? `Your browser blocked the sign-in tab. Open the link below to sign in to ${provider.label}.`
                    : `Finish signing in to ${provider.label} in the browser tab that opened.`}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    asChild
                    size="sm"
                    variant={pendingLogin.popupBlocked ? 'default' : 'outline'}
                  >
                    <a href={pendingLogin.authUrl} target="_blank" rel="noopener noreferrer">
                      Open sign-in page
                      <ExternalLink className="size-3.5" />
                    </a>
                  </Button>
                  <button
                    type="button"
                    className="text-meta text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => setShowPasteCallback((v) => !v)}
                  >
                    {showPasteCallback ? 'Hide manual redirect' : 'Signing in from another device?'}
                  </button>
                </div>
                {showPasteCallback && (
                  <form
                    className="space-y-2 pt-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      submitCallback();
                    }}
                  >
                    <p className="text-meta text-muted-foreground">
                      After signing in, the browser redirects to a localhost address that cannot be reached remotely.
                      Copy that full URL from the address bar and paste it here.
                    </p>
                    <div className="flex gap-2">
                      <Input
                        value={callbackInput}
                        onChange={(event) => {
                          setCallbackInput(event.target.value);
                          if (callbackError) setCallbackError(null);
                        }}
                        placeholder="http://localhost:1455/auth/callback?code=..."
                        disabled={submittingCallback}
                        aria-label="Redirected callback URL"
                        className="h-8 text-meta"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={submittingCallback || !callbackInput.trim()}
                      >
                        {submittingCallback && <Loader2 className="animate-spin" />}
                        Finish
                      </Button>
                    </div>
                    {callbackError && (
                      <p role="alert" className="text-meta text-destructive">
                        {callbackError}
                      </p>
                    )}
                  </form>
                )}
              </div>
            )}
            {accounts.length > 0 && (
              <ul className="mt-3 divide-y rounded-control border">
                {accounts.map((account) => (
                  <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-ui">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-foreground">{account.label}</span>
                      {account.isSelected && <Badge variant="secondary">Active</Badge>}
                      {account.isInUse && !account.isSelected && (
                        <Badge variant="outline" className="font-normal">
                          In use
                        </Badge>
                      )}
                    </span>
                    <span className="flex gap-1">
                      {!account.isSelected && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const result = await data.providers.oauthSelect(provider.id, account.id);
                              if (!result.ok) throw new Error('Could not switch accounts.');
                              return `Now using ${account.label}.`;
                            }, 'Could not switch accounts.')
                          }
                        >
                          Use this account
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          onConfirm({
                            title: `Sign out of ${account.label}`,
                            description: `term2 deletes its saved sign-in for ${account.label}. You can sign in again later.`,
                            confirmLabel: 'Sign out',
                            action: async () => {
                              await run(async () => {
                                const result = await data.providers.oauthDelete(provider.id, account.id);
                                if (!result.ok) throw new Error('Could not sign out.');
                                return `Signed out of ${account.label}.`;
                              }, 'Could not sign out.');
                            },
                          })
                        }
                      >
                        Sign out
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {provider.isCustom &&
          (editingConnection ? (
            <ProviderForm
              mode="edit"
              initial={{
                name: provider.label,
                type: provider.type,
                baseUrl: provider.baseUrl,
                hasBaseUrl: provider.hasBaseUrl === true,
                savedKey: provider.credential.source === 'stored',
              }}
              providerTypes={providerTypes}
              onCancel={() => setEditingConnection(false)}
              onSubmit={async (draft) => {
                const ok = await run(async () => {
                  const result = await data.providers.saveProvider({ action: 'save', originalId: provider.id, ...draft });
                  if (!result.ok) throw new Error(firstError(result) ?? 'The connection was not saved.');
                  return 'Connection saved.';
                }, 'The connection was not saved.');
                if (ok) setEditingConnection(false);
                return ok;
              }}
            />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-ui">
                <p className="font-medium text-foreground">Server and key</p>
                <p className="text-muted-foreground">
                  {connectionAddress ? `${connectionAddress} · ` : ''}
                  {provider.credential.source === 'local'
                    ? 'Local server, no key needed'
                    : provider.credential.configured
                    ? `API key ${credentialSourceText(provider.credential.source)}`
                    : 'No API key saved'}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setEditingConnection(true)}
              >
                Edit connection
              </Button>
            </div>
          ))}

        {!canEditKey && !isOAuth && !provider.isCustom && (
          <p className="text-ui text-muted-foreground">
            {provider.credential.configured
              ? `Credentials ${credentialSourceText(provider.credential.source)}.`
              : 'term2 cannot set up this provider from the web yet.'}
          </p>
        )}

        {!setup && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || modelsLoading || provider.disabled}
              onClick={testConnection}
            >
              {modelsLoading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              Test connection
            </Button>
            {provider.disabled && <span className="text-meta text-muted-foreground">Turn the provider on to test it.</span>}
          {docsUrl && (
            <a
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-ui text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Documentation
              <ExternalLink className="size-3.5" />
            </a>
          )}
          </div>
        )}
      </SectionBlock>

      {showSetupModels && models.length > 0 ? (
        <SectionBlock title={`Choose a model (${models.length})`}>
          <p className="mb-3 text-ui text-muted-foreground">
            Connected. Pick the model your new chats will use — you can change it later.
          </p>
          <ul aria-label="Models from this provider" className="max-h-64 space-y-1 overflow-y-auto pr-1 scrollbar-thin">
            {visibleModels.map((model) => {
              const showId = !model.name || !modelNameMatchesId(model.name, model.id);
              const isChosen = model.id === chosenModelId;
              return (
                <li key={model.id}>
                  <button
                    type="button"
                    aria-pressed={isChosen}
                    onClick={() => onModelChosen?.(model.id)}
                    className={cn(
                      'flex w-full items-center justify-between gap-3 rounded-control px-3 py-2 text-left text-ui transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isChosen && 'bg-muted font-medium text-foreground',
                    )}
                  >
                    <span className="min-w-0 truncate">
                      {model.name ? (
                        <>
                          <span>{model.name}</span>
                          {showId && <span className="ml-1.5 font-mono text-meta text-muted-foreground">{model.id}</span>}
                        </>
                      ) : (
                        <span className="font-mono">{model.id}</span>
                      )}
                    </span>
                    {isChosen && <span className="shrink-0 text-meta text-muted-foreground">Selected</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          {models.length > 10 && (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="mt-1 h-auto p-0"
              onClick={() => setShowAllModels((value) => !value)}
            >
              {showAllModels ? 'Show fewer' : `Show all ${models.length}`}
            </Button>
          )}
        </SectionBlock>
      ) : (
        !setup &&
        !provider.disabled &&
        models.length > 0 && (
          <SectionBlock title={`Models (${models.length})`}>
            <ul className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
              {visibleModels.map((model) => {
                const showId = !model.name || !modelNameMatchesId(model.name, model.id);
                return (
                  <li key={model.id} className="truncate text-meta text-foreground" title={model.id}>
                    {model.name ? (
                      <>
                        <span>{model.name}</span>
                        {showId && <span className="ml-1.5 font-mono text-muted-foreground">{model.id}</span>}
                      </>
                    ) : (
                      <span className="font-mono">{model.id}</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {models.length > 10 && (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="mt-1 h-auto p-0"
                onClick={() => setShowAllModels((value) => !value)}
              >
                {showAllModels ? 'Show fewer' : `Show all ${models.length}`}
              </Button>
            )}
          </SectionBlock>
        )
      )}

      {!setup && provider.isCustom ? (
        <SectionBlock title="Remove">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-ui text-muted-foreground">Delete this provider and its saved key from term2.</p>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() =>
                onConfirm({
                  title: `Remove ${provider.label}`,
                  description: `term2 deletes the ${provider.label} provider and its saved key. Chats that use its models stop working until you add it again.`,
                  confirmLabel: 'Remove provider',
                  action: async () => {
                    const ok = await run(async () => {
                      const result = await data.providers.deleteProvider(provider.id);
                      if (!result.ok) throw new Error('The provider was not removed.');
                      return null;
                    }, 'The provider was not removed.');
                    if (ok) onRemoved();
                  },
                })
              }
            >
              Remove provider
            </Button>
          </div>
        </SectionBlock>
      ) : (
        !setup &&
        !provider.isCustom && (
          <p className="border-t pt-4 text-meta text-muted-foreground">
            Built-in providers can&apos;t be removed. Turn it off to hide its models.
          </p>
        )
      )}
    </div>
  );
}
