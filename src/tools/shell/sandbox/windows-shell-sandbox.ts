import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { quoteShellArg } from '../../ssh-service.js';
import { sandboxPackageCacheEnvironment } from './sandbox-env.js';

export class WindowsSandboxWriteRootError extends Error {}

export function resolveWindowsGitBash(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const programFiles = [process.env['ProgramW6432'], process.env['ProgramFiles'], process.env['ProgramFiles(x86)']];
  for (const directory of programFiles) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const bash = path.join(directory, 'Git', 'bin', 'bash.exe');
    if (fs.statSync(bash, { throwIfNoEntry: false })?.isFile()) return bash;
  }
  return undefined;
}

export async function windowsSandboxPrograms() {
  const gitBash = resolveWindowsGitBash();
  if (!gitBash) throw new Error('Windows shell sandbox requires Git Bash installed in Program Files.');
  const runtime = await import('@anthropic-ai/sandbox-runtime');
  const srtWinPath = runtime.VENDORED_SRT_WIN_EXE;
  return { runtime, gitBash, srtWinPath };
}

/** The broker does not forward its spawn environment to the sandbox account. */
export function windowsSandboxCommand(command: string, tmpDir: string, cacheDirectory?: string): string {
  const scratch = fs.realpathSync.native(tmpDir);
  // Match the physical paths in the broker's policy. Git Bash tools may fail
  // walking an 8.3 alias such as RUNNER~1 even when the real write root works.
  const cache = cacheDirectory && fs.realpathSync.native(cacheDirectory);
  const env = {
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    ...(cache ? sandboxPackageCacheEnvironment(cache) : {}),
  };
  const exports = Object.entries(env).map(([key, value]) => `${key}=${quoteShellArg(value.replaceAll('\\', '/'))}`);
  // This runs in Git Bash under the existing broker policy, not in the host.
  // Keep the app-generated values separate from the untrusted command text.
  return `export ${exports.join(' ')}\n${command}`;
}

function within(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function windowsSandboxConfig(
  config: SandboxRuntimeConfig,
  { runtime, gitBash, srtWinPath }: Awaited<ReturnType<typeof windowsSandboxPrograms>>,
): SandboxRuntimeConfig {
  // A subsequent command will execute the same broker and Git installation. Never grant writes
  // to their trees or to an ancestor of either, including through junctions or short path aliases.
  const runtimeRoot = path.resolve(srtWinPath, '..', '..', '..', '..');
  const gitRoot = path.resolve(gitBash, '..', '..');
  const launcherRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const protectedPaths = [runtimeRoot, srtWinPath, gitRoot, gitBash, launcherRoot].flatMap((target) => [
    path.resolve(target),
    fs.realpathSync.native(target),
  ]);
  const writeRoots = runtime.expandWindowsFsPaths(config.filesystem.disabled ? [] : config.filesystem.allowWrite, {
    mode: 'grant',
  });
  const allowWrite = writeRoots.map((root) => {
    const real = fs.realpathSync.native(root);
    for (const candidate of [path.resolve(root), real]) {
      if (protectedPaths.some((target) => within(target, candidate) || within(candidate, target))) {
        throw new WindowsSandboxWriteRootError(
          `Windows shell sandbox cannot grant writes to "${root}" because it overlaps the Term2 sandbox runtime or Git Bash installation. ` +
            'Install Term2 and Git Bash outside writable workspace paths.',
        );
      }
    }
    // Pass the checked set as literals so the runtime cannot re-expand a glob to unchecked paths.
    return { path: real, literal: true as const };
  });
  return {
    ...config,
    filesystem: { ...config.filesystem, allowWrite },
    windows: { ...config.windows, backend: 'srt-win', srtWin: { path: srtWinPath } },
  };
}
