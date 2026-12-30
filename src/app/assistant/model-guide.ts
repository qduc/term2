import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildEnvOverrides } from '../../config/settings/settings-env.js';
import { decodeStoredCustomProviderConfigs } from '../../config/settings/custom-provider-normalization.js';
import { getModelPricing } from '../../model/cost/pricing.js';
import { isSubscriptionProvider } from '../../model/cost/subscription-providers.js';
import { createSettingsService } from '../settings/settings.js';

const header = '# Term2 model guide (generated)';

function modelId(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(modelId);
  if (value && typeof value === 'object' && 'provider' in value && 'model' in value) {
    value = String(value.provider) + '/' + String(value.model);
  }
  return typeof value === 'string' && /^[\w.-]+\/[\w./:@+-]+$/.test(value) ? [value] : [];
}

export function assistantSettings() {
  return createSettingsService({
    settingsDir: process.env.TERM2_SETTINGS_DIR?.trim() || undefined,
    env: buildEnvOverrides(),
    startupWrites: false,
  });
}

// Only project model identifiers. Account data, custom endpoints and conversations stay out of the desk.
export function refreshGuide(desk: string): string {
  const settings = assistantSettings();
  const lines = [header, '', 'Local defaults and routing. A resumed conversation can use a different model.'];
  const models = new Set<string>();
  for (const key of [
    'modelSelection',
    'favoriteModels',
    'smartModel',
    'balancedModel',
    'cheapModel',
    'choreModel',
    'mentorPool',
  ]) {
    const ids = modelId(settings.getDynamic('agent.' + key));
    if (ids.length) lines.push(key + ': ' + ids.join(', '));
    ids.forEach((id) => models.add(id));
  }
  const custom = new Set(decodeStoredCustomProviderConfigs(settings.getDynamic('providers')).map((item) => item.id));
  lines.push(
    '',
    'Standard catalog estimates in USD per million tokens. Check quotas, plan fees and overages separately.',
  );
  for (const id of models) {
    const [provider, ...model] = id.split('/');
    let billing = 'billing unknown';
    if (!custom.has(provider)) {
      const rate = getModelPricing(provider, model.join('/'), 'standard');
      if (isSubscriptionProvider(provider)) billing = 'subscription allowance';
      else if (rate.found && !rate.pricedFromProvider)
        billing = `PAYG reference, input ${rate.price.inputPerMTok}, output ${rate.price.outputPerMTok}`;
    }
    lines.push(id + ': ' + billing);
  }
  const text = lines.join('\n') + '\n';
  const file = path.join(desk, 'MODELS.md');
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular MODELS.md file');
    const previous = fs.readFileSync(file, 'utf8');
    if (previous === text || !previous.startsWith(header + '\n')) return text;
  }
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  return text;
}
