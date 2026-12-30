import { homedir } from 'node:os';
import path from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { prepareIntroduction } from './introduction.js';
import type { ModelSelection } from '../../config/settings/model-selection.js';
import { assistantModel, modelName, saveAssistantModel } from './model-choice.js';
import { chooseAssistantModel } from './choose-model.js';
import { readWorkContext, saveWorkContext } from './work-context.js';

const display = (folder: string) =>
  folder.startsWith(homedir() + path.sep) ? '~' + folder.slice(homedir().length) : folder;

async function catchUp(
  desk: string,
  ask: (label: string) => Promise<string>,
  signal: AbortSignal,
  model?: ModelSelection,
) {
  if (!model) return;
  const intro = await prepareIntroduction(desk, model).catch(() => undefined);
  signal.throwIfAborted();
  if (!intro) return;
  console.log('I can catch up from your recent Term2 titles, project names, Git branches and commit subjects.');
  console.log(
    'Titles can quote your messages. Type “preview” to see what I’d send to ' + intro.label + ' in one request.',
  );
  let answer = await ask('Want me to take a look? [y/N] ');
  while (answer.toLowerCase() === 'preview') {
    console.log(intro.preview());
    answer = await ask('Send this activity? [y/N] ');
  }
  if (!/^y(es)?$/i.test(answer)) return;
  console.log('Catching up…');
  try {
    return await intro.introduce(signal);
  } catch {
    signal.throwIfAborted();
    console.log('I couldn’t make sense of that activity this time. We can start with your own words.');
    return undefined;
  }
}

/** Own stdin before the terminal probe. The introduction cannot use tools or grant access. */
export async function onboard(desk: string, explicit: boolean): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY) {
    if (explicit) throw new Error('Run term2 --assistant --onboard in an interactive terminal.');
    return true;
  }
  let previous;
  try {
    previous = readWorkContext(desk);
  } catch (error) {
    if (explicit) throw error;
    console.error('Couldn’t load your work details. Run term2 --assistant --onboard to check them.');
    return true;
  }
  const prior = assistantModel(desk);
  const model = process.env.TERM2_ASSISTANT_MODEL || (prior && !explicit) ? prior : await chooseAssistantModel(prior);
  if (model === null) return false;
  const remember = () => {
    if (model && (!prior || modelName(prior) !== modelName(model))) saveAssistantModel(desk, model, prior);
    return true;
  };
  if (previous && !explicit) return remember();
  const lines = createInterface({ input: stdin, output: stdout });
  const cancel = new AbortController();
  lines.on('SIGINT', () => cancel.abort());
  lines.on('close', () => cancel.abort());
  const ask = async (label: string) => (await lines.question(label, { signal: cancel.signal })).trim();
  try {
    console.log(
      previous ? '\nLet’s update what I know about your work.' : '\nHi! I can help you keep track of your projects.',
    );
    if (previous?.focus) console.log('Last time you said “' + previous.focus + '”');
    const inferred = await catchUp(desk, ask, cancel.signal, model);
    cancel.signal.throwIfAborted();
    const folders = previous?.folders ?? [];
    const paths = [...new Set([...folders, ...(inferred?.folders ?? [])])];
    console.log(
      '\nIf you reply, I’ll remember this for our terminal and Connect chats.' +
        (paths.length ? ' That includes these folders.' : ''),
    );
    if (paths.length) console.log(paths.map(display).join(', '));
    console.log(
      previous
        ? 'Enter keeps your existing details. Type - to clear them.'
        : 'Press Enter to skip. You can tell me as we go.',
    );
    console.log(
      '\n' + (inferred?.opening ?? 'What would you like my help with? Include a project or folder if it helps.'),
    );
    let focus = await ask('› ');
    while (/[\p{Cc}\p{Cf}]/u.test(focus) || focus.length > 500)
      focus = await ask('Try one line of up to 500 characters. ');
    cancel.signal.throwIfAborted();
    if (!focus && previous) return remember();
    const answers = focus && focus !== '-' ? { focus, folders, inferred } : { focus: '', folders: [] };
    saveWorkContext(desk, answers, previous);
    if (answers.focus) console.log('Got it. You can update this anytime with term2 --assistant --onboard.');
    return remember();
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    console.log('\nCancelled. Your answers were not saved.');
    return false;
  } finally {
    lines.close();
  }
}
