/**
 * Registry for web search providers.
 * Follows the same pattern as the LLM provider registry.
 */

import type { WebSearchProvider } from './types.js';
import type { ISettingsService } from '../../../shared/service-interfaces.js';

export interface WebSearchRegistry {
  registerWebSearchProvider(provider: WebSearchProvider, options?: { isDefault?: boolean }): void;
  getWebSearchProvider(id: string): WebSearchProvider | undefined;
  getDefaultWebSearchProvider(): WebSearchProvider | undefined;
  getAllWebSearchProviders(): WebSearchProvider[];
  getConfiguredWebSearchProvider(deps: { settingsService: ISettingsService }): WebSearchProvider | undefined;
  clearWebSearchProviders(): void;
}

const builtinProviders = new Map<string, WebSearchProvider>();
let builtinDefaultProviderId: string | null = null;

export function createWebSearchRegistry(): WebSearchRegistry {
  const providers = new Map(builtinProviders);
  let defaultProviderId = builtinDefaultProviderId;
  const registry: WebSearchRegistry = {
    registerWebSearchProvider(provider, options) {
      if (providers.has(provider.id)) {
        throw new Error(`Web search provider '${provider.id}' is already registered`);
      }
      providers.set(provider.id, provider);
      if (options?.isDefault || !defaultProviderId) defaultProviderId = provider.id;
    },
    getWebSearchProvider: (id) => providers.get(id),
    getDefaultWebSearchProvider: () => (defaultProviderId ? providers.get(defaultProviderId) : undefined),
    getAllWebSearchProviders: () => Array.from(providers.values()),
    getConfiguredWebSearchProvider: (deps) => {
      const providerId = deps.settingsService.get('webSearch.provider');
      const source = deps.settingsService.getSource?.('webSearch.provider');
      const isExplicitProvider = Boolean(providerId) && source !== 'default';
      if (isExplicitProvider && providerId) {
        const provider = providers.get(providerId);
        if (provider) return provider;
      }
      for (const provider of providers.values()) {
        const hasExplicit = provider.hasExplicitConfig ? provider.hasExplicitConfig(deps) : provider.isConfigured(deps);
        if (hasExplicit) return provider;
      }
      return defaultProviderId ? providers.get(defaultProviderId) : undefined;
    },
    clearWebSearchProviders: () => {
      providers.clear();
      defaultProviderId = null;
    },
  };
  return registry;
}

const defaultWebSearchRegistry = createWebSearchRegistry();

/**
 * Register a web search provider
 */
export function registerWebSearchProvider(
  provider: WebSearchProvider,
  options?: { isDefault?: boolean; builtin?: boolean },
): void {
  if (options?.builtin) {
    builtinProviders.set(provider.id, provider);
    if (options.isDefault || !builtinDefaultProviderId) builtinDefaultProviderId = provider.id;
  }
  defaultWebSearchRegistry.registerWebSearchProvider(provider, options);
}

/**
 * Get the configured provider based on settings, preferring any provider with explicit
 * credentials/config when no provider is explicitly selected, and falling back to default.
 */
export function getConfiguredWebSearchProvider(deps: {
  settingsService: ISettingsService;
}): WebSearchProvider | undefined {
  return defaultWebSearchRegistry.getConfiguredWebSearchProvider(deps);
}
