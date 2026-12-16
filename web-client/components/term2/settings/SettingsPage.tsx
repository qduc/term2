'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Loader2, Search } from 'lucide-react';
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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useTheme } from '../../../contexts/ThemeContext';
import { useLoadOnOpen } from '../../../hooks/useLoadOnOpen';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { errorStatus, isSettingsConflict } from '../../../lib/term2/data/server-data';
import type { SettingsChange } from '../../../lib/term2/data/settings-writer';
import type { ModelSummary, ProviderPresetEntry, SettingsProjection } from '../../../lib/term2/types';
import { useServerData } from '../shell/ShellContext';
import { CredentialField } from './CredentialField';
import { DevicesSection, useLanDevices } from './DevicesSection';
import { ModelsSummary } from './ModelsSummary';
import { FavoriteModelsControl, ModelPoolControl, NicknamesControl, RevokeListControl } from './ListSettingControls';
import { ProvidersSection } from './ProvidersSection';
import { NumberField, SettingRow, controlId, type CommitResult, type RowStatus } from './SettingRow';
import {
  LOCAL_DEFAULTS,
  SECTION_KEYWORDS,
  SETTINGS_SECTIONS,
  differsFromDefault,
  itemKeys,
  matchesQuery,
  sectionLabel,
  textMatches,
  toDisplay,
  visibleItems,
  type SettingItem,
  type SettingsSectionId,
} from './settings-catalog';
import { groupSettingItems, settingGroupLabel } from './settings-groups';
import { isSafetyResetKey, safetyChangeConfirmation } from './safety-change-policy';

type DisplayMode = 'concise' | 'standard';

/** Kinds edited as a list under the description instead of a control on the right. */
const LIST_KINDS = new Set<SettingItem['kind']>(['model-pool', 'model-tier', 'favorites', 'nicknames', 'revoke-list']);

const SECTION_DESCRIPTIONS: Record<SettingsSectionId, string> = {
  providers: 'The AI services term2 can use. Keys stay on this machine and are never sent in chat.',
  models: 'Models for helper agents, the mentor and the verifier, and shortcuts in the model picker. Changes apply to new and reopened chats.',
  safety: 'When term2 asks before acting, and what shell commands can reach. Changes apply to new and reopened chats.',
  conversation: 'Memory and how long conversations are kept within the model’s context.',
  tools: 'What the agent is allowed to use, and how it handles long-running work. Changes apply to new and reopened chats.',
  'web-search': 'How the assistant looks things up online.',
  appearance: 'How the web app looks and behaves. Saved in this browser.',
  devices: 'Browsers that can access term2 on your local network.',
  advanced: 'Model, tool, and shell limits, plus diagnostics. Most people never change these.',
};

/** A model request limit needs a value when "No limit" is turned off; ten minutes is a safe start. */
const DEFAULT_REQUEST_LIMIT_MS = 600_000;

interface ConfirmRequest {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  action: () => void;
}

function isEditable(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return (
    element.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) ||
    element.getAttribute('role') === 'combobox'
  );
}

function providerKeywords(
  provider: SettingsProjection['settings']['providers'][number],
  isOAuth: boolean,
): string[] {
  return [
    provider.label,
    provider.id,
    ...(isOAuth ? ['sign in', 'login', 'log in', 'account', 'subscription'] : ['api key', 'key', 'token']),
    ...(provider.isCustom ? ['custom', 'server', 'base url', 'local'] : []),
  ];
}

/**
 * The full-page settings view. It replaces the chat while open; the section and provider live in
 * the URL (`?settings=<section>&provider=<id>`), so Back and refresh return to the same place.
 */
const NO_PRESETS: ProviderPresetEntry[] = [];
const DEFAULT_PROVIDER_TYPES = ['openai-compatible', 'anthropic', 'google', 'openai', 'llama.cpp', 'opencode'];

