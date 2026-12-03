/**
 * Exa web search provider implementation.
 * Uses Exa's REST API when an API key is configured, and falls back to Exa's
 * zero-config hosted MCP endpoint (https://mcp.exa.ai/mcp) when no key is set.
 *
 * API Documentation: https://docs.exa.ai/
 */

import { registerWebSearchProvider } from './registry.js';
import type {
  WebSearchProvider,
  WebSearchResponse,
  WebSearchResult,
  WebSearchDeps,
  WebSearchOptions,
} from './types.js';
import type { ISettingsService } from '../../../shared/service-interfaces.js';

interface ExaRawResult {
  title?: string;
  url?: string;
  score?: number;
  publishedDate?: string;
  text?: string;
  highlights?: string[];
  summary?: string;
}

interface ExaAPIResponse {
  results?: ExaRawResult[];
}

interface McpJsonRpcEnvelope {
  id?: string | number | null;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: ExaAPIResponse;
    isError?: boolean;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

const EXA_API_URL = 'https://api.exa.ai/search';
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa';
const MCP_REQUEST_ID = 1;

function mapExaResults(results: ExaRawResult[] | undefined): WebSearchResult[] {
  return (results || [])
    .filter((r): r is ExaRawResult & { url: string } => typeof r.url === 'string' && r.url.length > 0)
    .map((r) => {
      let content = '';
      if (Array.isArray(r.highlights) && r.highlights.length > 0) {
        content = r.highlights.join('\n...\n');
      } else if (r.summary) {
        content = r.summary;
      } else if (r.text) {
        content = r.text.substring(0, 1000);
      }

      return {
        title: r.title || r.url,
        url: r.url,
        content,
        score: r.score,
        publishedDate: r.publishedDate,
      };
    });
}

function parseMcpEnvelope(bodyText: string, contentType: string): McpJsonRpcEnvelope {
  const isSse = contentType.includes('text/event-stream') || /^(?:event|data):/m.test(bodyText);
  if (!isSse) {
    return JSON.parse(bodyText) as McpJsonRpcEnvelope;
  }

  let fallback: McpJsonRpcEnvelope | undefined;
  let dataLines: string[] = [];
  const flushEvent = (): McpJsonRpcEnvelope | undefined => {
    if (dataLines.length === 0) return undefined;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return undefined;
    try {
      const parsed = JSON.parse(payload) as McpJsonRpcEnvelope;
      if (parsed.id === MCP_REQUEST_ID) return parsed;
      if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed;
    } catch {
      // Ignore non-JSON SSE control frames.
    }
    return undefined;
  };

  for (const rawLine of bodyText.split(/\r?\n/)) {
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trimStart());
    } else if (rawLine.trim() === '') {
      const matched = flushEvent();
      if (matched) return matched;
    }
  }
  const matched = flushEvent();
  if (matched) return matched;
  if (fallback) return fallback;
  throw new Error('Exa MCP returned an empty or unreadable event stream.');
}

function parseExaTextSections(text: string): WebSearchResult[] {
  const blocks = text.split(/\n(?=Title:\s)/).filter((block) => block.trim().length > 0);
  const results: WebSearchResult[] = [];
  for (const block of blocks) {
    const titleMatch = /^Title:\s*(.+)$/m.exec(block);
    const urlMatch = /^URL:\s*(\S+)$/m.exec(block);
    if (!urlMatch) continue;
    const publishedMatch = /^Published Date:\s*(.+)$/m.exec(block);
    const textMatch = /^Text:\s*([\s\S]*)$/m.exec(block);
    results.push({
      title: titleMatch?.[1]?.trim() || urlMatch[1]!,
      url: urlMatch[1]!.trim(),
      content: (textMatch?.[1]?.trim() || '').substring(0, 1000),
      publishedDate: publishedMatch?.[1]?.trim(),
    });
  }
  return results;
}

