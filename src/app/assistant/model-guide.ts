import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildEnvOverrides } from '../../config/settings/settings-env.js';
import { decodeStoredCustomProviderConfigs } from '../../config/settings/custom-provider-normalization.js';
import { getModelPricing } from '../../model/cost/pricing.js';
import { isSubscriptionProvider } from '../../model/cost/subscription-providers.js';
import { createSettingsService } from '../settings/settings.js';
import { assistantModel, modelName, parseChoice } from './model-choice.js';
import type { ModelSelection } from '../../config/settings/model-selection.js';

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

export function billingLabel(settings: ReturnType<typeof assistantSettings>, { provider, model }: ModelSelection) {
  const custom = decodeStoredCustomProviderConfigs(settings.getDynamic('providers')).some(
    (item) => item.id === provider,
  );
  if (!custom) {
    if (isSubscriptionProvider(provider)) return 'subscription allowance';
    const rate = getModelPricing(provider, model, 'standard');
    if (rate.found && !rate.pricedFromProvider)
      return `PAYG estimate per million tokens, USD ${rate.price.inputPerMTok} input and ${rate.price.outputPerMTok} output`;
  }
  return 'billing unknown';
}

// Only project model identifiers. Account data, custom endpoints and conversations stay out of the desk.
export function refreshGuide(desk: string): string {
  const settings = assistantSettings();
  const lines = [header, '', 'Local defaults and routing. A resumed conversation can use a different model.'];
  const models = new Set<string>();
  const choice = assistantModel(desk);
  if (choice) {
    lines.push('Assistant model: ' + modelName(choice));
    models.add(modelName(choice));
  }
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
  lines.push(
    '',
    'Standard catalog estimates in USD per million tokens. Check quotas, plan fees and overages separately.',
  );
  for (const id of models) {
    const model = parseChoice(id);
    lines.push(id + ': ' + (model ? billingLabel(settings, model) : 'external agent'));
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
