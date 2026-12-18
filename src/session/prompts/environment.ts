import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import type { ExecutionContext } from '../../tools/execution-context.js';
import { getProjectTreeForPrompt } from '../../shared/utils/project-tree.js';
import { getProjectChecksLine } from './project-checks.js';

/** Target-aware environment text; never assert the controller OS for an SSH target. */
export function getEnvInfo(settingsService: ISettingsService, executionContext?: ExecutionContext): string {
  const isRemote = !!executionContext?.isRemote();
  const shellPath = isRemote ? undefined : settingsService.get('app.shellPath') || 'unknown';
  const cwd = executionContext?.getCwd() || process.cwd();
  const osType = isRemote ? undefined : os.type();
  const osRelease = isRemote ? undefined : os.release();
  const osPlatform = isRemote ? undefined : os.platform();
  const now = new Date().toISOString().slice(0, 10);
  const home = isRemote ? '' : `; home (\`~\`): ${os.homedir()}`;
  const hostLine = isRemote
    ? "Host: remote via SSH — OS/shell are the remote machine's, not this controller's, and are unknown here; use commands (e.g. `uname -a`) if you need them"
    : `OS: ${osType} ${osRelease} (${osPlatform}); shell: ${shellPath}`;
  // The tree replaces the listing a model would otherwise spend its first response on.
  const topLevel = !isRemote ? `${getProjectTreeForPrompt(cwd)}` : '';
  // The declared check commands replace the manifest read a model would otherwise spend a response on.
  const checks = !isRemote ? getProjectChecksLine(cwd) : '';
  // Each following prompt section opens with its own blank line.
  return `${hostLine}; cwd (you're already here, don't \`cd\` to it): ${cwd}${home}; date: ${now}${
    topLevel ? `\n${topLevel.trimEnd()}` : ''
  }${checks ? `\n${checks}` : ''}`;
}

/** The instruction file a directory carries: AGENTS.md, else CLAUDE.md, which many repositories use instead. */
function instructionFileIn(dir: string): string | undefined {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // absent
    }
  }
  return undefined;
}

const MAX_PARENT_INSTRUCTION_FILES = 3;
const MAX_PARENT_INSTRUCTION_BYTES = 32 * 1024;

/**
 * Global instructions come first, then the parents' (outermost first), then the workspace's, as
 * other coding agents load them. A closing line names where term2 looked, so a model need not
 * search the filesystem to learn whether an instruction file exists. Unreadable files are optional.
 */
export function getAgentsInstructions(cwd: string): string {
  const globalAgentsPath = path.join(os.homedir(), '.agents', 'AGENTS.md');
  const parts: string[] = [];
  try {
    if (fs.existsSync(globalAgentsPath)) {
      const globalContents = fs.readFileSync(globalAgentsPath, 'utf-8').trim();
      if (globalContents) parts.push(`\n\nGlobal AGENTS.md contents (~/.agents/AGENTS.md):\n${globalContents}`);
    }
  } catch {
    // A missing global file must not hide the workspace's instructions.
  }

  const parents: string[] = [];
  for (let dir = path.dirname(cwd); ; dir = path.dirname(dir)) {
    const file = instructionFileIn(dir);
    if (file) parents.push(file);
    if (path.dirname(dir) === dir) break;
  }
  const included: string[] = [];
  const left: string[] = [];
  const parentBlocks: string[] = [];
  // The nearest parents are the most specific; they are shown outermost first.
  for (const file of parents) {
    let contents = '';
    try {
      if (included.length < MAX_PARENT_INSTRUCTION_FILES && fs.statSync(file).size <= MAX_PARENT_INSTRUCTION_BYTES) {
        contents = fs.readFileSync(file, 'utf-8').trim();
      }
    } catch {
      // An unreadable parent file is optional context.
    }
    if (contents) included.unshift(file);
    else left.push(file);
    if (contents) parentBlocks.unshift(`\n\n${file} contents (a parent directory of the workspace):\n${contents}`);
  }
  parts.push(...parentBlocks);

  const own = instructionFileIn(cwd);
  if (own?.endsWith('AGENTS.md')) {
    try {
      parts.push(`\n\nAGENTS.md contents:\n${fs.readFileSync(own, 'utf-8').trim()}`);
    } catch (e: any) {
      parts.push(`\n\nFailed to read AGENTS.md: ${e.message}`);
    }
  } else if (own) {
    try {
      const contents = fs.readFileSync(own, 'utf-8').trim();
      if (contents) parts.push(`\n\nCLAUDE.md contents (this workspace has no AGENTS.md):\n${contents}`);
    } catch {
      // An unreadable CLAUDE.md is optional context.
    }
  }

  const shown = [...included, ...(own ? [own] : [])];
  const found = shown.length
    ? `found and included above: ${shown.join(', ')}${
        left.length ? `; found but not included: ${left.join(', ')}` : ''
      }.`
    : left.length
    ? `found but not included: ${left.join(', ')}.`
    : 'there are none.';
  parts.push(
    `\n\nInstruction files: term2 looked for AGENTS.md and CLAUDE.md in the workspace and each parent directory; ${found} Subdirectories were not checked.`,
  );
  return parts.join('');
}
