import { catalogEndpoint, imageInputPolicy } from './images/image-input.js';
export { rememberUnsupportedImageInput } from './images/image-input.js';
import fs from 'node:fs';
import path from 'node:path';
import envPaths from 'env-paths';
import { BOUNDARY_REGEX, scoreSubsequence } from '../shared/utils/subsequence-filter.js';
import { getProvider } from './providers/index.js';
import type { ProviderDefinition } from './providers/registry.js';
import { getModelContextWindow } from './providers/model-catalog/catalog.js';
import { decodeStoredCustomProviderConfigs } from '../config/settings/custom-provider-normalization.js';
import { describeError } from './error-helpers.js';
import type { ILoggingService, ISettingsService } from '../shared/service-interfaces.js';

export type ModelInfo = {
  id: string;
  name?: string;
  provider: string;
  imageInput?: boolean;
  /** Original listing claim if a session keeps the projected row. */
  reportedImageInput?: boolean;
  unavailableReason?: 'missing-credentials' | 'missing-codex-login' | 'missing-grok-login';
  default_reasoning_level?: string;
  /**
   * Effective context window in tokens when known: the user's declared window,
   * else what the provider's listing reports for the model, else the vendored
   * catalog's (see `resolveContextWindow`).
   */
  contextWindow?: number;
  /**
   * The window this provider's own listing reported for the model, kept apart
   * from `contextWindow` so consumers that need the provider's raw claim can
   * re-apply precedence when the declaration or catalog changes without a
   * refetch.
   */
  reportedContextWindow?: number;
};

export type DiskModelCacheEntry = {
  version: 4;
  endpoint?: string;
  provider: string;
  timestamp: number;
  models: ModelInfo[];
};

const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MODEL_CACHE_STALE_GRACE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days fallback ceiling for last-known-good
/** A catalog request that never answers must not hold the model list (and every screen that reads it) hostage. */
const MODEL_FETCH_TIMEOUT_MS = 30_000;

export type FetchModelsDeps = {
  settingsService: ISettingsService;
  loggingService: ILoggingService;
  signal?: AbortSignal;
  cacheDir?: string;
  now?: () => number;
  ttlMs?: number;
  discovery?: ScopedModelDiscovery;
  /** Network boundary shared by catalog callers; an explicit argument takes precedence. */
  fetchImpl?: FetchFn;
};

type FetchFn = typeof fetch;

type MemoryCacheEntry = {
  endpoint?: string;
  models: ModelInfo[];
  timestamp: number;
};

/** Registry-owned discovery state; it never uses the legacy provider-only disk cache. */
export type ScopedModelDiscovery = {
  readonly providerDefinition: (providerId: string) => ProviderDefinition;
  readonly cache: Map<string, MemoryCacheEntry>;
};

const cache = new Map<string, MemoryCacheEntry>();

let testCacheDir: string | null = null;
let testClock: (() => number) | null = null;

export function setModelCacheDirForTest(dir: string | null): void {
  testCacheDir = dir;
}

export function setModelCacheClockForTest(clock: (() => number) | null): void {
  testClock = clock;
}

export function clearModelMemoryCacheForTest(): void {
  cache.clear();
}

function getModelCacheDir(customDir?: string): string {
  const baseDir = customDir || testCacheDir || process.env.TERM2_CACHE_DIR || envPaths('term2').cache;
  return path.join(baseDir, 'models');
}

