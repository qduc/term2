/**
 * Returns the model list carried by a models-listing response body, or null
 * when the body has no recognizable list: `data` for OpenAI-compatible and
 * Anthropic-compatible servers, `models` for Google. A null return lets
 * callers surface an error instead of silently mapping a gateway error body
 * (e.g. HTTP 200 with `{"code":500,"msg":"404 NOT_FOUND"}`) to an empty
 * model catalog.
 */
export function getModelListItems(providerType: string | undefined, body: any): any[] | null {
  if (providerType === 'google') {
    return Array.isArray(body?.models) ? body.models : null;
  }

  return Array.isArray(body?.data) ? body.data : null;
}

/**
 * A provider-reported context window is only usable as a positive token
 * count. Digit strings are accepted because a few gateways serialize large
 * limits that way; anything else (0 meaning "unknown" on some servers,
 * negatives, non-finite) is not a window.
 */
function parseReportedContextWindow(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/**
 * The context window a model-listing item itself reports, across the field
 * spellings providers actually send: OpenRouter and most gateways use
 * `context_length`/`context_window`, vLLM uses `max_model_len`, Anthropic's
 * Models API uses `max_input_tokens`, Google's uses `inputTokenLimit`, and
 * Codex's backend uses `context_window` (with `max_context_window` as the
 * looser bound). Output caps (`max_tokens`, `outputTokenLimit`) are
 * deliberately absent: they are not the context window. First valid field
 * wins; a gateway that knows its own limit outranks our vendored catalog.
 */
export function reportedContextWindow(item: unknown): number | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const record = item as Record<string, unknown>;
  for (const field of [
    'context_length',
    'context_window',
    'max_context_length',
    'max_model_len',
    'max_input_tokens',
    'inputTokenLimit',
    'contextLength',
    'maxContextLength',
  ]) {
    const value = parseReportedContextWindow(record[field]);
    if (value !== undefined) return value;
  }
  const topProvider = record.top_provider as Record<string, unknown> | undefined;
  const topProviderWindow = parseReportedContextWindow(topProvider?.context_length);
  if (topProviderWindow !== undefined) return topProviderWindow;
  const meta = record.meta as Record<string, unknown> | undefined;
  const metaWindow = parseReportedContextWindow(meta?.n_ctx) ?? parseReportedContextWindow(meta?.context_length);
  if (metaWindow !== undefined) return metaWindow;
  const limit = record.limit as Record<string, unknown> | undefined;
  const limitWindow = parseReportedContextWindow(limit?.context);
  if (limitWindow !== undefined) return limitWindow;
  return parseReportedContextWindow(record.max_context_window);
}

/** Only an explicit input list is evidence. A missing or malformed claim remains unknown. */
export function reportedImageInput(item: unknown): { imageInput?: boolean } {
  if (!item || typeof item !== 'object') return {};
  const record = item as Record<string, unknown>;
  const architecture = record.architecture as Record<string, unknown> | undefined;
  for (const inputs of [architecture?.input_modalities, record.input_modalities, record.inputModalities]) {
    if (Array.isArray(inputs) && inputs.length && inputs.every((value) => typeof value === 'string' && value.trim())) {
      return { imageInput: inputs.some((value) => value.trim().toLowerCase() === 'image') };
    }
  }
  return {};
}

export function mapModelListItem(
  providerType: string | undefined,
  item: any,
): { id: string; name?: string; contextWindow?: number; imageInput?: boolean } | null {
  const contextWindow = reportedContextWindow(item);
  if (providerType === 'google') {
    const id = item?.baseModelId || String(item?.name || '').replace(/^models\//, '');
    const name = item?.displayName || item?.description;
    return id
      ? { id, name, ...reportedImageInput(item), ...(contextWindow !== undefined ? { contextWindow } : {}) }
      : null;
  }

  const id = item?.id || item?.model || '';
  const name = item?.name || item?.display_name || item?.description;
  return id
    ? { id, name, ...reportedImageInput(item), ...(contextWindow !== undefined ? { contextWindow } : {}) }
    : null;
}
