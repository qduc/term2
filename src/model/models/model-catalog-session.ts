import {
  applyImageInput,
  clearModelCache,
  fetchModels,
  peekCachedModels,
  type ModelInfo,
  type FetchModelsDeps,
} from '../model-service.js';
import { catalogEndpoint } from '../images/image-input.js';
import { getProviderIds } from '../providers/index.js';
import type { ILoggingService, ISettingsService } from '../../shared/service-interfaces.js';
import { getAvailableProviderIds, isProviderDisabled } from '../provider-credentials.js';

export type ModelFetcher = (provider: string, refresh?: boolean) => Promise<ModelInfo[]>;
type CatalogLoad = { kind: 'loaded' | 'cached' | 'stale'; models: ModelInfo[]; refreshFailed?: true };

/**
 * Provider ids the model pickers and catalog listings may show, in registry
 * order: credential-available providers minus the ones the user disabled via
 * provider management (agent.disabledProviders). This is the single seam —
 * every picker and listing composes its provider set through here.
 */
export const orderedProviderIds = (settingsService: ISettingsService, providerIds: string[]): string[] =>
  getAvailableProviderIds(settingsService, providerIds).filter((id) => !isProviderDisabled(settingsService, id));

/** Owns model-catalog traversal, per-open caching, failed-provider suppression, and stale loads. */
export class ModelCatalogSession {
  readonly #settingsService: ISettingsService;
  readonly #loggingService: ILoggingService;
  readonly #fetcher: ModelFetcher;
  readonly #clearCache: (provider: string) => void;
  readonly #modelsByProvider = new Map<string, { endpoint: string; models: ModelInfo[] }>();
  readonly #failedProviders = new Set<string>();
  readonly #requestIds = new Map<string, number>();
  readonly #reloads = new Map<string, Promise<CatalogLoad>>();
  readonly #peekCached: (provider: string) => ModelInfo[] | undefined;
  #generation = 0;

  constructor(deps: FetchModelsDeps & { fetcher?: ModelFetcher }) {
    this.#settingsService = deps.settingsService;
    this.#loggingService = deps.loggingService;
    this.#fetcher =
      deps.fetcher ?? ((provider, refresh) => fetchModels(refresh ? { ...deps, ttlMs: 0 } : deps, provider));
    this.#clearCache = deps.discovery
      ? (provider) => {
          deps.discovery!.cache.delete(provider);
        }
      : (provider) => clearModelCache(provider, { cacheDir: deps.cacheDir });
    this.#peekCached = (provider) => {
      const cached = this.getCached(provider);
      if (cached) return cached;
      const models = peekCachedModels(provider, {
        endpoint: catalogEndpoint(deps.settingsService, provider),
        cacheDir: deps.cacheDir,
        now: deps.now,
        ttlMs: deps.ttlMs,
        memory: deps.discovery?.cache,
        lastKnownGood: true,
        allowDisk: deps.discovery === undefined,
      });
      return models && applyImageInput(deps.settingsService, provider, models);
    };
  }

  getCached(provider: string): ModelInfo[] | undefined {
    const cached = this.#modelsByProvider.get(provider);
    if (!cached || cached.endpoint !== catalogEndpoint(this.#settingsService, provider)) return undefined;
    return applyImageInput(this.#settingsService, provider, cached.models, cached.endpoint);
  }

  /** An explicit reload bypasses cache hits without discarding the last-known-good catalog. */
  async load(provider: string, refresh = false, cacheOnly = false): Promise<CatalogLoad> {
    if (cacheOnly) return { kind: 'cached', models: this.#peekCached(provider) ?? [] };
    const reloading = this.#reloads.get(provider);
    if (reloading) return reloading;
    const cached = this.getCached(provider);
    if (cached && !refresh) return { kind: 'cached', models: cached };

    const pending = this.#load(provider, cached, refresh);
    if (!refresh) return pending;
    this.#reloads.set(provider, pending);
    try {
      return await pending;
    } finally {
      if (this.#reloads.get(provider) === pending) this.#reloads.delete(provider);
    }
  }

  async #load(provider: string, cached: ModelInfo[] | undefined, refresh: boolean): Promise<CatalogLoad> {
    const endpoint = catalogEndpoint(this.#settingsService, provider);
    const generation = this.#generation;
    const requestId = (this.#requestIds.get(provider) ?? 0) + 1;
    this.#requestIds.set(provider, requestId);
    const isCurrent = () =>
      endpoint === catalogEndpoint(this.#settingsService, provider) &&
      generation === this.#generation &&
      this.#requestIds.get(provider) === requestId;
    try {
      const models = await this.#fetcher(provider, refresh);
      if (!isCurrent()) return { kind: 'stale', models: [] };
      this.#failedProviders.delete(provider);
      this.#modelsByProvider.set(provider, { endpoint, models });
      return { kind: 'loaded', models: applyImageInput(this.#settingsService, provider, models, endpoint) };
    } catch (error) {
      if (!isCurrent()) return { kind: 'stale', models: [] };
      this.#failedProviders.add(provider);
      const message = error instanceof Error ? error.message : String(error);
      this.#loggingService.warn(`Model selection fetch failed for ${provider}`, { error: message });
      if (cached) return { kind: 'cached', models: cached, refreshFailed: true };
      throw error;
    }
  }

  shouldRetry(provider: string, initialLoad: boolean): boolean {
    return initialLoad || !this.#failedProviders.has(provider);
  }

  begin(): void {
    this.#generation++;
    this.#failedProviders.clear();
    this.#reloads.clear();
  }

  refresh(provider: string): void {
    this.invalidate(provider);
  }

  /** Invalidate provider state when its credential/readiness boundary changes. */
  invalidate(provider: string): void {
    this.#failedProviders.delete(provider);
    this.#modelsByProvider.delete(provider);
    this.#reloads.delete(provider);
    this.#requestIds.set(provider, (this.#requestIds.get(provider) ?? 0) + 1);
    this.#clearCache(provider);
  }

  nextProvider(current: string | null, direction: 'next' | 'prev'): string | undefined {
    const ordered = orderedProviderIds(this.#settingsService, getProviderIds());
    if (ordered.length === 0) return undefined;
    const currentIndex = ordered.indexOf(current ?? '');
    if (currentIndex < 0) return direction === 'prev' ? ordered.at(-1) : ordered[0];
    const safeIndex = currentIndex;
    const offset = direction === 'prev' ? -1 : 1;
    return ordered[(safeIndex + offset + ordered.length) % ordered.length];
  }

  clear(): void {
    this.#generation++;
    this.#modelsByProvider.clear();
    this.#failedProviders.clear();
    this.#reloads.clear();
  }
}