export function getModelCacheFilePath(provider: string, customDir?: string): string {
  const safeName = provider.replace(/[^a-zA-Z0-9-]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(2, '0')}_`);
  return path.join(getModelCacheDir(customDir), `${safeName}.json`);
}

/**
 * Determines whether candidate models list represents a strict subset of previous models.
 * An empty list or a list with strictly fewer models containing only IDs from previous is degraded.
 */
function isStrictSubsetModels(candidates: ModelInfo[], previous: ModelInfo[]): boolean {
  if (previous.length === 0) return false;
  if (candidates.length === 0) return true;
  if (candidates.length >= previous.length) return false;
  const previousIds = new Set(previous.map((m) => m.id));
  return candidates.every((m) => previousIds.has(m.id));
}

function readDiskCache(
  provider: string,
  cacheDir?: string,
  nowFn?: () => number,
  ttlMs: number = MODEL_CACHE_TTL_MS,
  loggingService?: ILoggingService,
  endpoint?: string,
): ModelInfo[] | null {
  try {
    const filePath = getModelCacheFilePath(provider, cacheDir);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    // Version 4 entries carry the provider-reported window next to the
    // effective one; earlier versions used broader eligibility rules or
    // predate reported windows. Refetch rather than preserve entries
    // produced by an obsolete provider adapter policy.
    if (parsed.version !== 4) {
      return null;
    }
    if (parsed.provider !== provider || (endpoint && parsed.endpoint && parsed.endpoint !== endpoint)) {
      return null;
    }
    if (typeof parsed.timestamp !== 'number' || !Number.isFinite(parsed.timestamp)) {
      return null;
    }
    const now = nowFn ?? testClock ?? Date.now;
    const currentTime = now();
    const age = currentTime - parsed.timestamp;
    if (age < 0 || age >= ttlMs) {
      return null;
    }
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) {
      return null;
    }
    for (const m of parsed.models) {
      if (!m || typeof m !== 'object' || typeof m.id !== 'string') {
        return null;
      }
    }
    return parsed.models as ModelInfo[];
  } catch (error) {
    loggingService?.debug?.('Failed to read model disk cache', { provider, error: String(error) });
    return null;
  }
}

/**
 * Read-only peek at whatever model listing is already warm for a provider:
 * the in-memory cache if still fresh, else a non-expired disk cache entry.
 * Never fetches, and never populates, refreshes, or evicts either cache
 * layer — a cold or expired cache costs nothing beyond a Map lookup and, on
 * a miss, one `fs.existsSync` check. Intended for opportunistic
 * cross-provider exact-match collision detection after a fast, single-
 * provider resolution (see `resolveModelFlag`); deliberately not a
 * substitute for `fetchModels`, which is the only thing allowed to touch
 * the network or write the cache. The optional memory map selects a
 * registry-owned discovery cache.
 */
export function peekCachedModels(
  provider: string,
  opts?: {
    cacheDir?: string;
    now?: () => number;
    ttlMs?: number;
    memory?: ScopedModelDiscovery['cache'];
    /** Opt into the seven-day last-known-good window for an expired entry. */
    lastKnownGood?: boolean;
    /** Discovery-owned memory caches must not fall through to legacy disk. */
    allowDisk?: boolean;
    endpoint?: string;
  },
): ModelInfo[] | undefined {
  const now = opts?.now ?? testClock ?? Date.now;
  const ttlMs = opts?.ttlMs ?? MODEL_CACHE_TTL_MS;

  const memory = opts?.memory ?? cache;
  const memCached = memory.get(provider);
  if (memCached && (!opts?.endpoint || memCached.endpoint === opts.endpoint)) {
    const age = now() - memCached.timestamp;
    if (
      memCached.models.length > 0 &&
      age >= 0 &&
      (age < ttlMs || (opts?.lastKnownGood === true && age < MODEL_CACHE_STALE_GRACE_MS))
    ) {
      return memCached.models;
    }
  }

  const diskCached =
    opts?.allowDisk === false
      ? null
      : readDiskCache(
          provider,
          opts?.cacheDir,
          opts?.now,
          opts?.lastKnownGood === true ? MODEL_CACHE_STALE_GRACE_MS : ttlMs,
          undefined,
          opts?.endpoint,
        );
  return diskCached ?? undefined;
}

function writeDiskCache(
  provider: string,
  models: ModelInfo[],
  cacheDir?: string,
  nowFn?: () => number,
  loggingService?: ILoggingService,
  endpoint?: string,
): void {
  if (!models || models.length === 0) {
    return;
  }
  const dir = getModelCacheDir(cacheDir);
  const targetFile = getModelCacheFilePath(provider, cacheDir);
  const baseName = path.basename(targetFile, '.json');
  const tempFile = path.join(
    dir,
    `.${baseName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  let tempCreated = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const now = nowFn ?? testClock ?? Date.now;
    const payload: DiskModelCacheEntry = {
      version: 4,
      endpoint,
      provider,
      timestamp: now(),
      models,
    };
    const content = JSON.stringify(payload);
    const fd = fs.openSync(tempFile, 'wx');
    tempCreated = true;
    try {
      fs.writeFileSync(fd, content, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempFile, targetFile);
    tempCreated = false;
  } catch (error) {
    loggingService?.warn('Failed to write model disk cache', { provider, error: String(error) });
  } finally {
    if (tempCreated) {
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // Best-effort cleanup of temp file
      }
    }
  }
}

