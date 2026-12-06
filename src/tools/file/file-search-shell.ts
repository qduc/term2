import path from 'node:path';
import { executeShellCommand, type ExecuteShellOptions } from '../shell/execute-shell.js';
import { resolveWindowsGitBash } from '../shell/sandbox/windows-shell-sandbox.js';

type SearchProgram = 'fd' | 'find' | 'grep' | 'rg';

/** Run native argv on Windows and use Git's GNU fallbacks, never Windows find.exe. */
export function executeFileSearch(
  command: string,
  [program, ...args]: [SearchProgram, ...string[]],
  options: Pick<ExecuteShellOptions, 'cwd' | 'maxBuffer' | 'sshService'>,
) {
  if (process.platform !== 'win32' || options.sshService) return executeShellCommand(command, options);
  let executable: string = program;
  if (program === 'grep' || program === 'find') {
    const bash = resolveWindowsGitBash();
    if (!bash) throw new Error(`The ${program} fallback requires Git for Windows installed in Program Files.`);
    executable = path.resolve(bash, '..', '..', 'usr', 'bin', `${program}.exe`);
  }
  return executeShellCommand(command, { ...options, launch: { argv: [executable, ...args] } });
}
