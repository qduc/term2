'use client';

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useServerData } from '../shell/ShellContext';
import type { SettingsProjection } from '../../../lib/term2/types';

type OAuthAccounts = SettingsProjection['settings']['oauthAccounts'][string];

type ConfirmRequest = {
  title: string;
  description: string;
  confirmLabel: string;
  action: () => Promise<void>;
};

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

/** OAuth sign-in flow (browser tab open + remote redirect paste fallback) and connected account list. */
export function OAuthAccountsSection({
  providerId,
  providerLabel,
  accounts,
  busy,
  onNotice,
  onRun,
  onConfirm,
}: {
  providerId: string;
  providerLabel: string;
  accounts: OAuthAccounts;
  busy: boolean;
  onNotice: (notice: { tone: 'ok' | 'error'; text: string } | null) => void;
  onRun: (operation: () => Promise<string | null>, failure: string) => Promise<boolean>;
  onConfirm: (request: ConfirmRequest) => void;
}) {
  const data = useServerData();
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

  useEffect(() => {
    if (!pendingLogin) return;
    let cancelled = false;
    let polling = false;
    const poll = async () => {
      if (cancelled || polling || submittingCallbackRef.current) return;
      polling = true;
      try {
        const result = await data.providers.oauthLogin(providerId, {
          action: 'status',
          loginId: pendingLogin.loginId,
        });
        if (cancelled) return;
        if (result.status === 'completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          onNotice({ tone: 'ok', text: `Signed in to ${providerLabel}.` });
        } else if (result.status === 'not_completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          onNotice({ tone: 'error', text: 'Sign-in was not completed. Try again.' });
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
  }, [data.providers, onNotice, pendingLogin, providerId, providerLabel]);

  useEffect(() => {
    return () => {
      const active = pendingLoginRef.current;
      if (active) {
        void data.providers
          .oauthLogin(providerId, { action: 'cancel', loginId: active.loginId })
          .catch(() => undefined);
      }
    };
  }, [data.providers, providerId]);

  const startSignIn = () => {
    // Open the tab synchronously inside the click gesture so browser popup blockers allow it.
    const popup = window.open('about:blank', '_blank');
    setSigningIn(true);
    onNotice(null);
    setCallbackError(null);
    setCallbackInput('');
    setShowPasteCallback(false);
    void (async () => {
      try {
        const result = await data.providers.oauthLogin(providerId, { action: 'start' });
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
          onNotice({ tone: 'ok', text: `Signed in to ${providerLabel}.` });
          return;
        }
        onNotice({
          tone: 'error',
          text: 'Sign-in could not start. Close any other sign-in in progress and try again.',
        });
      } catch (reason) {
        popup?.close();
        onNotice({ tone: 'error', text: errorText(reason, 'Sign-in failed.') });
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
    onNotice(null);
    if (active) {
      void data.providers.oauthLogin(providerId, { action: 'cancel', loginId: active.loginId }).catch(() => undefined);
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
        const result = await data.providers.oauthLogin(providerId, {
          action: 'complete',
          loginId: pendingLogin.loginId,
          callbackInput: trimmed,
        });
        if (result.status === 'completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          onNotice({ tone: 'ok', text: `Signed in to ${providerLabel}.` });
        } else if (result.status === 'pending' && result.invalidCallback) {
          setCallbackError('Paste the redirected localhost URL from the browser address bar.');
        } else if (result.status === 'not_completed') {
          setPendingLogin(null);
          setShowPasteCallback(false);
          setCallbackInput('');
          setCallbackError(null);
          onNotice({ tone: 'error', text: 'Sign-in was not completed. Try again.' });
        }
      } catch (reason) {
        setCallbackError(errorText(reason, 'Could not complete sign-in.'));
      } finally {
        setSubmittingCallback(false);
      }
    })();
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-foreground">Sign-in accounts</p>
          <p className="text-sm text-muted-foreground">
            {accounts.length === 0
              ? `Sign in with your ${providerLabel} subscription. A browser tab opens to finish.`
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
              ? `Your browser blocked the sign-in tab. Open the link below to sign in to ${providerLabel}.`
              : `Finish signing in to ${providerLabel} in the browser tab that opened.`}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button asChild size="sm" variant={pendingLogin.popupBlocked ? 'default' : 'outline'}>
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
                After signing in, the browser redirects to a localhost address that cannot be reached remotely. Copy
                that full URL from the address bar and paste it here.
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
                <Button type="submit" size="sm" disabled={submittingCallback || !callbackInput.trim()}>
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
                      void onRun(async () => {
                        const result = await data.providers.oauthSelect(providerId, account.id);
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
                        await onRun(async () => {
                          const result = await data.providers.oauthDelete(providerId, account.id);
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
  );
}