export async function fetchModels(
  deps: FetchModelsDeps,
  providerOverride?: string,
  fetchImpl: FetchFn | undefined = deps.fetchImpl,
): Promise<ModelInfo[]> {
  const { settingsService, loggingService } = deps;
  const provider = providerOverride || settingsService.get('agent.modelSelection').provider;
  const cacheKey = provider;
  const endpoint = catalogEndpoint(settingsService, provider);
  const project = (models: ModelInfo[]) => applyImageInput(settingsService, provider, models, endpoint);
  const now = deps.now ?? testClock ?? Date.now;
  const ttlMs = deps.ttlMs ?? MODEL_CACHE_TTL_MS;
  const memory = deps.discovery?.cache ?? cache;
  if (deps.discovery) deps.signal?.throwIfAborted();

  // 1. In-memory cache hit
  const candidate = memory.get(cacheKey);
  const memCached = candidate?.endpoint === endpoint ? candidate : undefined;
  if (memCached) {
    const age = now() - memCached.timestamp;
    if (age >= 0 && age < ttlMs && memCached.models.length > 0) {
      return project(memCached.models);
    }
    memory.delete(cacheKey);
  }

  // 2. Disk cache hit
  const diskCached = deps.discovery
    ? null
    : readDiskCache(provider, deps.cacheDir, deps.now, deps.ttlMs, loggingService, endpoint);
  if (diskCached && diskCached.length > 0) {
    memory.set(cacheKey, { endpoint, models: diskCached, timestamp: now() });
    return project(diskCached);
  }

  // 3. Cache miss: read previous disk cache within fallback grace period as last-known-good
  const previous = deps.discovery
    ? memCached && now() - memCached.timestamp >= 0 && now() - memCached.timestamp < MODEL_CACHE_STALE_GRACE_MS
      ? memCached.models
      : null
    : readDiskCache(provider, deps.cacheDir, deps.now, MODEL_CACHE_STALE_GRACE_MS, loggingService, endpoint);

  const startTime = now();
  // Every catalog request gets a timeout signal; providers forward it to their fetch.
  const catalogSignal = deps.signal
    ? AbortSignal.any([deps.signal, AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS)])
    : AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS);
  try {
    const providerDef = deps.discovery ? deps.discovery.providerDefinition(provider) : getProvider(provider);
    if (!providerDef) {
      throw new Error(`Provider '${provider}' is not registered`);
    }
    // A custom provider can be edited or removed while discovery is in flight.
    // Its old definition must not repopulate the cache for the same provider ID.
    const canCache = () => deps.discovery || getProvider(provider) === providerDef;

    const rawModels = await providerDef.fetchModels(
      { settingsService, loggingService, signal: catalogSignal },
      fetchImpl,
    );
    if (deps.discovery) deps.signal?.throwIfAborted();
    let models: ModelInfo[] = rawModels.map((m) => toModelInfo(provider, m, settingsService, providerDef));

    let isDegraded = previous !== null && previous.length > 0 && isStrictSubsetModels(models, previous);

    if (isDegraded) {
      loggingService.warn('Suspect degraded model list received from provider; attempting immediate retry', {
        provider,
        receivedCount: models.length,
        previousCount: previous!.length,
      });
      try {
        const retryRaw = await providerDef.fetchModels(
          { settingsService, loggingService, signal: catalogSignal },
          fetchImpl,
        );
        if (deps.discovery) deps.signal?.throwIfAborted();
        const retryModels: ModelInfo[] = retryRaw.map((m) => toModelInfo(provider, m, settingsService, providerDef));
        if (!isStrictSubsetModels(retryModels, previous!)) {
          models = retryModels;
          isDegraded = false;
          loggingService.info?.('Model listing recovered on retry', {
            provider,
            recoveredCount: models.length,
          });
        }
      } catch (retryError) {
        loggingService.warn('Model listing retry failed', {
          provider,
          error: String(retryError),
        });
      }
    }

    if (deps.discovery) deps.signal?.throwIfAborted();
    if (isDegraded && previous && previous.length > 0) {
      loggingService.warn('Provider returned degraded model list; preserving last-known-good catalog', {
        provider,
        receivedCount: models.length,
        previousCount: previous.length,
      });
      // Do not write degraded models to disk cache.
      // Retain expired disk cache file so subsequent sessions retry upstream.
      if (canCache()) memory.set(cacheKey, { endpoint, models: previous, timestamp: now() });
      return project(previous);
    }

    if (models.length > 0) {
      if (canCache()) {
        memory.set(cacheKey, { endpoint, models, timestamp: now() });
        if (!deps.discovery) writeDiskCache(provider, models, deps.cacheDir, deps.now, loggingService, endpoint);
      }
    } else {
      loggingService.warn('Provider returned empty model catalog; skipping disk cache write', { provider });
    }

    loggingService.debug?.('Fetched models from provider', {
      provider,
      count: models.length,
      durationMs: now() - startTime,
      degraded: isDegraded,
    });

    return project(models);
  } catch (error) {
    // One label. describeError keeps a re-login sentence and unwraps a generic
    // wrapper; it does not join two authentication sentences into one line.
    const described = describeError(error);
    if (error instanceof Error && described && described !== error.message) error.message = described;
    const cause =
      error instanceof Error && error.cause !== undefined && error.cause !== error
        ? describeError(error.cause)
        : undefined;
    loggingService.warn('Failed to fetch models', {
      provider,
      error: described,
      ...(cause && cause !== described ? { cause } : {}),
    });

    throw error;
  }
}

