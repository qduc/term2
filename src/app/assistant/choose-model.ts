import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { ModelSelection } from '../../config/settings/model-selection.js';
import { getFavoriteModelInfos } from '../../model/models/model-favorites.js';
import { isSubscriptionProvider } from '../../model/cost/subscription-providers.js';
import { hasProviderCredentials, isProviderDisabled } from '../../model/provider-credentials.js';
import { getProviderIds } from '../../model/providers/index.js';
import { assistantSettings, billingLabel } from './model-guide.js';
import { assistantModel, modelName, parseChoice, saveAssistantModel } from './model-choice.js';

type Settings = ReturnType<typeof assistantSettings>;
function available(settings: Settings, model: ModelSelection) {
  return (
    !!parseChoice(modelName(model)) &&
    getProviderIds().includes(model.provider) &&
    !isProviderDisabled(settings, model.provider) &&
    hasProviderCredentials(settings, model.provider)
  );
}

function recommendations(settings: Settings) {
  const choices = new Map<string, { model: ModelSelection; reason: string }>();
  const offer = (model: ModelSelection, reason: string) => {
    if (!choices.has(modelName(model)) && available(settings, model)) {
      choices.set(modelName(model), { model: { provider: model.provider, model: model.model }, reason });
    }
  };
  for (const model of settings.get('agent.smartModel') ?? []) offer(model, 'you use it for difficult tasks');
  for (const { provider, id } of getFavoriteModelInfos(settings))
    offer({ provider, model: id }, 'it’s one of your favorites');
  for (const model of settings.get('agent.balancedModel') ?? []) offer(model, 'you use it for everyday tasks');
  if (settings.getSource('agent.modelSelection') !== 'default')
    offer(settings.get('agent.modelSelection'), 'it’s your Term2 default');
  return [...choices.values()];
}

/** Release readline before mounting the existing search picker or chat. */
async function ask() {
  const lines = createInterface({ input: stdin, output: stdout });
  const cancel = new AbortController();
  lines.on('SIGINT', () => cancel.abort());
  lines.on('close', () => cancel.abort());
  try {
    return (
      await lines.question('Press Enter to use it, or type a model name to search. › ', { signal: cancel.signal })
    ).trim();
  } catch (error) {
    if (cancel.signal.aborted) return null;
    throw error;
  } finally {
    lines.close();
  }
}

export async function configureAssistantModel(desk: string, explicit: boolean): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY) {
    if (explicit) throw new Error('Run term2 --assistant --onboard in an interactive terminal.');
    return true;
  }
  const prior = assistantModel(desk);
  if (process.env.TERM2_ASSISTANT_MODEL || (prior && !explicit)) return true;
  const model = await chooseAssistantModel(prior);
  if (model === null) return false;
  if (model && (!prior || modelName(prior) !== modelName(model))) saveAssistantModel(desk, model, prior);
  return true;
}

async function chooseAssistantModel(previous?: ModelSelection): Promise<ModelSelection | null | undefined> {
  const settings = assistantSettings();
  const choices = recommendations(settings);
  const current = previous && available(settings, previous) ? previous : undefined;
  const suggested = choices.find((c) => isSubscriptionProvider(c.model.provider)) ?? choices[0];
  if (previous && !current) console.log('I can’t use ' + modelName(previous) + ' with your current provider settings.');
  const proposed = current ?? suggested?.model;
  if (!proposed && !previous) return undefined; // Keep native first-run setup for a new installation.
  let query = '';
  if (proposed) {
    console.log(
      current
        ? '\nYour assistant uses ' + modelName(current) + '.'
        : '\nI’d suggest ' + modelName(proposed) + ' for your assistant because ' + suggested.reason + '.',
    );
    const billing = billingLabel(settings, proposed);
    console.log(
      (billing === 'subscription allowance'
        ? 'This uses your subscription allowance'
        : billing === 'billing unknown'
        ? 'I can’t verify what this provider charges'
        : billing) + '. Your regular Term2 model stays the same.',
    );
    const answer = await ask();
    if (answer === null) return null;
    if (!answer || /^y(es)?$/i.test(answer) || answer === modelName(proposed)) return proposed;
    query = /^(?:browse|no|n)$/i.test(answer) ? '' : answer;
  }
  const { runModelPickerHost } = await import('../picker/model-picker-host.js');
  const scoped = parseChoice(query);
  const scope = scoped && getProviderIds().includes(scoped.provider) ? scoped : undefined;
  const picked = await runModelPickerHost({
    settingsService: settings,
    loggingService: settings.getLoggingService(),
    initialQuery: scope?.model ?? query,
    initialProvider: scope?.provider,
    lockProvider: scope?.provider,
    bannerLines: ['Choose the model for your assistant in Terminal and Connect.'],
  });
  if (picked.status !== 'selected') return null;
  const model = { provider: picked.selection.provider, model: picked.selection.modelId };
  if (!available(settings, model))
    throw new Error('Connect that provider in Term2 first, then run term2 --assistant --onboard.');
  console.log('Assistant · ' + modelName(model) + ' · ' + billingLabel(settings, model));
  return model;
}