export function SettingsPage({
  section: requestedSection,
  provider,
  onNavigate,
  onClose,
  models,
  modelsLoading,
  displayMode,
  onDisplayModeChange,
  notificationsEnabled,
  onNotificationsChange,
  showDiagnostics,
  onShowDiagnosticsChange,
  approvalWaiting = false,
}: {
  section: SettingsSectionId;
  provider: string | null;
  onNavigate: (section: SettingsSectionId, provider?: string | null) => void;
  onClose: () => void;
  models: ModelSummary[];
  modelsLoading: boolean;
  displayMode: DisplayMode;
  onDisplayModeChange: (mode: DisplayMode) => void;
  notificationsEnabled: boolean;
  onNotificationsChange: (enabled: boolean) => void;
  showDiagnostics: boolean;
  onShowDiagnosticsChange: (enabled: boolean) => void;
  /** A chat hidden behind this page is waiting for an approval. */
  approvalWaiting?: boolean;
}) {
  const { theme, setTheme } = useTheme();
  const { lan, refresh: refreshLan } = useLanDevices();
  const section = requestedSection === 'devices' && lan === null ? 'providers' : requestedSection;
  const sections = SETTINGS_SECTIONS.filter((entry) => entry.id !== 'devices' || Boolean(lan));
  // The settings projection is the page's shared one (lib/term2/data/server-data.ts). This opening shows nothing it
  // did not read itself: the page stays on its loading line until its own read answers.
  const data = useServerData();
  const settings = useStoreSelector(data.settings, (state) => state);
  const [opening, setOpening] = useState<'loading' | 'failed' | 'ready'>('loading');
  // What this opening read. A newer read of the same settings (the page's own start-up read, on a direct load) can
  // be in flight when ours answers, so ours is not installed: show it until the store installs something after it
  // (that newer read, or a write's answer).
  const [ownRead, setOwnRead] = useState<{ read: SettingsProjection | null; storeAtAnswer: SettingsProjection | null } | null>(
    null,
  );
  const projection =
    opening !== 'ready' ? null : ownRead && settings.data === ownRead.storeAtAnswer ? ownRead.read : settings.data;
  const loading = opening === 'loading';
  const loadError = settings.error;
  const catalog = useLoadOnOpen(data.providerCatalog);
  const presets = catalog.status === 'ready' ? catalog.data.presets : NO_PRESETS;
  const providerTypes =
    catalog.status === 'ready' && catalog.data.types.length > 0 ? catalog.data.types : DEFAULT_PROVIDER_TYPES;
  const [rowStatus, setRowStatus] = useState<Record<string, RowStatus>>({});
  const [query, setQuery] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [modelsChecked, setModelsChecked] = useState(false);
  const searchRefs = useRef<Array<HTMLInputElement | null>>([]);
  const contentRef = useRef<HTMLDivElement>(null);
  const savedTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const reload = useCallback(async () => {
    try {
      const latest = await data.settings.refresh();
      // A store still empty (that newer read failed) takes ours, so writes have a revision to go against.
      if (latest && data.settings.get().data === null) data.settings.set(latest);
      setOwnRead({ read: latest, storeAtAnswer: data.settings.get().data });
      setOpening('ready');
      return latest;
    } catch {
      // A later failed read keeps the page as it is; a failed first read shows the error.
      setOpening((current) => (current === 'ready' ? current : 'failed'));
      return null;
    }
  }, [data]);

  useEffect(() => {
    void reload();
    // A fresh model list makes each provider's status line current.
    void data.models.load().finally(() => setModelsChecked(true));
    // Runs once per opening of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timers = savedTimers.current;
    return () => Object.values(timers).forEach(clearTimeout);
  }, []);

  // Each section starts at its top.
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [section, provider]);

  const focusSearch = useCallback(() => {
    const visible = searchRefs.current.find((input) => input && input.offsetParent !== null);
    visible?.focus();
    visible?.select();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"], [role="dialog"], [role="listbox"]')) return;
      const isPalette = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
      if (isPalette || (event.key === '/' && !event.metaKey && !event.ctrlKey && !isEditable(event.target))) {
        event.preventDefault();
        focusSearch();
        return;
      }
      if (event.key === 'Escape' && !isEditable(event.target) && !query && !document.querySelector('[data-settings-inline-open]')) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusSearch, onClose, query]);

  const setStatus = (id: string, status: RowStatus | null) => {
    clearTimeout(savedTimers.current[id]);
    setRowStatus((current) => {
      const next = { ...current };
      if (status) next[id] = status;
      else delete next[id];
      return next;
    });
    if (status?.state === 'saved') savedTimers.current[id] = setTimeout(() => setStatus(id, null), 2000);
  };

  const items = useMemo(() => (projection ? visibleItems(projection) : []), [projection]);
  const stored = (key: string): unknown => projection?.settings.safeDefaults[key]?.value;
  const defaultValue = (key: string) => projection?.settings.safeDefaults[key]?.defaultValue;

  const localValue = (id: string): unknown => {
    switch (id) {
      case 'local:theme':
        return theme;
      case 'local:displayMode':
        return displayMode;
      case 'local:notifications':
        return notificationsEnabled;
      case 'local:diagnostics':
        return showDiagnostics;
      default:
        return undefined;
    }
  };

  const isModified = (item: SettingItem): boolean => {
    if (item.source === 'local') return localValue(item.id) !== LOCAL_DEFAULTS[item.id];
    return itemKeys(item).some((key) => {
      const fallback = defaultValue(key);
      // On older gateways, still offer a reset of configured safety controls.
      if (fallback === undefined && isSafetyResetKey(key)) {
        return projection?.settings.safeDefaults[key]?.source === 'config';
      }
      return differsFromDefault(stored(key), fallback);
    });
  };

  const lockedReason = (item: SettingItem): string | undefined => {
    const sources = itemKeys(item).map((key) => projection?.settings.safeDefaults[key]?.source);
    if (sources.includes('environment')) return 'Set by an environment variable, so it can’t be changed here.';
    if (sources.includes('cli')) return 'Set by a command-line option when term2 started, so it can’t be changed here.';
    return undefined;
  };

  const modifiedCounts = useMemo(() => {
    const counts: Partial<Record<SettingsSectionId, number>> = {};
    for (const item of items) if (isModified(item)) counts[item.section] = (counts[item.section] ?? 0) + 1;
    return counts;
    // isModified reads the same inputs listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, theme, displayMode, notificationsEnabled, showDiagnostics]);

  /**
   * Saves one row's keys in a single settings write. Writes queue in the data layer, each against the newest
   * revision, so a second change made while the first is saving is not rejected as a conflict.
   */
  const saveServer = (statusId: string, changes: SettingsChange[]): Promise<void> => {
    setStatus(statusId, { state: 'saving' });
    return writeOne(statusId, changes);
  };

  const writeOne = async (statusId: string, changes: SettingsChange[]) => {
    try {
      await data.writeSettings(changes);
      setStatus(statusId, { state: 'saved' });
    } catch (reason) {
      // After a conflict the data layer has installed the server's projection.
      if (isSettingsConflict(reason)) {
        setStatus(statusId, {
          state: 'error',
          message: 'Settings changed somewhere else. The latest values are shown; make your change again.',
        });
      } else {
        setStatus(statusId, {
          state: 'error',
          message:
            errorStatus(reason) === 400
              ? 'Not saved: term2 doesn’t accept that value.'
              : reason instanceof Error && reason.message
                ? `Not saved: ${reason.message}`
                : 'Not saved. Try again.',
        });
      }
    }
  };

  /** Saves a server change, first asking only for changes that loosen safety. */
  const requestServer = (item: SettingItem, changes: SettingsChange[]): CommitResult => {
    const setting = projection?.settings.safeDefaults[changes[0]?.key ?? ''];
    if (!setting) return;
    const confirmation = safetyChangeConfirmation(changes, stored, defaultValue);
    if (confirmation) {
      setConfirm({
        ...confirmation,
        destructive: true,
        action: () => void saveServer(item.id, changes),
      });
      return 'confirming';
    }
    void saveServer(item.id, changes);
    return 'saving';
  };

  const commit = (item: SettingItem, value: unknown): CommitResult => {
    if (item.source === 'local') {
      if (item.id === 'local:theme') setTheme(value as 'system' | 'light' | 'dark');
      else if (item.id === 'local:displayMode') onDisplayModeChange(value as DisplayMode);
      else if (item.id === 'local:notifications') {
        if (value === true && typeof Notification !== 'undefined' && Notification.permission === 'default') {
          void Notification.requestPermission();
        }
        onNotificationsChange(value === true);
      } else if (item.id === 'local:diagnostics') onShowDiagnosticsChange(value === true);
      setStatus(item.id, { state: 'saved' });
      return 'saving';
    }
    return requestServer(item, [{ key: item.id, value }]);
  };

  const reset = (item: SettingItem) => {
    if (item.source === 'local') commit(item, LOCAL_DEFAULTS[item.id]);
    else
      requestServer(
        item,
        itemKeys(item).map((key) => ({ key, value: null })),
      );
  };

  const credentialControl = (item: SettingItem) => {
    const id = item.id.slice('credential:'.length);
    const credential = projection?.settings.credentials[id];
    if (!credential) return null;
    return (
      <CredentialField
        id={id}
        label={item.label}
        credential={credential}
        onSave={async (value) => {
          setStatus(item.id, { state: 'saving' });
          try {
            // Re-reads settings itself (a web-search key changes no model list).
            await data.providers.setCredential(id, value, 'settings');
            setStatus(item.id, { state: 'saved' });
            return true;
          } catch (reason) {
            setStatus(item.id, {
              state: 'error',
              message: reason instanceof Error && reason.message ? `Not saved: ${reason.message}` : 'Not saved.',
            });
            return false;
          }
        }}
        onRemove={() =>
          setConfirm({
            title: `Remove ${item.label}?`,
            description: 'term2 forgets the saved key. Web search with this service stops until you add it again.',
            confirmLabel: 'Remove key',
            destructive: true,
            action: () =>
              void (async () => {
                setStatus(item.id, { state: 'saving' });
                try {
                  await data.providers.deleteCredential(id, 'settings');
                  setStatus(item.id, { state: 'saved' });
                } catch (reason) {
                  setStatus(item.id, {
                    state: 'error',
                    message: reason instanceof Error && reason.message ? reason.message : 'The key was not removed.',
                  });
                }
              })(),
          })
        }
      />
    );
  };

  /** When compaction is on, the share of the context window at which it starts; the switch sits on the right. */
  const compactionValue = (item: SettingItem) => {
    const [enabledKey, thresholdKey] = itemKeys(item);
    if (stored(enabledKey) !== true) return <span className="text-body text-muted-foreground">Off</span>;
    const saving = rowStatus[item.id]?.state === 'saving';
    return (
      <span className="inline-flex items-center gap-1 text-ui text-muted-foreground">
        At
        <NumberField
          id={controlId(thresholdKey)}
          label="Compaction threshold in percent"
          value={stored(thresholdKey)}
          factor={item.factor}
          unit={item.unit}
          min={item.min}
          max={item.max}
          step={item.step}
          disabled={Boolean(lockedReason(item)) || saving}
          saving={saving}
          onCommit={(value) => requestServer(item, [{ key: thresholdKey, value }])}
        />
      </span>
    );
  };

  const compactionSwitch = (item: SettingItem) => {
    const [enabledKey] = itemKeys(item);
    return (
      <Switch
        id={controlId(item.id)}
        aria-label={item.label}
        checked={stored(enabledKey) === true}
        disabled={Boolean(lockedReason(item)) || rowStatus[item.id]?.state === 'saving'}
        onCheckedChange={(checked) => requestServer(item, [{ key: enabledKey, value: checked }])}
      />
    );
  };

  /** No limit is stored as 0. The switch turns the limit on; the value is the limit in seconds, or "No limit". */
  const durationUnlimited = (item: SettingItem) => {
    const value = stored(itemKeys(item)[0] ?? item.id);
    return value === 0 || value === undefined || value === null;
  };

  const durationValue = (item: SettingItem) => {
    const [key] = itemKeys(item);
    if (durationUnlimited(item)) return <span className="text-body font-medium text-foreground">No limit</span>;
    const saving = rowStatus[item.id]?.state === 'saving';
    return (
      <NumberField
        id={controlId(item.id)}
        label={`${item.label} in ${item.unit}`}
        value={stored(key)}
        factor={item.factor}
        unit={item.unit}
        min={item.min}
        integer={item.integer}
        disabled={Boolean(lockedReason(item)) || saving}
        saving={saving}
        onCommit={(next) => requestServer(item, [{ key, value: next }])}
      />
    );
  };

  const durationSwitch = (item: SettingItem) => {
    const [key] = itemKeys(item);
    return (
      <Switch
        aria-label={`Limit ${item.label.toLowerCase()}`}
        checked={!durationUnlimited(item)}
        disabled={Boolean(lockedReason(item)) || rowStatus[item.id]?.state === 'saving'}
        onCheckedChange={(checked) => requestServer(item, [{ key, value: checked ? DEFAULT_REQUEST_LIMIT_MS : 0 }])}
      />
    );
  };

  /** A setting's default in words, shown beside a changed number or choice. */
  const defaultLabel = (item: SettingItem): string | undefined => {
    if (item.kind !== 'number' && item.kind !== 'select' && item.kind !== 'duration-limit') return undefined;
    const fallback = item.source === 'local' ? LOCAL_DEFAULTS[item.id] : defaultValue(itemKeys(item)[0] ?? item.id);
    if (fallback === undefined || fallback === null) return undefined;
    if (item.kind === 'duration-limit' && fallback === 0) return 'no limit';
    if (item.kind === 'select') return item.options?.find((option) => option.value === fallback)?.label;
    if (typeof fallback !== 'number') return undefined;
    const shown = toDisplay(fallback, item.factor ?? 1).toLocaleString();
    return item.unit ? `${shown} ${item.unit}` : shown;
  };

  const providerLabel = (id: string) =>
    projection?.settings.providers.find((entry) => entry.id === id)?.label ?? id;

  /** Editors for list and map values: model pools, favorites, nicknames, Docker grants. */
  const listControl = (item: SettingItem) => {
    if (!LIST_KINDS.has(item.kind)) return undefined;
    const value = stored(item.id);
    const disabled = Boolean(lockedReason(item)) || rowStatus[item.id]?.state === 'saving';
    const save = (next: unknown) => requestServer(item, [{ key: item.id, value: next }]);
    if (item.kind === 'model-pool' || item.kind === 'model-tier')
      return (
        <ModelPoolControl
          value={value}
          max={item.max ?? 8}
          empty={item.placeholder ?? 'None.'}
          models={models}
          providerLabel={providerLabel}
          disabled={disabled}
          // Legacy gateways omit defaults. Tier pools were optional there; the mentor pool was not.
          onChange={(next) => save(next.length === 0 &&
            (defaultValue(item.id) === null || (defaultValue(item.id) === undefined && item.kind === 'model-tier'))
            ? null : next)}
        />
      );
    if (item.kind === 'favorites')
      return (
        <FavoriteModelsControl value={value} models={models} providerLabel={providerLabel} disabled={disabled} onChange={save} />
      );
    if (item.kind === 'nicknames')
      return <NicknamesControl value={value} models={models} providerLabel={providerLabel} disabled={disabled} onChange={save} />;
    return <RevokeListControl value={value} empty={item.placeholder ?? 'None.'} disabled={disabled} onChange={save} />;
  };

  /** A helper tier's reasoning effort, beside its models; unset uses the chat's effort. */
  const tierEffortControl = (item: SettingItem) => {
    const effortKey = itemKeys(item)[1];
    if (!effortKey) return <></>;
    const value = stored(effortKey);
    const disabled = Boolean(lockedReason(item)) || rowStatus[item.id]?.state === 'saving';
    return (
      <label className="flex items-center gap-2 text-ui text-muted-foreground">
        Effort
        <Select
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          onValueChange={(next) => requestServer(item, [{ key: effortKey, value: next }])}
        >
          <SelectTrigger size="sm" className="w-36" aria-label={`${item.label} reasoning effort`}>
            <SelectValue placeholder="Same as chat" />
          </SelectTrigger>
          <SelectContent>
            {typeof value === 'string' && value && !item.options?.some((option) => option.value === value) && (
              <SelectItem value={value}>{value === 'default' ? 'Model default' : value}</SelectItem>
            )}
            {(item.options ?? []).map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
    );
  };

  const safetySummary = (breadcrumb?: string) => {
    if (!projection) return null;
    const safety = projection.settings.safety;
    // Read-only folders always run shell in the sandbox, or get no shell when it can't run (contract 13);
    // `sandbox.enabled` governs only read & write folders.
    const sandboxLine =
      projection.shellSandboxNotice || safety.sandbox === 'unavailable'
        ? 'The sandbox isn’t available on this machine, so read-only folders get no shell commands.'
        : safety.sandbox === 'enabled'
          ? 'Shell commands run in the sandbox.'
          : 'In read & write folders, shell commands run unconfined because the sandbox is turned off. Read-only folders still use the sandbox.';
    const networkLine =
      safety.network === 'denied'
        ? 'Sandboxed commands can’t reach the network.'
        : safety.network === 'confirmation-required'
          ? 'Sandboxed commands can use the network after you confirm.'
          : 'Sandboxed network access follows your term2 configuration.';
    return (
      <div key="info:sandbox" className="my-2 px-2 py-3">
        {breadcrumb && <p className="mb-0.5 text-meta text-muted-foreground">{breadcrumb}</p>}
        <h3 className="text-ui font-medium text-foreground">Sandbox and network</h3>
        <p className="mt-0.5 text-ui text-muted-foreground">
          What applies right now. Change it with the settings below.
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-ui text-foreground">
          <li>{sandboxLine}</li>
          <li>{networkLine}</li>
          {safety.backgroundShell === 'disabled-by-gateway' && (
            <li>Background shell commands are turned off in the web app.</li>
          )}
          <li>
            Read or write access is set per folder. Change it from a folder’s ⋯ menu in the sidebar, or when you
            choose a folder.
          </li>
        </ul>
      </div>
    );
  };

  const renderItem = (item: SettingItem, breadcrumb?: string) => {
    if (item.kind === 'info') return safetySummary(breadcrumb);
    const control =
      item.kind === 'credential'
        ? credentialControl(item)
        : item.kind === 'compaction'
          ? compactionValue(item)
          : item.kind === 'duration-limit'
            ? durationValue(item)
            : item.kind === 'model-tier'
              ? (
                  <div className="w-full space-y-2 py-1">
                    {listControl(item)}
                    {tierEffortControl(item)}
                  </div>
                )
              : LIST_KINDS.has(item.kind)
                ? <div className="w-full py-1">{listControl(item)}</div>
                : undefined;
    const trailing =
      item.kind === 'compaction' ? compactionSwitch(item) : item.kind === 'duration-limit' ? durationSwitch(item) : undefined;
    return (
      <SettingRow
        key={item.id}
        item={item}
        breadcrumb={breadcrumb}
        value={item.source === 'local' ? localValue(item.id) : stored(item.id)}
        modified={isModified(item)}
        defaultLabel={defaultLabel(item)}
        lockedReason={lockedReason(item)}
        status={rowStatus[item.id]}
        onCommit={(value) => commit(item, value)}
        onReset={() => reset(item)}
        control={control}
        trailing={trailing}
      />
    );
  };

  const needle = query.trim().toLowerCase();
  const searchResults = needle ? items.filter((item) => matchesQuery(item, needle)) : [];
  const providerResults =
    needle && projection
      ? projection.settings.providers.filter((entry) =>
          textMatches(providerKeywords(entry, entry.id in projection.settings.oauthAccounts), needle),
        )
      : [];
  const sectionResults = needle
    ? sections.filter((entry) => textMatches([entry.label, ...SECTION_KEYWORDS[entry.id]], needle))
    : [];
  const resultCount = searchResults.length + providerResults.length + sectionResults.length;

  const searchBox = (index: number) => (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={(element) => {
          searchRefs.current[index] = element;
        }}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            if (query) setQuery('');
            else event.currentTarget.blur();
          }
        }}
        placeholder="Search settings"
        aria-label="Search settings"
        className="pl-8 [&::-webkit-search-cancel-button]:hidden"
      />
      {!query && (
        <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded-sm border px-1 text-meta text-muted-foreground md:block">
          /
        </kbd>
      )}
    </div>
  );

  const linkRow = (key: string, crumb: string, title: string, detail: string, onOpen: () => void) => (
    <button
      key={key}
      type="button"
      onClick={() => {
        setQuery('');
        onOpen();
      }}
      className="flex w-full items-center justify-between gap-4 rounded-control px-2 py-2.5 text-left transition-colors hover:bg-accent"
    >
      <span>
        <span className="block text-meta text-muted-foreground">{crumb}</span>
        <span className="block text-ui font-medium text-foreground">{title}</span>
        <span className="block text-ui text-muted-foreground">{detail}</span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );

  let body: React.ReactNode;
  if (section === 'devices' && !needle) {
    body = lan ? (
      <DevicesSection lan={lan} refresh={refreshLan} onConfirm={(request) => setConfirm({ ...request, destructive: true })} />
    ) : (
      <p role="status" className="text-ui text-muted-foreground">Checking device settings…</p>
    );
  } else if (needle && (projection || sectionResults.some((entry) => entry.id === 'devices'))) {
    body = (
      <div className="-mx-2">
        <h2 className="px-2 text-body font-semibold text-foreground">Search results</h2>
        <p className="mt-1 px-2 text-ui text-muted-foreground">
          {resultCount === 0
            ? `Nothing matches “${query.trim()}”.`
            : `${resultCount} result${resultCount === 1 ? '' : 's'} for “${query.trim()}”.`}
        </p>
        <div className="mt-3">
          {sectionResults.map((entry) =>
            linkRow(`section:${entry.id}`, 'Section', entry.label, SECTION_DESCRIPTIONS[entry.id], () =>
              onNavigate(entry.id),
            ),
          )}
          {providerResults.map((entry) =>
            linkRow(
              `provider:${entry.id}`,
              'Providers',
              entry.label,
              `${entry.disabled ? 'Off' : entry.credential.configured ? 'Connected' : 'Not set up'} · open its connection settings`,
              () => onNavigate('providers', entry.id),
            ),
          )}
          {searchResults.map((item) =>
            renderItem(
              item,
              [sectionLabel(item.section), settingGroupLabel(item.groupId)].filter(Boolean).join(' › '),
            ),
          )}
        </div>
      </div>
    );
  } else if (!projection) {
    body = loading ? (
      <p className="flex items-center gap-2 text-ui text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Loading settings…
      </p>
    ) : (
      <div className="space-y-2 text-ui">
        <p role="alert" className="text-destructive">
          {loadError ?? 'Settings could not be loaded.'}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void reload()}>
          Try again
        </Button>
      </div>
    );
  } else if (section === 'providers') {
    body = (
      <ProvidersSection
        projection={projection}
        models={models}
        modelsLoading={modelsLoading}
        modelsChecked={modelsChecked}
        presets={presets}
        providerTypes={providerTypes}
        routeProvider={provider}
        onNavigate={(id) => onNavigate('providers', id)}
      />
    );
  } else if (section === 'models') {
    body = (
      <ModelsSummary
        items={items.filter((item) => item.section === 'models')}
        value={stored}
        providerLabel={providerLabel}
        isModified={isModified}
        lockedReason={lockedReason}
        status={(item) => rowStatus[item.id]}
        editor={(item) => (
          <>
            {listControl(item)}
            {item.kind === 'model-tier' && itemKeys(item)[1] && <div className="mt-3">{tierEffortControl(item)}</div>}
          </>
        )}
        onCommit={(item, value) => void commit(item, value)}
        onReset={reset}
      />
    );
  } else {
    const sectionItems = items.filter((item) => item.section === section);
    const groups = groupSettingItems(sectionItems);
    body = (
      <div className="-mx-2 mt-2">
        {groups.map((group) => (
          <section key={group.key} className="mt-7">
            {group.copy && (
              <h3 className="mb-1.5 px-2 text-meta text-muted-foreground">
                <span className="font-medium uppercase tracking-wide">{group.copy.label}</span>
                {group.copy.note && <span> · {group.copy.note}</span>}
              </h3>
            )}
            <div>{group.items.map((item) => renderItem(item))}</div>
          </section>
        ))}
      </div>
    );
  }

  const heading = needle || (section === 'devices' && !lan) ? null : (
    <div className="mb-2">
      <h2 className="text-title font-semibold text-foreground">{sectionLabel(section)}</h2>
      <p className="mt-1 text-ui text-muted-foreground">{SECTION_DESCRIPTIONS[section]}</p>
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-2 sm:px-3">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          <ArrowLeft />
          Back to chat
        </Button>
        <span aria-hidden className="h-4 w-px bg-border" />
        <h1 className="text-ui font-semibold">Settings</h1>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Settings sections" className="hidden w-64 shrink-0 flex-col gap-3 border-r p-3 md:flex">
          {searchBox(0)}
          <ul className="space-y-0.5">
            {sections.map((entry) => {
              const active = !needle && entry.id === section;
              const count = modifiedCounts[entry.id] ?? 0;
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      setQuery('');
                      onNavigate(entry.id);
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui transition-colors hover:bg-muted',
                      active ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <span className="truncate">{entry.label}</span>
                    {count > 0 && (
                      <span className="shrink-0 text-meta font-normal text-muted-foreground">{count} modified</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
        <div ref={contentRef} className="min-w-0 flex-1 overflow-y-auto scrollbar-thin">
          <div className="space-y-2 border-b p-3 md:hidden">
            {searchBox(1)}
            <Select
              value={section === 'devices' && !lan ? '' : section}
              onValueChange={(value) => {
                setQuery('');
                onNavigate(value as SettingsSectionId);
              }}
            >
              <SelectTrigger aria-label="Settings section" className="w-full">
                <SelectValue placeholder="Choose a section" />
              </SelectTrigger>
              <SelectContent>
                {sections.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.label}
                    {(modifiedCounts[entry.id] ?? 0) > 0 ? ` · ${modifiedCounts[entry.id]} modified` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {/* One frame for every section, so the heading keeps its place when switching; the two-pane Providers
              section uses the frame's full width, the others a readable column at its left. */}
          <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
            <div className={cn('@container', section === 'providers' && !needle ? undefined : 'max-w-[720px]')}>
            {approvalWaiting && (
              <div
                role="status"
                className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-control border border-warning-border bg-warning-subtle px-3 py-2 text-ui text-foreground"
              >
                A chat is waiting for your approval.
                <Button type="button" size="xs" variant="outline" onClick={onClose}>
                  Back to chat
                </Button>
              </div>
            )}
            {heading}
            {body}
            </div>
          </div>
        </div>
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
              variant={confirm?.destructive ? 'destructive' : 'default'}
              onClick={() => {
                const pending = confirm;
                setConfirm(null);
                pending?.action();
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
