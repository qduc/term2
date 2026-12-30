import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { prepareIntroduction } from './introduction.js';
import { assistantModel, modelName, saveAssistantModel } from './model-choice.js';
import { chooseAssistantModel } from './choose-model.js';
import { readWorkContext, saveWorkContext, type WorkContext } from './work-context.js';

const skip = /^(?:n|no(?:,? thanks)?|skip)?[.!]?$/i;
const accept = /^(?:y|yes(?:,? please)?|catch up)[.!]?$/i;

/** Share only the user's chosen signals. A bare launch hands the next reply to real chat. */
async function introduce(
  intro: Awaited<ReturnType<typeof prepareIntroduction>>,
  ask: (label: string) => Promise<string>,
  signal: AbortSignal,
  explicit: boolean,
  previous?: WorkContext,
): Promise<WorkContext | undefined> {
  const empty = { focus: '', folders: [] };
  const keep = previous ? undefined : empty;
  if (previous?.focus) console.log('\nLast time you said “' + previous.focus + '”');
  let inferred: WorkContext['inferred'];
  if (intro) {
    console.log('\nI found recent work in ' + intro.overview + '. Want me to pick up where you left off?');
    console.log(
      'I’d send project names, Term2 titles, branches and commit subjects to ' +
        intro.label +
        ' once. Titles can quote your messages.',
    );
    console.log('I’ll remember a short summary and matching folders for our terminal and Connect chats.');
    if (explicit) console.log('You can also type what to remember instead, or - to clear your details.');
    let answer = await ask('Type yes to catch up, preview to look first, or press Enter to skip. › ');
    while (!accept.test(answer) && !skip.test(answer)) {
      if (answer.toLowerCase() === 'preview') {
        console.log(intro.preview());
      } else if (explicit) {
        if (answer !== '-') console.log('I’ll save your words only. Nothing from your activity will be sent.');
        return editFocus(answer, previous, ask);
      } else {
        console.log('Nothing sent. Press Enter to go straight to chat.');
      }
      answer = await ask('Send this activity? Type yes or press Enter to skip. › ');
    }
    if (skip.test(answer)) {
      // Dismiss this batch without replacing the previous summary or asking again on reopen.
      if (!explicit && previous?.inferred)
        return { ...previous, inferred: { ...previous.inferred, activityKeys: intro.activityKeys } };
      return keep;
    }
    try {
      console.log('Catching up…');
      inferred = await intro.introduce(signal, explicit);
    } catch {
      signal.throwIfAborted();
      console.log('I couldn’t catch up this time. We can start with whatever you need.');
    }
  }
  if (!explicit) {
    if (!inferred) return keep;
    console.log('\n' + inferred.opening);
    return { ...(previous ?? empty), inferred };
  }
  console.log(previous ? 'Enter keeps your details. Type - to clear them.' : 'Enter skips this step.');
  console.log(inferred?.opening ?? 'What would you like me to remember about your work?');
  const answer = await ask('› ');
  if (!answer) return keep;
  const work = await editFocus(answer, previous, ask);
  return work?.focus && inferred ? { ...work, inferred } : work;
}

async function editFocus(answer: string, previous: WorkContext | undefined, ask: (label: string) => Promise<string>) {
  while (/[\p{Cc}\p{Cf}]/u.test(answer) || answer.length > 500)
    answer = await ask('Try one line of up to 500 characters. ');
  if (!answer) return previous ? undefined : { focus: '', folders: [] };
  return answer === '-' ? { focus: '', folders: [] } : { focus: answer, folders: previous?.folders ?? [] };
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
  if (previous && !explicit && !previous.inferred) return remember();
  const lines = createInterface({ input: stdin, output: stdout });
  const cancel = new AbortController();
  lines.on('SIGINT', () => cancel.abort());
  lines.on('close', () => cancel.abort());
  const ask = async (label: string) => (await lines.question(label, { signal: cancel.signal })).trim();
  try {
    const intro = model
      ? await prepareIntroduction(desk, model, explicit ? undefined : previous?.inferred?.activityKeys).catch(
          () => undefined,
        )
      : undefined;
    cancel.signal.throwIfAborted();
    if (!intro && !explicit && previous) return remember();
    const answers = await introduce(intro, ask, cancel.signal, explicit, previous);
    cancel.signal.throwIfAborted();
    if (answers) saveWorkContext(desk, answers, previous);
    return remember();
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    console.log('\nCancelled. Your answers were not saved.');
    return false;
  } finally {
    lines.close();
  }
}
