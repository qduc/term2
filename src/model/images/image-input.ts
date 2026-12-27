import { createHash } from 'node:crypto';
import { decodeStoredCustomProviderConfigs } from '../../config/settings/custom-provider-normalization.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';

// The same provider ID can point at a different server after a settings or
// environment change. Do not persist URLs (they can contain credentials).
export function catalogEndpoint(settings: ISettingsService, provider: string): string {
  let url: string | undefined;
  let type: string | undefined;
  switch (provider) {
    case 'openai':
      url = process.env.OPENAI_BASE_URL;
      break;
    case 'openrouter':
      url = settings.get('agent.openrouter.baseUrl');
      break;
    case 'grok':
      url = process.env.GROK_BASE_URL;
      break;
    case 'codex':
      url = process.env.CODEX_BASE_URL;
      break;
    default: {
      const entry = decodeStoredCustomProviderConfigs(settings.getDynamic('providers')).find(
        (item) => item.id === provider,
      );
      url = entry?.baseUrl;
      type = entry?.type;
    }
  }
  return createHash('sha256')
    .update(JSON.stringify([provider, type, url?.replace(/\/+$/, '')]))
    .digest('hex');
}

// A rejection only applies while the same override is in effect. In particular,
// adding an explicit true lets a user retry after an in-place backend upgrade.
const rejected = new Map<string, boolean | undefined>();

export function rememberUnsupportedImageInput(settings: ISettingsService, provider: string, model: string): void {
  rejected.set(
    catalogEndpoint(settings, provider) + model,
    settings.get('agent.imageInputOverrides')?.[provider + '/' + model],
  );
}

export function imageInputPolicy(settings: ISettingsService, provider: string, endpoint: string) {
  const overrides = settings.get('agent.imageInputOverrides');
  return (model: string, reported?: boolean): boolean | undefined => {
    const override = overrides?.[provider + '/' + model];
    const key = endpoint + model;
    if (rejected.has(key)) {
      if (rejected.get(key) === override) return false;
      rejected.delete(key);
    }
    return override ?? reported;
  };
}