// Cache only provider claims. Reapply settings and learned rejections on every read.
export function applyImageInput(
  settings: ISettingsService,
  provider: string,
  models: ModelInfo[],
  endpoint = catalogEndpoint(settings, provider),
): ModelInfo[] {
  const policy = imageInputPolicy(settings, provider, endpoint);
  return models.map((model) => {
    const reportedImageInput = 'reportedImageInput' in model ? model.reportedImageInput : model.imageInput;
    const imageInput = policy(model.id, reportedImageInput);
    return imageInput === model.imageInput ? model : { ...model, imageInput, reportedImageInput };
  });
}

export function resolveImageInput(
  settings: ISettingsService,
  provider: string,
  model: string,
  opts?: { allowDisk?: boolean },
): boolean | undefined {
  const endpoint = catalogEndpoint(settings, provider);
  const policy = imageInputPolicy(settings, provider, endpoint);
  return (
    policy(model) ??
    peekCachedModels(provider, { endpoint, allowDisk: opts?.allowDisk })?.find((item) => item.id === model)?.imageInput
  );
}

/** The `contextWindows` entry a custom provider declares for `model`, if any. */
export function declaredContextWindow(
  settings: ISettingsService,
  provider: ProviderDefinition,
  model: string,
): number | undefined {
  if (!provider.isRuntimeDefined) return undefined;
  return decodeStoredCustomProviderConfigs(settings.getDynamic('providers')).find((entry) => entry.id === provider.id)
    ?.contextWindows?.[model];
}

/**
 * The window that sizes a model, in precedence order:
 *
 * 1. what the user declared for this endpoint (`contextWindows` on a custom
 *    provider) — a gateway may serve a different window than the vendor's
 *    model, and the declaration is the user's explicit statement about it;
 * 2. what the provider's own model listing reports for the model;
 * 3. the vendored catalog's description of the vendor's model.
 *
 * Undefined when none of the three knows; callers then fall back to their own
 * scheduling assumption (see `UNKNOWN_MODEL_CONTEXT_WINDOW` in provider.ts).
 */
export function resolveContextWindow(sources: {
  declared?: number;
  reported?: number;
  catalog?: number;
}): number | undefined {
  return sources.declared ?? sources.reported ?? sources.catalog;
}

/**
 * The list shape for one raw listing entry: the provider's own reported window
 * wins over the vendored catalog, and a window the user declared for a custom
 * provider wins over both. The reported value is kept separately so the
 * runtime can re-apply precedence from a warm cache without a refetch.
 */
function toModelInfo(
  provider: string,
  raw: Omit<ModelInfo, 'provider'>,
  settingsService: ISettingsService,
  providerDef: ProviderDefinition,
): ModelInfo {
  const reported = raw.contextWindow;
  return {
    ...raw,
    provider,
    ...(reported !== undefined ? { reportedContextWindow: reported } : {}),
    contextWindow: resolveContextWindow({
      declared: declaredContextWindow(settingsService, providerDef, raw.id),
      reported,
      catalog: getModelContextWindow(provider, raw.id),
    }),
  };
}

