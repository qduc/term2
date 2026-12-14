'use client';

import { useState } from 'react';
import { useLoadOnOpen } from '../../hooks/useLoadOnOpen';
import { useStoreSelector } from '../../hooks/useStoreSelector';
import { ArrowLeft, KeyRound, Loader2, MonitorSmartphone, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ModelSummary, SettingsProjection } from '../../lib/term2/types';
import { useServerData } from './shell/ShellContext';
import { ADD_PROVIDER_ROUTE, ProvidersSection } from './settings/ProvidersSection';
import { SetupDialog } from './SetupDialog';

const paths = [
  {
    id: 'sign-in',
    label: 'Sign in with ChatGPT',
    hint: 'Use your ChatGPT account to connect Codex.',
    Icon: MonitorSmartphone,
  },
  {
    id: 'api-key',
    label: 'Use an API key',
    hint: 'Choose an AI service and paste a key from your account.',
    Icon: KeyRound,
  },
  {
    id: 'server',
    label: 'Connect a local or custom server',
    hint: 'Use a local model runner or your own server.',
    Icon: Server,
  },
] as const;

type SetupPath = (typeof paths)[number]['id'];

/**
 * First-run provider connect: choose how, connect, choose a model, continue.
 * The footer outside the scroll area always names the next step, so the way
 * to done never has to be hunted for below the fold.
 */
export function ProviderSetup({
  projection,
  models,
  modelsLoading,
  onContinue,
  onClose,
}: {
  projection: SettingsProjection;
  models: ModelSummary[];
  modelsLoading: boolean;
  onContinue: (model: ModelSummary) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState<SetupPath | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // The services this dialog offers, read each time it opens.
  const data = useServerData();
  const opened = useLoadOnOpen(data.providerCatalog);
  const catalog = opened.status === 'ready' ? opened.data : null;
  const catalogError = opened.status === 'failed' && !catalog;
  const modelsError = useStoreSelector(data.models, (s) => s.error);

  const currentProvider = projection.settings.providers.find((item) => item.id === provider);
  const connected = Boolean(currentProvider?.credential.configured && !currentProvider.disabled);
  const available = connected ? models.filter((item) => item.provider === provider) : [];
  const model = available.find((item) => item.id === selectedModel) ?? null;
  const presets =
    catalog?.presets.filter(
      (item) =>
        path === 'sign-in' ||
        provider !== ADD_PROVIDER_ROUTE ||
        (path === 'server' ? item.category === 'local' : item.category !== 'local' && item.category !== 'subscription'),
    ) ?? [];

  const navigate = (id: string | null) => {
    setProvider(id ?? ADD_PROVIDER_ROUTE);
    setSelectedModel(null);
  };

  const choosePath = (id: SetupPath) => {
    setPath(id);
    navigate(id === 'sign-in' ? 'codex' : ADD_PROVIDER_ROUTE);
  };

  const back = () => {
    if (provider !== ADD_PROVIDER_ROUTE && path !== 'sign-in') navigate(ADD_PROVIDER_ROUTE);
    else {
      setPath(null);
      setProvider(null);
      setSelectedModel(null);
    }
  };

  const checkAgain = () => {
    setChecking(true);
    void data.models.load().finally(() => setChecking(false));
  };

  const stepLabel = !path
    ? null
    : connected
      ? available.length > 0
        ? 'Step 2 of 2 · Choose a model'
        : 'Step 2 of 2 · Find your models'
      : 'Step 1 of 2 · Connect';

  const footer = !path ? (
    <span className="text-xs text-muted-foreground">API keys are stored on this machine.</span>
  ) : connected && available.length > 0 ? (
    <>
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">
          {stepLabel} · {currentProvider?.label}
        </p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground" aria-live="polite">
          {model ? `New chats will use ${model.name ?? model.id}.` : 'Choose the model for your new chats.'}
        </p>
      </div>
      <Button type="button" disabled={!model} onClick={() => model && onContinue(model)}>
        Continue setup
      </Button>
    </>
  ) : connected ? (
    <>
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">{stepLabel}</p>
        <p className="mt-0.5 text-xs text-muted-foreground" role="status">
          {modelsLoading || checking
            ? 'Looking for models from the service you just connected…'
            : modelsError
              ? `Couldn’t load models${currentProvider ? ` from ${currentProvider.label}` : ''}. Check the key or the server address, then try again.`
              : `Connected to ${currentProvider?.label}, but it returned no models. Check the key or the server address.`}
        </p>
      </div>
      <Button type="button" variant="outline" disabled={modelsLoading || checking} onClick={checkAgain}>
        {checking && <Loader2 className="animate-spin" />}
        Check again
      </Button>
    </>
  ) : (
    <>
      <p className="text-xs text-muted-foreground">{stepLabel} · Next you’ll choose a model.</p>
      <span className="text-xs text-muted-foreground">You can close this and finish later in Settings.</span>
    </>
  );

  return (
    <SetupDialog
      title="Connect an AI service"
      onClose={onClose}
      wide
      fixedHeight
      footer={footer}
      footerLabel={path ? 'Setup progress and next step' : undefined}
    >
      {!path ? (
        <>
          <p className="mb-4 text-sm text-muted-foreground">Choose how Term2 will get replies:</p>
          <div className="space-y-2">
            {paths.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => choosePath(option.id)}
                className="flex w-full items-start gap-3 rounded-lg border px-3.5 py-3 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option.Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">{option.label}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{option.hint}</span>
                </span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <Button type="button" variant="ghost" size="sm" className="-ml-2 mb-3" onClick={back}>
            <ArrowLeft /> Back
          </Button>
          {!catalog && provider === ADD_PROVIDER_ROUTE ? (
            catalogError ? (
              <div className="space-y-2">
                <p role="alert" className="text-sm text-destructive">
                  Couldn’t load the available services.
                </p>
                <Button type="button" variant="outline" onClick={opened.reload}>
                  Try again
                </Button>
              </div>
            ) : (
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" aria-hidden />
                Loading services…
              </p>
            )
          ) : (
            <ProvidersSection
              projection={projection}
              models={models}
              modelsLoading={modelsLoading}
              modelsChecked
              presets={presets}
              providerTypes={catalog?.types ?? []}
              routeProvider={provider}
              setupPath={path}
              onNavigate={navigate}
              onModelChosen={setSelectedModel}
              chosenModelId={model?.id ?? null}
            />
          )}
        </>
      )}
    </SetupDialog>
  );
}
