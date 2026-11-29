import { resolveProviderId } from '../../config/settings/custom-provider-normalization.js';
import { clearModelCache } from '../../model/model-service.js';
import { getProvider, unregisterProvider } from '../../model/providers/registry.js';

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortObjectKeys(record[key])]),
    );
  }
  return value;
}

/** Invalidate only the custom providers whose effective configuration changed. */
export function reconcileChangedProviderModels(previous: unknown, next: unknown, retireRemoved = false): void {
  const indexById = (list: unknown): Map<string, unknown> => {
    const byId = new Map<string, unknown>();
    if (!Array.isArray(list)) return byId;
    for (const entry of list) {
      const id = resolveProviderId(entry);
      if (id) byId.set(id, entry);
    }
    return byId;
  };
  const before = indexById(previous);
  const after = indexById(next);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (retireRemoved && !after.has(id) && getProvider(id)?.isRuntimeDefined) unregisterProvider(id);
    if (JSON.stringify(sortObjectKeys(before.get(id))) !== JSON.stringify(sortObjectKeys(after.get(id)))) {
      clearModelCache(id);
    }
  }
}
