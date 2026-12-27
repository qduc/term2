'use client';

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, Loader2, RefreshCw, Search, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { filterUnifiedModels } from '../../lib/term2/picker-filters';
import type { ModelSummary, SessionConfigRecord, SessionConfigUpdate, SettingsProjection } from '../../lib/term2/types';
import {
  VirtualModelList,
  buildVirtualModelLayout,
  type SelectableModelItem,
} from './ModelPickerList';
import {
  EffortBars,
  ProviderTabBar,
  REASONING_LEVELS,
  ReasoningEffortSection,
  chipModelName,
  type PickerTab,
  type ProviderTabItem,
} from './ModelPickerSections';

export { REASONING_LEVELS, chipModelName } from './ModelPickerSections';

const providerCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

export interface ModelPickerProps {
  triggerRef?: RefObject<HTMLButtonElement | null>;
  config: SessionConfigRecord;
  models: ModelSummary[];
  loadingModels: boolean;
  /** Set when the catalog request failed. An empty model list is a different state. */
  modelsError?: string | null;
  settings: SettingsProjection | null;
  disabled: boolean;
  busy: boolean;
  onSelectModel: (provider: string, model: string) => void;
  onSelectEffort: (effort: NonNullable<SessionConfigUpdate['reasoningEffort']>) => void;
  onToggleFavorite?: (favoriteKey: string) => void;
  onRefreshModels: (provider?: string) => void;
  onOpenSettings?: () => void;
  /** The shown model or effort is staged and not yet applied to the chat. */
  pending?: boolean;
  /** One line shown at the top of the panel, e.g. how picks apply here. */
  note?: string;
  /** Shown on the chip and in the panel when the selected model may not work. */
  warning?: string;
  /** Preferred side for the popover; Radix flips automatically when space is tight. */
  side?: 'top' | 'bottom';
}

export const ModelPicker = memo(function ModelPicker({
  triggerRef,
  config,
  models,
  loadingModels,
  modelsError = null,
  settings,
  disabled,
  busy,
  onSelectModel,
  onSelectEffort,
  onToggleFavorite,
  onRefreshModels,
  onOpenSettings,
  pending = false,
  note,
  warning,
  side = 'top',
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [tab, setTabState] = useState<PickerTab>('all');
  const tabTouchedRef = useRef(false);
  const defaultAppliedRef = useRef(false);

  // Default to Favorites once, when favorites exist, unless the user has already picked a tab.
  const favoriteCount = useMemo(() => {
    const raw = settings?.settings.safeDefaults['agent.favoriteModels']?.value;
    const favorites = new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []);
    let count = 0;
    for (const model of models) {
      if (favorites.has(`${model.provider}/${model.id}`) || favorites.has(model.id)) count += 1;
    }
    return count;
  }, [models, settings]);

  useEffect(() => {
    if (favoriteCount > 0 && !tabTouchedRef.current && !defaultAppliedRef.current) {
      defaultAppliedRef.current = true;
      setTabState('favorites');
    }
  }, [favoriteCount]);

  const handleTabChange = useCallback((nextTab: PickerTab) => {
    tabTouchedRef.current = true;
    setTabState(nextTab);
  }, []);

  const providerLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of settings?.settings.providers ?? []) map.set(p.id, p.label);
    return map;
  }, [settings]);

  const effortValue = config.reasoningEffort || 'default';
  const currentEffortMeta = REASONING_LEVELS.find((item) => item.value === effortValue);
  const chipProvider = providerLabels.get(config.providerId) ?? config.providerId;
  const currentModel = useMemo(
    () => models.find((m) => m.provider === config.providerId && m.id === config.modelId),
    [models, config.providerId, config.modelId],
  );
  const chipName = chipModelName(config.modelId, currentModel?.name);
  const effortLabel = currentEffortMeta?.label ?? effortValue;
  const showEffortInChip = effortValue !== 'default';

  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <div className="flex min-w-0 items-center @max-[30rem]/composer:basis-[calc(100%-2.375rem)]">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disabled || busy}
            ref={triggerRef}
            aria-label="Choose model and reasoning effort"
            title={`Provider: ${chipProvider} · Model: ${chipName || config.modelId} · Reasoning effort: ${effortLabel}${
              pending ? ' · applies when you send or retry' : ''
            }${warning ? ` · ${warning}` : ''}`}
            className={cn(
              'h-auto min-h-6 max-w-full rounded-card py-0.5 text-foreground disabled:opacity-75',
              pending && 'border-dashed',
              warning && 'border-warning-border text-warning',
            )}
          >
            {warning && !busy && <TriangleAlert aria-label="Model may be unavailable" className="text-warning" />}
            {busy ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {pending && !busy && (
              <span aria-label="Pending change" className="size-1.5 shrink-0 rounded-full bg-warning" />
            )}
            <span className="max-w-[min(8rem,40%)] shrink-0 truncate text-muted-foreground">{chipProvider}</span>
            <span className="min-w-0 max-w-[40ch] truncate text-left">{config.modelId ? chipName : 'Choose a model'}</span>
            {showEffortInChip && <EffortBars effort={effortValue} label={effortLabel} />}
            <ChevronDown aria-hidden className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side={side}
          align="start"
          aria-label="Select model"
          className="flex h-[min(28rem,calc(100dvh-6rem))] w-[min(24rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0"
        >
          <ModelPickerPanel
            config={config}
            models={models}
            loadingModels={loadingModels}
            modelsError={modelsError}
            settings={settings}
            providerLabels={providerLabels}
            effortValue={effortValue}
            disabled={disabled}
            busy={busy}
            query={query}
            tab={tab}
            note={note}
            warning={warning}
            onQueryChange={setQuery}
            onTabChange={handleTabChange}
            onSelectModel={onSelectModel}
            onSelectEffort={onSelectEffort}
            onToggleFavorite={onToggleFavorite}
            onRefreshModels={onRefreshModels}
            onOpenSettings={onOpenSettings}
            onClose={handleClose}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
});

