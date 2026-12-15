'use client';

import { useMemo, useState } from 'react';
import { CircleAlert, ExternalLink, Loader2, Search, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useServerData } from '../shell/ShellContext';
import type { ProviderPresetEntry } from '../../../lib/term2/types';

export function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}


const TYPE_LABELS: Record<string, string> = {
  'openai-compatible': 'OpenAI-compatible',
  openai: 'OpenAI Responses',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  'llama.cpp': 'llama.cpp',
  opencode: 'OpenCode',
};


const CATEGORY_LABELS: Record<string, string> = {
  'model-api': 'Model APIs',
  gateway: 'Gateways',
  inference: 'Inference hosts',
  local: 'Local servers',
  subscription: 'Subscriptions',
};


export function firstError(result: { error?: string; fieldErrors?: Record<string, string> }): string | undefined {
  return result.error ?? (result.fieldErrors ? Object.values(result.fieldErrors)[0] : undefined);
}

interface ProviderDraft {
  name: string;
  type: string;
  baseUrl?: string;
  apiKey?: string;
  keepApiKey?: boolean;
  keepBaseUrl?: boolean;
}

function presetDefaults(preset: ProviderPresetEntry | undefined): { type?: string; baseUrl?: string } {
  return preset ? { type: preset.type, baseUrl: preset.baseUrl } : {};
}

export function ProviderForm({
  mode,
  initial,
  providerTypes,
  docsUrl,
  preset = false,
  onCancel,
  onSubmit,
}: {
  mode: 'add' | 'edit';
  initial: {
    name?: string;
    type?: string;
    baseUrl?: string;
    noKey?: boolean;
    savedKey?: boolean;
    hasBaseUrl?: boolean;
  };
  providerTypes: string[];
  docsUrl?: string;
  /** Adding a named service: the address and format come from the preset, so the key is the only input. */
  preset?: boolean;
  onCancel: () => void;
  onSubmit: (draft: ProviderDraft) => Promise<boolean>;
}) {
  const [name, setName] = useState(initial.name ?? '');
  const [type, setType] = useState(initial.type ?? 'openai-compatible');
  // Follow settings refreshes until the user edits the address, including clearing it.
  const [addressDraft, setAddressDraft] = useState<string>();
  const baseUrl = addressDraft ?? initial.baseUrl ?? '';
  const [apiKey, setApiKey] = useState('');
  // Turning this on saves the connection without a key, which removes any stored key.
  const [noKey, setNoKey] = useState(initial.noKey ?? false);
  // A named preset's address is the provider's own, not a choice to weigh over the key.
  const [editingAddress, setEditingAddress] = useState(!preset || !initial.baseUrl);
  const [saving, setSaving] = useState(false);
  // Editing keeps the stored key when the field is left blank; adding still asks for one unless no key is chosen.
  const keyMissing = mode === 'add' && !noKey && !apiKey.trim();
  const types = providerTypes.includes(type) ? providerTypes : [type, ...providerTypes];

  return (
    <form
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim() || saving || keyMissing) return;
        setSaving(true);
        try {
          const nextBaseUrl = baseUrl.trim();
          const nextApiKey = apiKey.trim();
          await onSubmit({
            name: name.trim(),
            type,
            ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : mode === 'edit' ? { keepBaseUrl: true } : {}),
            ...(!noKey && nextApiKey ? { apiKey: nextApiKey } : {}),
            ...(mode === 'edit' && !noKey && !nextApiKey ? { keepApiKey: true } : {}),
          });
        } finally {
          setSaving(false);
        }
      }}
    >
      {mode === 'edit' && !noKey && (
        <p className="text-ui text-muted-foreground">
          {initial.savedKey
            ? 'The saved API key isn’t shown. Leave it blank to keep it, or paste a new key to replace it.'
            : 'No API key is saved in term2. Paste one to save it, or leave it blank.'}
        </p>
      )}
      {preset && !editingAddress ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui text-muted-foreground">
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
            <label className="block text-ui">
              <span className="mb-1 block font-medium text-foreground">Name</span>
              <Input
                required
                value={name}
                readOnly={mode === 'edit'}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. my-server"
              />
            </label>
            <label className="block text-ui">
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
          <label className="block text-ui">
            <span className="mb-1 block font-medium text-foreground">Server address (base URL)</span>
            <Input
              value={baseUrl}
              onChange={(event) => setAddressDraft(event.target.value)}
              placeholder={
                mode === 'add'
                  ? 'https://api.example.com/v1'
                  : initial.hasBaseUrl && !initial.baseUrl
                  ? 'Saved address is hidden; leave blank to keep it'
                  : 'Leave blank to keep the current address'
              }
              inputMode="url"
            />
          </label>
        </>
      )}
      {/* Lets password managers file the key under the provider name, not the Name field. */}
      <input type="text" name="username" value={name} readOnly autoComplete="username" hidden />
      <label className="block text-ui">
        <span className="mb-1 block font-medium text-foreground">API key</span>
        <Input
          type="password"
          autoComplete="new-password"
          value={noKey ? '' : apiKey}
          disabled={noKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={
            noKey
              ? 'No key will be saved'
              : mode === 'edit' && initial.savedKey
              ? 'Leave blank to keep the saved key'
              : 'Paste API key'
          }
        />
      </label>
      <label className="flex items-center gap-2 text-ui text-muted-foreground">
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
            className="ml-auto inline-flex items-center gap-1 text-ui text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Where to find a key
            <ExternalLink className="size-3.5" />
          </a>
        )}
      </div>
    </form>
  );
}

export function AddProvider({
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
        <h2 className="text-body font-semibold text-foreground">
          {preset ? `Add ${preset.name}` : 'Custom OpenAI-compatible server'}
        </h2>
        <p className="mb-4 mt-1 text-ui text-muted-foreground">
          {preset?.category === 'local'
            ? 'The address is filled in from the preset. Local servers usually need no key.'
            : preset
            ? 'The address is filled in from the preset. Paste your API key to connect.'
            : 'Connect any server that speaks the OpenAI API, such as a local model runner or a company gateway.'}
        </p>
        {error && (
          <p role="alert" className="mb-3 flex items-center gap-1.5 text-ui text-destructive">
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
      <h2 className="text-body font-semibold text-foreground">Add a provider</h2>
      <p className="mt-1 text-ui text-muted-foreground">Pick a service, or connect your own server.</p>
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
          className="mt-4 flex w-full items-center gap-3 rounded-control border border-dashed px-3 py-3 text-left transition-colors hover:bg-muted"
        >
          <Server className="size-4 shrink-0 text-muted-foreground" />
          <span>
            <span className="block text-ui font-medium text-foreground">Custom OpenAI-compatible server</span>
            <span className="block text-meta text-muted-foreground">Any base URL, with or without a key.</span>
          </span>
        </button>
      )}
      {groups.map((group) => (
        <div key={group.key} className="mt-5">
          <h3 className="mb-2 text-meta font-medium uppercase tracking-wide text-muted-foreground">{group.label}</h3>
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
                  className="flex items-center justify-between gap-2 rounded-control border px-3 py-2.5 text-left text-ui transition-colors hover:bg-muted"
                >
                  <span className="min-w-0 font-medium text-foreground">{preset.name}</span>
                  {preset.builtinProviderId ? (
                    <span className="shrink-0 text-meta text-muted-foreground">Built in</span>
                  ) : added ? (
                    <span className="shrink-0 text-meta text-muted-foreground">Added</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {groups.length === 0 && <p className="mt-4 text-ui text-muted-foreground">No presets match.</p>}
    </div>
  );
}