async function searchExaRest(
  query: string,
  apiKey: string,
  deps: WebSearchDeps,
  options: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const { loggingService } = deps;
  loggingService.debug('Executing Exa web search', { query, mode: 'rest' });

  const response = await fetch(EXA_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({
      query,
      ...(options.maxResults && { numResults: options.maxResults }),
      ...(options.includeDomains && { includeDomains: options.includeDomains }),
      ...(options.excludeDomains && { excludeDomains: options.excludeDomains }),
      contents: {
        highlights: true,
      },
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    const errorText = await response.text();
    loggingService.error('Exa API error', {
      status: response.status,
      error: errorText,
    });
    throw new Error(`Exa API error (${response.status}): ${errorText}`);
  }

  const data = (await response.json()) as ExaAPIResponse;
  const results = mapExaResults(data.results);

  loggingService.debug('Exa search completed', {
    mode: 'rest',
    resultCount: results.length,
  });

  return { query, results };
}

async function searchExaMcp(
  query: string,
  deps: WebSearchDeps,
  options: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const { loggingService } = deps;
  loggingService.debug('Executing Exa web search', { query, mode: 'mcp' });

  const response = await fetch(EXA_MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: MCP_REQUEST_ID,
      method: 'tools/call',
      params: {
        name: 'web_search_advanced_exa',
        arguments: {
          query,
          ...(options.maxResults && { numResults: options.maxResults }),
          ...(options.includeDomains && { includeDomains: options.includeDomains }),
          ...(options.excludeDomains && { excludeDomains: options.excludeDomains }),
          enableHighlights: true,
        },
      },
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    const errorText = await response.text();
    loggingService.error('Exa MCP error', {
      status: response.status,
      error: errorText,
    });
    if (response.status === 429) {
      throw new Error(
        `Exa MCP rate limit exceeded (429). Configure EXA_API_KEY or webSearch.exa.apiKey for higher limits. ${errorText}`.trim(),
      );
    }
    throw new Error(`Exa MCP error (${response.status}): ${errorText}`);
  }

  const bodyText = await response.text();
  const contentType = response.headers.get('content-type') || '';
  const envelope = parseMcpEnvelope(bodyText, contentType);

  if (envelope.error) {
    throw new Error(`Exa MCP error (${envelope.error.code ?? 'rpc'}): ${envelope.error.message ?? 'Unknown error'}`);
  }

  const mcpResult = envelope.result;
  const textPayload = (mcpResult?.content || [])
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n')
    .trim();

  if (mcpResult?.isError) {
    throw new Error(`Exa MCP error: ${textPayload || 'Unknown tool error'}`);
  }

  let results: WebSearchResult[];
  if (mcpResult?.structuredContent && Array.isArray(mcpResult.structuredContent.results)) {
    results = mapExaResults(mcpResult.structuredContent.results);
  } else {
    let parsedJson: ExaAPIResponse | undefined;
    if (textPayload) {
      try {
        const candidate = JSON.parse(textPayload) as ExaAPIResponse;
        if (candidate && Array.isArray(candidate.results)) parsedJson = candidate;
      } catch {
        // Not JSON; fall through to section parser.
      }
    }
    results = parsedJson ? mapExaResults(parsedJson.results) : parseExaTextSections(textPayload);
  }

  loggingService.debug('Exa search completed', {
    mode: 'mcp',
    resultCount: results.length,
  });

  return { query, results };
}

async function searchExa(
  query: string,
  deps: WebSearchDeps,
  options: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const apiKey = deps.settingsService.get('webSearch.exa.apiKey')?.trim();
  if (apiKey) {
    return searchExaRest(query, apiKey, deps, options);
  }
  return searchExaMcp(query, deps, options);
}

function isConfigured(): boolean {
  return true;
}

function hasExplicitConfig(deps: { settingsService: ISettingsService }): boolean {
  const apiKey = deps.settingsService.get('webSearch.exa.apiKey')?.trim();
  return Boolean(apiKey);
}

// Create the Exa provider definition
const exaProvider: WebSearchProvider = {
  id: 'exa',
  label: 'Exa',
  search: searchExa,
  isConfigured,
  hasExplicitConfig,
  sensitiveSettingKeys: ['webSearch.exa.apiKey'],
};

// Register the Exa provider as the zero-config default
registerWebSearchProvider(exaProvider, { isDefault: true, builtin: true });

// Export for testing purposes
export { exaProvider, isConfigured as isExaConfigured };
