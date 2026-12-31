import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isExternalAgentEntry, type ModelSelection } from '../../config/settings/model-selection.js';
import { parseFavoriteEntry } from '../../model/models/model-favorites.js';

// Keep the routing preference outside the assistant's writable project and its prompt.
function fileFor(desk: string) {
  return path.join(path.dirname(desk), 'assistant-model');
}
export const modelName = (choice: ModelSelection) => choice.provider + '/' + choice.model;
export function parseChoice(value: string): ModelSelection | undefined {
  const entry = parseFavoriteEntry(value);
  if (!entry || value.length > 512 || !/^[\w.-]+\/[\w./:@+-]+$/.test(value) || isExternalAgentEntry(entry)) return;
  return { provider: entry.provider, model: entry.modelId };
}

export function assistantModel(desk: string, override = process.env.TERM2_ASSISTANT_MODEL): ModelSelection | undefined {
  if (override) {
    const parsed = parseChoice(override);
    if (!parsed) throw new Error('Expected TERM2_ASSISTANT_MODEL to name a native provider/model.');
    return parsed;
  }
  const file = fileFor(desk);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.size <= 1024) {
    const parsed = parseChoice(fs.readFileSync(file, 'utf8').trim());
    if (parsed) return parsed;
  }
  throw new Error('Cannot read the saved assistant model. Check ' + file + '.');
}

export function saveAssistantModel(desk: string, model: ModelSelection, previous?: ModelSelection) {
  const file = fileFor(desk);
  const name = modelName(model);
  if (!parseChoice(name)) throw new Error('Invalid assistant model.');
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, name + '\n', { mode: 0o600, flag: 'wx' });
  try {
    if (!previous) fs.linkSync(tmp, file);
    else {
      const current = assistantModel(desk);
      if (!current || modelName(current) !== modelName(previous))
        throw new Error('The assistant model changed during setup. Please try again.');
      fs.renameSync(tmp, file);
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}
