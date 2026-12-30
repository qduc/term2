import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { resolveConversationsDirectory } from '../daemon/store-paths.js';
import { recentLocalFolders } from '../../session/session-start.js';
import { readWorkContext, saveWorkContext } from './work-context.js';

const unsafe = /[\p{Cc}\p{Cf}]/u;
const display = (folder: string) =>
  folder.startsWith(homedir() + path.sep) ? '~' + folder.slice(homedir().length) : folder;

/** Local suggestions only. Never walk the user's home or load prior message bodies. */
function suggestions(desk: string) {
  const choices = new Set<string>();
  function offer(folder: unknown) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || unsafe.test(folder) || folder.length > 1024) return;
    if (
      folder === homedir() ||
      folder === path.parse(folder).root ||
      folder === desk ||
      folder.startsWith(desk + path.sep)
    )
      return;
    if (fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) choices.add(folder);
  }
  let cwd = process.cwd();
  for (let dir = cwd; dir !== homedir() && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    if (
      fs.existsSync(path.join(git, 'HEAD')) ||
      (fs.existsSync(git) && fs.lstatSync(git, { throwIfNoEntry: false })?.isFile())
    ) {
      cwd = dir;
      break;
    }
  }
  offer(cwd);
  try {
    for (const folder of recentLocalFolders(resolveConversationsDirectory())) {
      if (choices.size >= 4) break;
      try {
        offer(folder);
      } catch {
        /* Ignore unreadable or removed workspaces. */
      }
    }
  } catch {
    /* Fresh installations have no conversation store. */
  }
  return [...choices];
}

function resolveFolders(answer: string, choices: string[]) {
  const folders = new Set<string>();
  const entries = /^\d+(?:\s+\d+)+$/.test(answer) ? answer.split(/\s+/) : answer.split(',');
  for (const token of entries) {
    const item = token.trim();
    if (!item || unsafe.test(item)) return;
    const selected = /^\d+$/.test(item) ? choices[Number(item) - 1] : item;
    if (!selected) return;
    try {
      const folder = fs.realpathSync(selected.startsWith('~/') ? path.join(homedir(), selected.slice(2)) : selected);
      if (unsafe.test(folder) || folder.length > 1024 || !fs.statSync(folder).isDirectory()) return;
      folders.add(folder);
    } catch {
      return;
    }
  }
  return folders.size <= 8 ? [...folders] : undefined;
}

/** Own stdin before the terminal probe. No provider calls, grants or Git operations here. */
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
  if (previous && !explicit) return true;
  const lines = createInterface({ input: stdin, output: stdout });
  const cancel = new AbortController();
  lines.on('SIGINT', () => cancel.abort());
  lines.on('close', () => cancel.abort());
  const ask = async (label: string) => (await lines.question(label, { signal: cancel.signal })).trim();
  try {
    console.log(previous ? '\nUpdate your assistant' : '\nHi! I can help you keep track of your projects.');
    console.log('I’ll save your answers locally and share them with your assistant model.');
    console.log(
      previous
        ? 'Enter keeps an answer. Type - to clear it.'
        : 'Press Enter to skip. You can come back with term2 --assistant --onboard.',
    );
    if (previous?.focus) console.log('\nCurrent focus  ' + previous.focus);
    let focus = await ask('\nWhat are you working on? ');
    while (unsafe.test(focus) || focus.length > 500) focus = await ask('Try one line of up to 500 characters. ');
    if (!previous && !focus) {
      saveWorkContext(desk, { focus: '', folders: [] }, undefined);
      console.log('Skipped. You can tell me as we go.');
      return true;
    }
    const choices = suggestions(desk);
    console.log('\nWhere can I find your work?');
    if (previous?.folders.length) console.log('Currently saved  ' + previous.folders.map(display).join(', '));
    if (choices.length) console.log('Your current folder and recent Term2 projects');
    choices.forEach((folder, i) => console.log('  ' + (i + 1) + '  ' + display(folder)));
    console.log('Saving a path doesn’t change files or grant access.');
    let folders;
    do {
      const answer = await ask(
        choices.length
          ? 'Numbers or paths, separated by commas (optional) › '
          : 'Folder paths, separated by commas (optional) › ',
      );
      folders = !answer ? previous?.folders ?? [] : answer === '-' ? [] : resolveFolders(answer, choices);
      if (!folders) console.log('Try up to eight existing folders, or press Enter to continue.');
    } while (!folders);
    saveWorkContext(desk, { focus: focus === '-' ? '' : focus || previous?.focus || '', folders }, previous);
    console.log('Saved. You can update this anytime with term2 --assistant --onboard.');
    if (!explicit) console.log('Use /model in chat to choose a different model.');
    return true;
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    console.log('\nCancelled. Your answers were not saved.');
    return false;
  } finally {
    lines.close();
  }
}
