'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleAlert, ExternalLink, Loader2, Plus, RefreshCw, Search, Server } from 'lucide-react';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useServerData } from '../shell/ShellContext';
import type { ModelSummary, ProviderPresetEntry, SettingsProjection } from '../../../lib/term2/types';
import { CredentialField, credentialSourceText } from './CredentialField';

type Provider = SettingsProjection['settings']['providers'][number];
type Tone = 'ok' | 'warn' | 'error' | 'off' | 'pending';

/** `?provider=new` opens the add-provider gallery instead of a provider. */
export const ADD_PROVIDER_ROUTE = 'new';

const TYPE_LABELS: Record<string, string> = {
  'openai-compatible': 'OpenAI-compatible',
  openai: 'OpenAI Responses',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  'llama.cpp': 'llama.cpp',
};

const CATEGORY_LABELS: Record<string, string> = {
  'model-api': 'Model APIs',
  gateway: 'Gateways',
  inference: 'Inference hosts',
  local: 'Local servers',
  subscription: 'Subscriptions',
};

const DOT: Record<Tone, string> = {
  ok: 'bg-emerald-500',
  warn: 'bg-amber-500',
  error: 'bg-red-500',
  off: 'bg-zinc-300 dark:bg-zinc-600',
  pending: 'bg-zinc-400 animate-pulse',
};

function modelNameMatchesId(name: string, id: string): boolean {
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return norm(name) === norm(id);
}

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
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
  // Narrow screens show the list until a provider is chosen, then only the detail page.
  const detailOpen = routeProvider !== null;

  return (
    <div className="flex min-h-0 flex-col gap-4 md:flex-row md:gap-6">
      <div className={cn('md:w-60 md:shrink-0', setupPath ? 'hidden' : detailOpen && 'hidden md:block')}>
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
                    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted',
                    isSelected && 'bg-muted',
                  )}
                >
                  <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[state.tone])} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{provider.label}</span>
                      {provider.isCustom && (
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal text-muted-foreground">
                          custom
                        </Badge>
                      )}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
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
      </div>

      <div className={cn('min-w-0 flex-1', !detailOpen && 'hidden md:block')}>
        {detailOpen && !setupPath && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 mb-3 md:hidden"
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
          <p className="text-sm text-muted-foreground">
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
      <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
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
            <h2 className="text-lg font-semibold text-foreground">{provider.label}</h2>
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
          <p className="mt-1 flex items-center gap-2 text-sm text-muted-foreground" role="status">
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
            'mb-3 flex items-center gap-1.5 text-sm',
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
              <p className="text-sm font-medium text-foreground">API key</p>
              {!provider.credential.configured && (
                <p className="text-sm text-muted-foreground">Paste a key from your {provider.label} account.</p>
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
                <p className="text-sm font-medium text-foreground">Sign-in accounts</p>
                <p className="text-sm text-muted-foreground">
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
              <div className="mt-3 space-y-2.5 rounded-lg border bg-muted/30 p-3 text-sm">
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
                    className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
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
                    <p className="text-xs text-muted-foreground">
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
                        className="h-8 text-xs"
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
                      <p role="alert" className="text-xs text-destructive">
                        {callbackError}
                      </p>
                    )}
                  </form>
                )}
              </div>
            )}
            {accounts.length > 0 && (
              <ul className="mt-3 divide-y rounded-lg border">
                {accounts.map((account) => (
                  <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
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
              initial={{ name: provider.label }}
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
              <div className="text-sm">
                <p className="font-medium text-foreground">Server and key</p>
                <p className="text-muted-foreground">
                  {provider.endpoint ? `${provider.endpoint.host}${provider.endpoint.path ?? ''} · ` : ''}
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
          <p className="text-sm text-muted-foreground">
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
            {provider.disabled && <span className="text-xs text-muted-foreground">Turn the provider on to test it.</span>}
          {docsUrl && (
            <a
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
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
          <p className="mb-3 text-sm text-muted-foreground">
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
                      'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isChosen && 'bg-muted font-medium text-foreground',
                    )}
                  >
                    <span className="min-w-0 truncate">
                      {model.name ? (
                        <>
                          <span>{model.name}</span>
                          {showId && <span className="ml-1.5 font-mono text-xs text-muted-foreground">{model.id}</span>}
                        </>
                      ) : (
                        <span className="font-mono">{model.id}</span>
                      )}
                    </span>
                    {isChosen && <span className="shrink-0 text-xs text-muted-foreground">Selected</span>}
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
                  <li key={model.id} className="truncate text-xs text-foreground" title={model.id}>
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
            <p className="text-sm text-muted-foreground">Delete this provider and its saved key from term2.</p>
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
          <p className="border-t pt-4 text-xs text-muted-foreground">
            Built-in providers can&apos;t be removed. Turn it off to hide its models.
          </p>
        )
      )}
    </div>
  );
}

