/**
 * Types for web search providers.
 * All web search providers must implement the WebSearchProvider interface.
 */

import type { ISettingsService, ILoggingService } from '../../../shared/service-interfaces.js';

/**
 * Result from a single web search result item
 */
export interface WebSearchResult {
  title: string;
  url: string;
  content: string; // Snippet or extracted content
  score?: number; // Relevance score if available
  publishedDate?: string;
}

/**
 * Response from a web search query
 */
export interface WebSearchResponse {
  query: string;
  results: WebSearchResult[];
  answerBox?: string; // Direct answer if available (Tavily returns this)
}

/** Optional provider-specific controls carried by the shared search tool. */
export interface WebSearchOptions {
  signal?: AbortSignal;
  site?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  topic?: 'general' | 'news' | 'finance';
  days?: number;
  maxResults?: number;
  engines?: string;
  language?: string;
  timeRange?: 'day' | 'week' | 'month' | 'year';
}

/**
 * Dependencies passed to web search providers
 */
export interface WebSearchDeps {
  settingsService: ISettingsService;
  loggingService: ILoggingService;
}

/**
 * Interface that all web search providers must implement
 */
export interface WebSearchProvider {
  /** Unique identifier for the provider (e.g., 'tavily', 'serper') */
  id: string;

  /** Human-readable label for display */
  label: string;

  /**
   * Execute a web search query
   * @param query - The search query string
   * @param deps - Dependencies (settings service, logging service)
   * @returns Promise resolving to search results
   */
  search: (query: string, deps: WebSearchDeps, options?: WebSearchOptions) => Promise<WebSearchResponse>;

  /**
   * Check if the provider can execute searches (has credentials, base URL, or zero-config support)
   */
  isConfigured: (deps: { settingsService: ISettingsService }) => boolean;

  /**
   * True when the user explicitly configured credentials or an endpoint for this provider.
   * When `webSearch.provider` is not explicitly set, providers with explicit config take
   * precedence over the zero-config default. Defaults to `isConfigured`.
   */
  hasExplicitConfig?: (deps: { settingsService: ISettingsService }) => boolean;

  /** Settings keys that are sensitive (API keys) */
  sensitiveSettingKeys?: string[];
}