function ModelPickerPanel({
  config,
  models,
  loadingModels,
  modelsError = null,
  settings,
  providerLabels,
  effortValue,
  disabled,
  busy,
  query,
  tab,
  note,
  warning,
  onQueryChange,
  onTabChange,
  onSelectModel,
  onSelectEffort,
  onToggleFavorite,
  onRefreshModels,
  onOpenSettings,
  onClose,
}: {
  config: SessionConfigRecord;
  models: ModelSummary[];
  loadingModels: boolean;
  modelsError?: string | null;
  settings: SettingsProjection | null;
  providerLabels: ReadonlyMap<string, string>;
  effortValue: string;
  disabled: boolean;
  busy: boolean;
  query: string;
  tab: PickerTab;
  note?: string;
  warning?: string;
  onQueryChange: (query: string) => void;
  onTabChange: (tab: PickerTab) => void;
  onSelectModel: (provider: string, model: string) => void;
  onSelectEffort: (effort: NonNullable<SessionConfigUpdate['reasoningEffort']>) => void;
  onToggleFavorite?: (favoriteKey: string) => void;
  onRefreshModels: (provider?: string) => void;
  onOpenSettings?: () => void;
  onClose: () => void;
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{ tick: number; mode: 'center' | 'nearest' }>({
    tick: 0,
    mode: 'center',
  });

  const listboxId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const favoriteSet = useMemo(() => {
    const raw = settings?.settings.safeDefaults['agent.favoriteModels']?.value;
    return new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []);
  }, [settings]);

  const compareProviders = useCallback(
    (a: string, b: string) => {
      if (a === config.providerId && b !== config.providerId) return -1;
      if (b === config.providerId && a !== config.providerId) return 1;
      const labelA = providerLabels.get(a) ?? a;
      const labelB = providerLabels.get(b) ?? b;
      const byLabel = providerCollator.compare(labelA, labelB);
      return byLabel !== 0 ? byLabel : a.localeCompare(b);
    },
    [config.providerId, providerLabels],
  );

  const { providerCounts, providerOrder, favoriteCount } = useMemo(() => {
    const counts = new Map<string, number>();
    let favorites = 0;
    for (const model of models) {
      counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
      const favKey = `${model.provider}/${model.id}`;
      if (favoriteSet.has(favKey) || favoriteSet.has(model.id)) favorites += 1;
    }
    const order = [...counts.keys()].sort(compareProviders);
    return { providerCounts: counts, providerOrder: order, favoriteCount: favorites };
  }, [models, favoriteSet, compareProviders]);

  const effectiveTab: PickerTab =
    tab.startsWith('provider:') && !providerCounts.has(tab.slice('provider:'.length)) ? 'all' : tab;
  const activeProviderId = effectiveTab.startsWith('provider:') ? effectiveTab.slice('provider:'.length) : null;

  const tabItems = useMemo<ProviderTabItem[]>(
    () => [
      { id: 'all', label: 'All', count: models.length },
      { id: 'favorites', label: 'Favorites', count: favoriteCount },
      ...providerOrder.map((id) => ({
        id: `provider:${id}` as PickerTab,
        label: providerLabels.get(id) ?? id,
        count: providerCounts.get(id) ?? 0,
      })),
    ],
    [models.length, favoriteCount, providerOrder, providerLabels, providerCounts],
  );

  const groupedModels = useMemo(() => {
    const tabModels = models.filter((model) => {
      const favKey = `${model.provider}/${model.id}`;
      if (effectiveTab === 'favorites' && !favoriteSet.has(favKey) && !favoriteSet.has(model.id)) return false;
      if (activeProviderId !== null && model.provider !== activeProviderId) return false;
      return true;
    });
    const groups = new Map<string, ModelSummary[]>();
    for (const model of filterUnifiedModels(tabModels, query, providerLabels)) {
      const list = groups.get(model.provider) ?? [];
      list.push(model);
      groups.set(model.provider, list);
    }
    return [...groups.entries()].sort(([a], [b]) => compareProviders(a, b));
  }, [models, query, effectiveTab, activeProviderId, favoriteSet, providerLabels, compareProviders]);

  const trimmedQuery = query.trim();
  const exactInList = useMemo(
    () => (trimmedQuery ? models.some((m) => m.id === trimmedQuery || `${m.provider}/${m.id}` === trimmedQuery) : true),
    [models, trimmedQuery],
  );

  const layout = useMemo(
    () => buildVirtualModelLayout(groupedModels, activeProviderId === null, providerLabels, trimmedQuery && !exactInList ? trimmedQuery : null),
    [groupedModels, activeProviderId, providerLabels, trimmedQuery, exactInList],
  );

  const activeIndex = useMemo(() => {
    const { selectableItems } = layout;
    if (selectableItems.length === 0) return -1;
    if (activeKey !== null) {
      const idx = selectableItems.findIndex((item) => item.key === activeKey);
      if (idx !== -1) return idx;
    }
    if (!trimmedQuery) {
      const currentIdx = selectableItems.findIndex(
        (item) =>
          item.kind === 'model' && item.model.provider === config.providerId && item.model.id === config.modelId,
      );
      if (currentIdx !== -1) return currentIdx;
    }
    return 0;
  }, [layout, activeKey, trimmedQuery, config.providerId, config.modelId]);

  const selectTab = useCallback(
    (nextTab: PickerTab) => {
      onTabChange(nextTab);
      setActiveKey(null);
      setScrollRequest((prev) => ({ tick: prev.tick + 1, mode: 'nearest' }));
    },
    [onTabChange],
  );

  const pickCustom = useCallback(() => {
    if (!trimmedQuery) return;
    const slash = trimmedQuery.indexOf('/');
    if (slash > 0 && slash < trimmedQuery.length - 1) {
      onSelectModel(trimmedQuery.slice(0, slash), trimmedQuery.slice(slash + 1));
    } else {
      onSelectModel(activeProviderId ?? config.providerId, trimmedQuery);
    }
    onClose();
    onQueryChange('');
  }, [trimmedQuery, onSelectModel, activeProviderId, config.providerId, onClose, onQueryChange]);

  const handleSelectModelRow = useCallback(
    (provider: string, modelId: string) => {
      onSelectModel(provider, modelId);
      onClose();
      onQueryChange('');
    },
    [onSelectModel, onClose, onQueryChange],
  );

  const handleHoverKey = useCallback((key: string) => {
    setActiveKey((prev) => (prev === key ? prev : key));
  }, []);

  const handleConnectProvider = useCallback(() => {
    onClose();
    onOpenSettings?.();
  }, [onClose, onOpenSettings]);

  const commitItem = useCallback(
    (item: SelectableModelItem) => {
      if (item.kind === 'custom') {
        pickCustom();
        return;
      }
      handleSelectModelRow(item.model.provider, item.model.id);
    },
    [pickCustom, handleSelectModelRow],
  );

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const { selectableItems } = layout;
          if (selectableItems.length === 0) return;
          event.preventDefault();
          const nextIndex =
            event.key === 'ArrowDown'
              ? activeIndex === -1
                ? 0
                : (activeIndex + 1) % selectableItems.length
              : activeIndex <= 0
                ? selectableItems.length - 1
                : activeIndex - 1;
          setActiveKey(selectableItems[nextIndex]!.key);
          setScrollRequest((prev) => ({ tick: prev.tick + 1, mode: 'nearest' }));
          if (document.activeElement !== searchInputRef.current) {
            searchInputRef.current?.focus({ preventScroll: true });
          }
          return;
        }
        if (event.key === 'Enter' && event.target === searchInputRef.current) {
          if (activeIndex < 0) return;
          const chosen = layout.selectableItems[activeIndex];
          if (!chosen) return;
          event.preventDefault();
          commitItem(chosen);
        }
      }}
    >
      {warning && (
        <p role="status" className="border-b bg-warning-subtle px-3 py-1.5 text-meta text-warning">
          {warning}
        </p>
      )}
      {note && <p className="border-b bg-muted px-3 py-1.5 text-meta text-muted-foreground">{note}</p>}
      {modelsError && models.length > 0 && (
        <p role="alert" className="border-b bg-destructive-subtle px-3 py-1.5 text-meta text-destructive">
          {modelsError}
        </p>
      )}
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={searchInputRef}
          type="search"
          role="combobox"
          aria-expanded
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined}
          value={query}
          onChange={(event) => {
            onQueryChange(event.target.value);
            setActiveKey(null);
            setScrollRequest((prev) => ({ tick: prev.tick + 1, mode: 'nearest' }));
          }}
          placeholder="Search models"
          aria-label="Filter models by provider or model"
          className="min-w-0 flex-1 bg-transparent text-meta outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            if (!loadingModels && config.providerId) onRefreshModels(config.providerId);
          }}
          aria-disabled={loadingModels || !config.providerId}
          className={loadingModels || !config.providerId ? 'opacity-50' : undefined}
          title="Refresh current provider"
          aria-label="Refresh current provider"
        >
          <RefreshCw aria-hidden className={loadingModels ? 'animate-spin' : ''} />
          <span>Current</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            if (!loadingModels) onRefreshModels();
          }}
          aria-disabled={loadingModels}
          className={loadingModels ? 'opacity-50' : undefined}
          title="Refresh all providers"
          aria-label="Refresh all providers"
        >
          <RefreshCw aria-hidden className={loadingModels ? 'animate-spin' : ''} />
          <span>All</span>
        </Button>
      </div>
      <ProviderTabBar tabs={tabItems} activeTab={effectiveTab} onSelectTab={selectTab} />
      <VirtualModelList
        listboxId={listboxId}
        layout={layout}
        activeIndex={activeIndex}
        scrollRequest={scrollRequest}
        currentProviderId={config.providerId}
        currentModelId={config.modelId}
        favoriteSet={favoriteSet}
        loadingModels={loadingModels}
        modelsError={modelsError}
        totalModelCount={models.length}
        hasGroupedModels={groupedModels.length > 0}
        effectiveTab={effectiveTab}
        activeProviderId={activeProviderId}
        query={query}
        providerLabels={providerLabels}
        onSelectTab={selectTab}
        onHoverKey={handleHoverKey}
        onSelectModel={handleSelectModelRow}
        onPickCustom={pickCustom}
        onToggleFavorite={onToggleFavorite}
        onConnectProvider={onOpenSettings ? handleConnectProvider : undefined}
      />
      <ReasoningEffortSection
        effortValue={effortValue}
        disabled={disabled}
        busy={busy}
        onSelectEffort={onSelectEffort}
      />
      <div className="flex items-center justify-between border-t px-3 py-1.5 text-meta">
        <span className="text-muted-foreground">↑↓ navigate · ↵ select</span>
        {onOpenSettings && (
          <Button type="button" variant="link" size="xs" className="h-auto p-0" onClick={handleConnectProvider}>
            Manage providers
          </Button>
        )}
      </div>
    </div>
  );
}