/**
 * The window this provider's own listing reported for `model`, from the
 * warmest listing on hand: the in-memory cache if fresh, else an unexpired
 * disk entry. Never fetches and never populates either cache, like
 * `peekCachedModels`. The synchronous runtime registry uses it so a discovered
 * window reaches compaction scheduling without a network round trip; a cold
 * or expired cache yields undefined and the caller falls back.
 */
export function peekReportedContextWindow(
  provider: string,
  model: string,
  opts?: { cacheDir?: string; now?: () => number; ttlMs?: number },
): number | undefined {
  return peekCachedModels(provider, opts)?.find((m) => m.id === model)?.reportedContextWindow;
}

export function clearModelCache(provider?: string, opts?: { cacheDir?: string }): void {
  if (provider) {
    cache.delete(provider);
  } else {
    cache.clear();
  }

  try {
    const dir = getModelCacheDir(opts?.cacheDir);
    if (provider) {
      const targetFile = getModelCacheFilePath(provider, opts?.cacheDir);
      if (fs.existsSync(targetFile)) {
        try {
          fs.unlinkSync(targetFile);
        } catch {
          // ignore
        }
      }
    } else {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          if (file.endsWith('.json') || file.endsWith('.tmp')) {
            try {
              fs.unlinkSync(path.join(dir, file));
            } catch {
              // ignore
            }
          }
        }
      }
    }
  } catch {
    // Disk cache clearing is best-effort and must not throw
  }
}

export function getModelDefaultReasoningLevel(
  provider: string,
  modelId: string,
  discovery?: ScopedModelDiscovery,
): string | undefined {
  if (!(discovery ? discovery.providerDefinition(provider) : getProvider(provider))?.useModelReasoningDefault)
    return undefined;
  const entry = (discovery?.cache ?? cache).get(provider);
  if (!entry) return undefined;
  const model = entry.models.find((m) => m.id === modelId);
  return model?.default_reasoning_level;
}

/** Provider-owned fallback for APIs that do not advertise per-model reasoning defaults. */
export function getProviderDefaultReasoningLevel(
  provider: string,
  discovery?: ScopedModelDiscovery,
): string | undefined {
  return (discovery ? discovery.providerDefinition(provider) : getProvider(provider))?.defaultReasoningLevel;
}

export type ModelMatchRank = {
  /** Weighted subsequence score (id matches are weighted 2x over name matches). */
  score: number;
  /** 0 = query is a literal prefix of the matched text; 1 = query occurs right after a
   * word boundary (`/`, `.`, `-`, `_`, or a case change); 2 = plain subsequence match. */
  tier: number;
};

/**
 * Classify how strongly `query` matches `text`, independent of score magnitude.
 * Used to rank id-prefix and word-boundary hits above a merely-plausible
 * subsequence match, before falling back to the continuous score as a tiebreaker.
 */
export function matchTier(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 2;
  if (t.startsWith(q)) return 0;

  let idx = t.indexOf(q);
  while (idx !== -1) {
    const prevChar = idx > 0 ? t[idx - 1] : undefined;
    if (prevChar !== undefined && BOUNDARY_REGEX.test(prevChar)) {
      return 1;
    }
    idx = t.indexOf(q, idx + 1);
  }
  return 2;
}

/**
 * Score a model against a search query the way `filterModels` does internally
 * (id matches weighted 2x over name matches, higher of the two wins), but
 * surface the result instead of discarding it. Returns null when neither the
 * id nor the name is a subsequence match.
 */
export function rankModelMatch(model: ModelInfo, query: string): ModelMatchRank | null {
  const idScore = scoreSubsequence(query, model.id);
  const nameScore = model.name ? scoreSubsequence(query, model.name) : -Infinity;

  // Reward ID match more than Name match
  const weightedId = idScore === -Infinity ? -Infinity : idScore * 2;
  const weightedName = nameScore === -Infinity ? -Infinity : nameScore;

  if (weightedId === -Infinity && weightedName === -Infinity) {
    return null;
  }

  const useId = weightedId >= weightedName;
  return {
    score: useId ? weightedId : weightedName,
    tier: matchTier(query, useId ? model.id : model.name!),
  };
}

export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return models;
  }

  return models.filter((model) => rankModelMatch(model, trimmed) !== null);
}
