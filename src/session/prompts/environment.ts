import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import type { ExecutionContext } from '../../tools/execution-context.js';
import { getProjectTreeForPrompt } from '../../shared/utils/project-tree.js';

/** Target-aware environment text; never assert the controller OS for an SSH target. */
export function getEnvInfo(
  settingsService: ISettingsService,
  executionContext?: ExecutionContext,
  now = promptDate(),
): string {
  const isRemote = !!executionContext?.isRemote();
  const shellPath = isRemote ? undefined : settingsService.get('app.shellPath') || 'unknown';
  const cwd = executionContext?.getCwd() || process.cwd();
  const osType = isRemote ? undefined : os.type();
  const osRelease = isRemote ? undefined : os.release();
  const osPlatform = isRemote ? undefined : os.platform();
  const home = isRemote ? '' : `; home (\`~\`): ${os.homedir()}`;
  const hostLine = isRemote
    ? "Host: remote via SSH — OS/shell are the remote machine's, not this controller's, and are unknown here; use commands (e.g. `uname -a`) if you need them"
    : `OS: ${osType} ${osRelease} (${osPlatform}); shell: ${shellPath}`;
  // The tree replaces the listing a model would otherwise spend its first response on.
  const topLevel = !executionContext?.isRemote() ? `${getProjectTreeForPrompt(cwd)}` : '';
  // Each following prompt section opens with its own blank line.
  return `${hostLine}; cwd (you're already here, don't \`cd\` to it): ${cwd}${home}; date: ${now}${
    topLevel ? `\n${topLevel.trimEnd()}` : ''
  }`;
}

export const promptDate = () => new Date().toISOString().slice(0, 10);

/** Read once for both initial rendering and later comparison. Missing is a
 * withdrawal; other failures leave a live session's last good value alone. */
export function agentsSources(cwd: string) {
  return (
    [
      ['Global AGENTS.md contents (~/.agents/AGENTS.md)', path.join(os.homedir(), '.agents', 'AGENTS.md')],
      ['AGENTS.md contents', path.join(cwd, 'AGENTS.md')],
    ] as const
  ).map(([name, file]) => {
    const read = () => {
      try {
        if (!fs.statSync(file).isFile()) return undefined;
        return fs.readFileSync(file, 'utf-8').trim();
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
      }
    };
    return { name, initial: read() ?? '', read };
  });
}

export function getAgentsInstructions(cwd: string, sources = agentsSources(cwd)): string {
  return sources.map(({ name, initial }) => (initial ? `\n\n${name}:\n${initial}` : '')).join('');
}