function firstError(result: { error?: string; fieldErrors?: Record<string, string> }): string | undefined {
  return result.error ?? (result.fieldErrors ? Object.values(result.fieldErrors)[0] : undefined);
}

interface ProviderDraft {
  name: string;
  type: string;
  baseUrl?: string;
  apiKey?: string;
}

function presetDefaults(preset: ProviderPresetEntry | undefined): { type?: string; baseUrl?: string } {
  return preset ? { type: preset.type, baseUrl: preset.baseUrl } : {};
}

function ProviderForm({
  mode,
  initial,
  providerTypes,
  docsUrl,
  preset = false,
  onCancel,
  onSubmit,
}: {
  mode: 'add' | 'edit';
  initial: { name?: string; type?: string; baseUrl?: string; noKey?: boolean };
  providerTypes: string[];
  docsUrl?: string;
  /** Adding a named service: the address and format come from the preset, so the key is the only input. */
  preset?: boolean;
  onCancel: () => void;
  onSubmit: (draft: ProviderDraft) => Promise<boolean>;
}) {
  const [name, setName] = useState(initial.name ?? '');
  const [type, setType] = useState(initial.type ?? 'openai-compatible');
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  // Saving replaces the whole stored entry, so an empty key field would delete the saved key.
  // Asking explicitly keeps that from happening by accident.
  const [noKey, setNoKey] = useState(initial.noKey ?? false);
  // A named preset's address is the provider's own, not a choice to weigh over the key.
  const [editingAddress, setEditingAddress] = useState(!preset || !initial.baseUrl);
  const [saving, setSaving] = useState(false);
  const keyMissing = !noKey && !apiKey.trim();
  const types = providerTypes.includes(type) ? providerTypes : [type, ...providerTypes];

  return (
    <form
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim() || saving || keyMissing) return;
        setSaving(true);
        try {
          await onSubmit({
            name: name.trim(),
            type,
            ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
            ...(!noKey && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          });
        } finally {
          setSaving(false);
        }
      }}
    >
      {mode === 'edit' && (
        <p className="text-sm text-muted-foreground">
          term2 doesn&apos;t show the saved API format, address or key, so enter all three again. Saving replaces them
          together.
        </p>
      )}
      {preset && !editingAddress ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          <span>
            Connects to <span className="font-mono text-foreground">{baseUrl}</span> · {TYPE_LABELS[type] ?? type}
          </span>
          <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => setEditingAddress(true)}>
            Edit address
          </Button>
        </p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-foreground">Name</span>
              <Input
                required
                value={name}
                readOnly={mode === 'edit'}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. my-server"
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-foreground">API format</span>
              <Select value={type} onValueChange={setType}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {types.map((value) => (
                    <SelectItem key={value} value={value}>
                      {TYPE_LABELS[value] ?? value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-foreground">Server address (base URL)</span>
            <Input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://api.example.com/v1"
              inputMode="url"
            />
          </label>
        </>
      )}
      {/* Lets password managers file the key under the provider name, not the Name field. */}
      <input type="text" name="username" value={name} readOnly autoComplete="username" hidden />
      <label className="block text-sm">
        <span className="mb-1 block font-medium text-foreground">API key</span>
        <Input
          type="password"
          autoComplete="new-password"
          value={noKey ? '' : apiKey}
          disabled={noKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={noKey ? 'No key will be saved' : 'Paste API key'}
        />
      </label>
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <Switch checked={noKey} onCheckedChange={setNoKey} aria-label="This server needs no API key" />
        This server needs no API key
      </label>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="submit" size="sm" disabled={saving || !name.trim() || keyMissing}>
          {saving && <Loader2 className="animate-spin" />}
          {mode === 'add' ? 'Add provider' : 'Save connection'}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        {docsUrl && (
          <a
            href={docsUrl}
            target="_blank"
            rel="noreferrer"
            className="ml-auto inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Where to find a key
            <ExternalLink className="size-3.5" />
          </a>
        )}
      </div>
    </form>
  );
}

function AddProvider({
  presets,
  providerTypes,
  existingIds,
  onOpenExisting,
  onAdded,
  allowCustom = true,
}: {
  presets: ProviderPresetEntry[];
  providerTypes: string[];
  existingIds: Set<string>;
  onOpenExisting: (id: string) => void;
  onAdded: (before: Set<string>) => Promise<void>;
  allowCustom?: boolean;
}) {
  const data = useServerData();
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<ProviderPresetEntry | 'custom' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matching = presets.filter(
      (preset) =>
        !needle ||
        preset.name.toLowerCase().includes(needle) ||
        preset.id.includes(needle) ||
        (CATEGORY_LABELS[preset.category] ?? preset.category).toLowerCase().includes(needle),
    );
    const byCategory = new Map<string, ProviderPresetEntry[]>();
    for (const preset of matching)
      byCategory.set(preset.category, [...(byCategory.get(preset.category) ?? []), preset]);
    return Object.keys(CATEGORY_LABELS)
      .concat([...byCategory.keys()].filter((key) => !(key in CATEGORY_LABELS)))
      .filter((key) => byCategory.has(key))
      .map((key) => ({ key, label: CATEGORY_LABELS[key] ?? key, presets: byCategory.get(key)! }));
  }, [presets, query]);

  if (chosen !== null) {
    const preset = chosen === 'custom' ? undefined : chosen;
    return (
      <div>
        <h2 className="text-lg font-semibold text-foreground">
          {preset ? `Add ${preset.name}` : 'Custom OpenAI-compatible server'}
        </h2>
        <p className="mb-4 mt-1 text-sm text-muted-foreground">
          {preset?.category === 'local'
            ? 'The address is filled in from the preset. Local servers usually need no key.'
            : preset
            ? 'The address is filled in from the preset. Paste your API key to connect.'
            : 'Connect any server that speaks the OpenAI API, such as a local model runner or a company gateway.'}
        </p>
        {error && (
          <p role="alert" className="mb-3 flex items-center gap-1.5 text-sm text-destructive">
            <CircleAlert className="size-4 shrink-0" />
            {error}
          </p>
        )}
        <ProviderForm
          mode="add"
          initial={{ name: preset?.id ?? '', ...presetDefaults(preset), noKey: preset?.category === 'local' }}
          providerTypes={providerTypes}
          docsUrl={preset?.docsUrl}
          preset={Boolean(preset)}
          onCancel={() => {
            setChosen(null);
            setError(null);
          }}
          onSubmit={async (draft) => {
            setError(null);
            try {
              const result = await data.providers.saveProvider({ action: 'save', ...draft });
              if (!result.ok) {
                setError(firstError(result) ?? 'The provider was not added.');
                return false;
              }
              await onAdded(existingIds);
              return true;
            } catch (reason) {
              setError(errorText(reason, 'The provider was not added.'));
              return false;
            }
          }}
        />
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-lg font-semibold text-foreground">Add a provider</h2>
      <p className="mt-1 text-sm text-muted-foreground">Pick a service, or connect your own server.</p>
      <div className="relative mt-4">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Filter providers"
          aria-label="Filter providers"
          className="pl-8"
        />
      </div>
      {allowCustom && (
        <button
          type="button"
          onClick={() => setChosen('custom')}
          className="mt-4 flex w-full items-center gap-3 rounded-lg border border-dashed px-3 py-3 text-left transition-colors hover:bg-muted"
        >
          <Server className="size-4 shrink-0 text-muted-foreground" />
          <span>
            <span className="block text-sm font-medium text-foreground">Custom OpenAI-compatible server</span>
            <span className="block text-xs text-muted-foreground">Any base URL, with or without a key.</span>
          </span>
        </button>
      )}
      {groups.map((group) => (
        <div key={group.key} className="mt-5">
          <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{group.label}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {group.presets.map((preset) => {
              // Built-in services are already in the list; a preset already added opens that provider.
              const existing = preset.builtinProviderId ?? (existingIds.has(preset.id) ? preset.id : null);
              const added = existing !== null && !preset.builtinProviderId;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => (existing !== null ? onOpenExisting(existing) : setChosen(preset))}
                  className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted"
                >
                  <span className="min-w-0 font-medium leading-snug text-foreground">{preset.name}</span>
                  {preset.builtinProviderId ? (
                    <span className="shrink-0 text-xs text-muted-foreground">Built in</span>
                  ) : added ? (
                    <span className="shrink-0 text-xs text-muted-foreground">Added</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {groups.length === 0 && <p className="mt-4 text-sm text-muted-foreground">No presets match.</p>}
    </div>
  );
}
