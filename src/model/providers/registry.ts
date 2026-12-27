import type { ILoggingService, ISettingsService } from '../../shared/service-interfaces.js';
import type { ISessionContextService } from '../../shared/service-interfaces.js';
import type { ProviderRequestCapture } from './provider-request-capture.js';
import type { SessionAccountStore } from './oauth-session-account.js';
import type { ContextCompactionSessionState, StreamedModelTurn } from '../streamed-model-turn.js';
import type { ProviderRetryInfo } from './retrying-model.js';
import type { ReasoningEffort } from '../index.js';
import type { EffortUpdateScope } from '../effort-updates.js';

export interface ProviderDeps {
  settingsService: ISettingsService;
  loggingService: ILoggingService;
  sessionContextService?: ISessionContextService;
  /** Abort signal for provider discovery or model preparation. */
  signal?: AbortSignal;
  onRetry?: (info?: ProviderRetryInfo) => void;
  /** Instance-owned physical dispatch observer; never serialized. */
  onDispatched?: () => void;
  /** Per-client retry budget for direct streamed models. */
  retryAttempts?: number;
  /** Root-session-only observational seam. Omitted for all other clients. */
  requestCapture?: ProviderRequestCapture;
  /** Session-owned state for disabling unsupported server-side compaction. */
  contextCompactionSessionState?: ContextCompactionSessionState;
  /** Optional runtime-owned OAuth session account pins. */
  sessionAccountStore?: SessionAccountStore;
}

/** The real fetch contract used by provider model listing and token refresh. */
export type ProviderFetch = typeof fetch;

/**
 * Defines the interface for a provider in the registry.
 * Each provider specifies how to create runners, fetch models, and other provider-specific behaviors.
 */
export interface ProviderDefinition {
  /** Unique identifier for the provider (e.g., 'openai', 'openrouter') */
  id: string;

  /** Human-readable label for display (e.g., 'OpenAI', 'OpenRouter') */
  label: string;

  /** Application-owned one-turn model factory. */
  createStreamedModel?: (model: string, deps: ProviderDeps) => StreamedModelTurn | Promise<StreamedModelTurn>;

  /**
   * Function to fetch available models for this provider. `contextWindow`
   * is the window the provider's own listing reports for the model, when it
   * reports one; model-service prefers it over the vendored catalog.
   */
  fetchModels: (
    deps: ProviderDeps,
    fetchImpl?: ProviderFetch,
  ) => Promise<
    Array<{ id: string; name?: string; default_reasoning_level?: string; contextWindow?: number; imageInput?: boolean }>
  >;

  /** Fresh provider-owned defaults merged into application model settings. */
  defaultModelSettings?: () => Record<string, unknown>;

  /** Fallback reasoning effort owned by the provider adapter. */
  defaultReasoningLevel?: string;

  /** Apply catalog reasoning defaults when the user selects default effort. */
  useModelReasoningDefault?: boolean;

  /** Optional function to clear conversation state for this provider */
  clearConversations?: () => void;

  /** Settings keys that are sensitive and should not be persisted to disk */
  sensitiveSettingKeys?: string[];

  /**
   * Effort levels a model can switch to mid-conversation through an input item
   * that keeps the prompt cache (`model/effort-updates.ts`), given the user's
   * `agent.cachePreservingEffort` scope; undefined keeps today's top-level effort.
   */
  effortUpdateLevels?: (model: string, scope: EffortUpdateScope) => readonly ReasoningEffort[] | undefined;

  /** Optional provider capabilities */
  capabilities?: {
    supportsConversationChaining: boolean;
    /** Supports the OpenAI Responses API's server-side context_management parameter. */
    supportsContextCompaction?: boolean;
    supportsPromptCacheKey?: boolean;
    supportsFlexServiceTier?: boolean;
    /**
     * Where the prompt cache key belongs on the wire, which follows the
     * adapter rather than the provider name. `responses-extra-body` is read by
     * the OpenAI Responses adapter; the default Codex placement is read by the
     * Codex adapter. Routing this by provider id silently dropped the key for
     * any new provider on the Responses adapter.
     */
    promptCacheKeyPlacement?: 'responses-extra-body' | 'codex';
    usesStrictToolSchema?: boolean;
    nativePatchModelPrefixes?: readonly string[];
  };

  /**
   * True when this provider is defined at runtime (e.g. from settings.json).
   * Used to prevent accidental overrides of built-in providers.
   */
  isRuntimeDefined?: boolean;
}

/**
 * Global registry of providers.
 * Providers register themselves by calling registerProvider() on module load.
 */
export interface ProviderRegistry {
  registerProvider(definition: ProviderDefinition, options?: { allowOverride?: boolean }): void;
  upsertProvider(definition: ProviderDefinition): void;
  unregisterProvider(id: string): void;
  getProvider(id: string): ProviderDefinition | undefined;
  getAllProviders(): ProviderDefinition[];
  getProviderIds(): string[];
}

const builtinProviders = new Map<string, ProviderDefinition>();

export function createProviderRegistry(): ProviderRegistry {
  const providers = new Map(builtinProviders);
  const registry: ProviderRegistry = {
    registerProvider(definition, options) {
      const allowOverride = options?.allowOverride === true;
      if (providers.has(definition.id) && !allowOverride) {
        throw new Error(`Provider '${definition.id}' is already registered`);
      }
      providers.set(definition.id, definition);
    },
    upsertProvider(definition) {
      registry.registerProvider(definition, { allowOverride: true });
    },
    unregisterProvider(id) {
      providers.delete(id);
    },
    getProvider: (id) => providers.get(id),
    getAllProviders: () => Array.from(providers.values()),
    getProviderIds: () => Array.from(providers.keys()),
  };
  return registry;
}

const defaultProviderRegistry = createProviderRegistry();

/**
 * Register a provider definition.
 * Called by provider modules during initialization.
 */
export function registerProvider(
  definition: ProviderDefinition,
  options?: { allowOverride?: boolean; builtin?: boolean },
): void {
  if (options?.builtin) builtinProviders.set(definition.id, definition);
  defaultProviderRegistry.registerProvider(definition, options);
}

/**
 * Upsert a provider definition.
 *
 * Intended for runtime-defined providers (e.g. user-configured OpenAI-compatible providers).
 */
export function upsertProvider(definition: ProviderDefinition): void {
  defaultProviderRegistry.upsertProvider(definition);
}

/**
 * Remove a provider definition.
 *
 * Primarily useful for tests that register runtime providers and need to
 * restore global registry state.
 */
export function unregisterProvider(id: string): void {
  defaultProviderRegistry.unregisterProvider(id);
}

/**
 * Get a specific provider definition by ID.
 * Returns undefined if the provider is not registered.
 */
export function getProvider(id: string, registry?: ProviderRegistry): ProviderDefinition | undefined {
  return (registry ?? defaultProviderRegistry).getProvider(id);
}

/**
 * Get all registered provider definitions.
 */
export function getAllProviders(): ProviderDefinition[] {
  return defaultProviderRegistry.getAllProviders();
}

/**
 * Get all registered provider IDs.
 */
export function getProviderIds(): string[] {
  return defaultProviderRegistry.getProviderIds();
}
