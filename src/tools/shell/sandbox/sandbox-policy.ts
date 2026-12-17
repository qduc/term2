import os from 'node:os';
import { getActiveWorkspaceRoot } from '../../workspace/active-workspace-root.js';
import fs from 'node:fs';
import path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { ShellLaunch } from '../execute-shell.js';
import { SANDBOX_TEMP_DIR } from '../../../shared/utils/shell/temp-dir.js';
import { agentCredentialPaths } from './agent-credential-paths.js';
import { resolveGitWorktreeWritePaths } from './git-worktree-write-paths.js';
import { isSecretKey, SANDBOX_SYSTEM_CA_BUNDLE } from './sandbox-env.js';
import { resolveProjectNetworkStateDirectory } from './sandbox-network-store.js';

export type SandboxReadPolicy = 'standard' | 'strict';

export type ShellSandboxMode = 'default' | 'unsandboxed';

export type SandboxAvailability =
  | { type: 'available' }
  | { type: 'disabled' }
  | { type: 'unsupported_platform'; reason: string }
  | { type: 'missing_dependency'; reason: string }
  | { type: 'initialization_failed'; reason: string };

export type SandboxLeaseRelease = (() => void) & {
  readonly token?: symbol;
  readonly networkScope?: import('./sandbox-network-approval.js').SandboxNetworkApprovalScope;
};

export interface ShellSandboxRunner {
  availability(): Promise<SandboxAvailability>;
  /** The settled result of an earlier availability() probe, without probing; undefined before one settles. */
  knownAvailability?(): SandboxAvailability | undefined;
  /** Hold the process-wide sandbox configuration through command execution. */
  acquire?(signal?: AbortSignal): Promise<SandboxLeaseRelease>;
  wrap(
    command: string,
    options: {
      cwd: string;
      config?: SandboxRuntimeConfig;
      signal?: AbortSignal;
      lease?: SandboxLeaseRelease;
      tmpDir?: string;
      cacheDirectory?: string;
      /**
       * Opaque per-invocation id. The runtime keys denials on the first 100
       * characters of this id, so it must not be the command text.
       */
      commandId?: string;
    },
  ): Promise<{ command: string; launch?: ShellLaunch; diagnostics?: string[]; commandId?: string }>;
  cleanupAfterCommand?(lease?: SandboxLeaseRelease): void | Promise<void>;
  annotateFailure(
    command: string,
    stderr: string,
    exitCode?: number | null,
    /** Same id passed to `wrap`. Lookups use it, not the command text. */
    commandId?: string,
  ): string | Promise<string>;
}

export type ScopedShellSandbox = {
  runner: ShellSandboxRunner;
  registerPauseController(controller: { pause(): void | Promise<void>; resume(): void | Promise<void> }): () => void;
  childRegistry?: import('../shell-child-registry.js').ShellChildRegistry;
};

export interface CreateSandboxRuntimeConfigOptions {
  /** When false, only the sandbox temp directory is writable. */
  allowWrite?: boolean;
  readPolicy?: SandboxReadPolicy;
  allowReadExtra?: string[];
  allowNetworking?: boolean;
  allowLocalBinding?: boolean;
  cacheDirectory?: string;
  dockerSocketPath?: string;
  /** Test seam for exercising home-resident credential policy without touching the real home directory. */
  home?: string;
  cwd?: string;
  /** Sandbox temp dir supplied to manager filesystem policy and child env. */
  tmpDir?: string;
  env?: NodeJS.ProcessEnv;
  onProtectedFiltered?: (filtered: readonly string[]) => void;
}

// Paths the sandbox must never allow writing to, regardless of where term2
// was launched from. Two classes:
//   - EXACT: only when cwd (resolved) is exactly the path
//   - SUBTREE: when cwd (resolved) is the path or any descendant
// Both Linux and macOS paths are listed; the runtime drops non-existent paths
// per platform. This list is hardcoded on purpose: it is the floor of what
// "do not destroy the user's system" means, and giving users a setting to
// weaken it would defeat the point. See docs/plans/approvals-and-sandbox/sandbox-filesystem-read-hardening.md.
const EXACT_PROTECTED_WRITE_PATHS = [
  '$HOME', // resolved via os.homedir() at use time
  '/root',
  '/var',
  '/private/var',
  '/mnt',
  '/media',
  '/srv',
  '/opt',
] as const;

const SUBTREE_PROTECTED_WRITE_PATHS = [
  '/etc',
  '/private/etc',
  '/boot',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/Library',
  '/System',
  '/System/Library',
] as const;

// Common dev locations are intentionally NOT protected:
//   /usr/local, /opt/homebrew, /tmp, /private/tmp
// These host Homebrew, local builds, temp worktrees, and cache dirs.
// Blocking them would break normal development workflows.
//
// Writable carve-outs that sit *inside* a SUBTREE-protected path. Without
// this, the `/usr` subtree guard below would remove `/usr/local` (and
// descendants like `/usr/local/src`) from allowWrite, contradicting the
// documented exception above. Checked before subtree protection.
const WRITABLE_SUBTREE_EXCEPTIONS = ['/usr/local'] as const;

function expandHomePath(filePath: string, home: string): string {
  if (filePath === '~') {
    return home;
  }
  if (filePath.startsWith('~/')) {
    return path.join(home, filePath.slice(2));
  }
  return filePath;
}

function resolveCurrentRuntimeRoot(home: string): string | undefined {
  try {
    const realExecPath = fs.realpathSync(process.execPath);
    if (!realExecPath.startsWith(`${home}${path.sep}`)) {
      return undefined;
    }
    return path.dirname(path.dirname(realExecPath));
  } catch {
    return undefined;
  }
}

// Normalize $HOME the same way workspaceRoot is (realpathSync) so the exact
// home guard still fires when os.homedir() is a symlink path and the launch
// cwd is $HOME: workspaceRoot becomes the real path while a bare
// path.resolve(home) would stay the symlink path. Best-effort: fall back to
// path.resolve when the home directory cannot be resolved.
function resolveHomePath(home: string): string {
  try {
    return fs.realpathSync(home);
  } catch {
    return path.resolve(home);
  }
}

// Realpath of `filePath` when it exists, else its resolved spelling.
function resolveRealPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isPathProtected(target: string, home: string): boolean {
  const resolved = path.resolve(target);
  const resolvedHome = resolveHomePath(home);

  for (const protectedPath of EXACT_PROTECTED_WRITE_PATHS) {
    if (resolved === path.resolve(protectedPath === '$HOME' ? resolvedHome : protectedPath)) {
      return true;
    }
  }

  // Writable carve-outs inside a subtree-protected path take precedence over
  // subtree protection so documented exceptions (e.g. /usr/local) stay writable.
  for (const exceptionPath of WRITABLE_SUBTREE_EXCEPTIONS) {
    const resolvedException = path.resolve(exceptionPath);
    if (resolved === resolvedException || resolved.startsWith(resolvedException + path.sep)) {
      return false;
    }
  }

  for (const protectedPath of SUBTREE_PROTECTED_WRITE_PATHS) {
    const resolvedProtected = path.resolve(protectedPath);
    if (resolved === resolvedProtected) return true;
    if (resolved.startsWith(resolvedProtected + path.sep)) return true;
  }

  return false;
}

/**
 * Well-known token and secret stores under `home` that no sandboxed command reads (SSH and cloud keys, registry and
 * forge tokens, shell history), plus Term2's and other agents' credentials (`agentCredentialPaths`). Exported so a
 * policy composed for another home can deny the account's own stores too (delegation/external/containment/containment.ts).
 */
export function credentialStorePaths(home: string, env: NodeJS.ProcessEnv): string[] {
  return [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.azure'),
    path.join(home, '.config', 'gcloud'),
    path.join(home, '.docker'),
    path.join(home, '.netrc'),
    path.join(home, '.git-credentials'),
    path.join(home, '.bash_history'),
    path.join(home, '.zsh_history'),
    path.join(home, '.npmrc'),
    path.join(home, '.pypirc'),
    path.join(home, '.kube'),
    path.join(home, '.gnupg'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.gem'),
    path.join(home, '.gemrc'),
    path.join(home, '.config', 'hub'),
    path.join(home, '.docker', 'config.json'),
    ...agentCredentialPaths(home, env),
  ];
}

export function createSandboxRuntimeConfig(options: CreateSandboxRuntimeConfigOptions = {}): SandboxRuntimeConfig {
  const home = options.home ?? os.homedir();
  const readPolicy = options.readPolicy ?? 'standard';
  const workspaceRoot = fs.realpathSync(options.cwd ?? getActiveWorkspaceRoot());
  const tmpDir = options.tmpDir ?? SANDBOX_TEMP_DIR;
  const appCacheDir = path.join(home, '.cache', 'term2-nodejs');
  const safeHomeReadPaths = [
    path.join(home, '.gitconfig'),
    path.join(home, '.config', 'git'),
    path.join(home, '.npm'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.pnpm-store'),
    resolveCurrentRuntimeRoot(home),
  ].filter((filePath): filePath is string => Boolean(filePath));
  const credentialFiles = credentialStorePaths(home, options.env ?? process.env);
  const defaultCredentialEnvVars = [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GITHUB_TOKEN',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'SSH_AUTH_SOCK',
    'SSH_AGENT_PID',
  ];
  // Env protection layering (see docs/plans/approvals-and-sandbox/sandbox-filesystem-read-hardening.md §5):
  // Layer 1 (authoritative): createSandboxEnvironment() in sandbox-env.ts drops every env
  //   key not on a tiny allowlist of known-safe values (PATH, SHELL, TMPDIR, locale, …).
  //   Secrets never reach the child because they are not allowlisted, not because we named them.
  // Layer 2 (defense-in-depth): credentials.envVars below unsets the same keys at the sandbox
  //   runtime level (bwrap --unsetenv / Seatbelt -u). It is intentionally small and
  //   auto-populated from the live env via isSecretKey so it stays exhaustive without hardcoding.
  //   It earns its keep only if Layer 1 ever regresses; do not treat it as the primary gate.
  const presentSecretEnvVars = Object.keys(options.env ?? process.env).filter(isSecretKey);
  const credentialEnvVars = Array.from(new Set([...defaultCredentialEnvVars, ...presentSecretEnvVars]));
  const tmuxSocketPath = (options.env ?? process.env).TMUX?.split(',', 1)[0];
  const allowUnixSockets = [options.dockerSocketPath, tmuxSocketPath].filter((socketPath): socketPath is string =>
    Boolean(socketPath),
  );
  const allowReadExtra = (options.allowReadExtra ?? []).map((filePath) => expandHomePath(filePath, home));
  // Docker Desktop's socket is nested under the credential-denied ~/.docker
  // tree. The sandbox runtime gives allowRead precedence over denyRead, so this
  // exact-path exception permits connecting only to the user-approved daemon
  // socket; ~/.docker config/auth files remain denied.
  const dockerSocketReadException = options.dockerSocketPath ? [options.dockerSocketPath] : [];
  // Re-allowed inside denied directories under `standard`. The project cache lives under Term2's settings
  // directory, which `agentCredentialPaths` denies: Linux re-binds write paths after the deny mount, but
  // macOS Seatbelt re-allows reads only for `allowRead`, so without this the cache is write-only there.
  const standardReadExceptions = [
    ...(options.cacheDirectory ? [options.cacheDirectory] : []),
    ...dockerSocketReadException,
  ];
  // Since sandbox-runtime 0.0.83 a `credentials.files` entry is absolute: an `allowRead`/`allowWrite`
  // carve-out beneath it is not restored. A credential directory that holds a carve-out (the project cache
  // under Term2's settings directory, the Docker socket under ~/.docker) is therefore denied through
  // `denyRead` only, which hides everything in it except the carve-out. Paths are compared by realpath:
  // the cache path is a realpath, while `home` may be reached through a symlink.
  const carveOuts = standardReadExceptions.map(resolveRealPath);
  const holdsCarveOut = (filePath: string): boolean => {
    const resolved = resolveRealPath(filePath);
    return carveOuts.some((carveOut) => carveOut === resolved || carveOut.startsWith(resolved + path.sep));
  };
  const absoluteCredentialFiles = credentialFiles.filter((filePath) => !holdsCarveOut(filePath));
  const carveOutCredentialDirectories = credentialFiles.filter(holdsCarveOut);
  // Strict denies all of home; Term2's directories can sit outside it (TERM2_CONFIG_DIR, XDG overrides).
  // It also lists the credential directories that left `credentials.files` above: strict `allowRead` (or a
  // user's `allowReadExtra`) can re-open home, and without their own deny those directories would open too.
  const denyRead =
    readPolicy === 'strict'
      ? [
          home,
          '/etc',
          '/var',
          '/root',
          '/private/var',
          ...agentCredentialPaths(home, options.env ?? process.env),
          ...carveOutCredentialDirectories,
        ]
      : credentialFiles;
  const gitPaths = resolveGitWorktreeWritePaths(workspaceRoot);
  const gitWritePaths =
    options.allowWrite !== false && !isPathProtected(workspaceRoot, home) ? gitPaths : { allow: [], deny: [] };
  const allowRead =
    readPolicy === 'strict'
      ? [
          workspaceRoot,
          ...gitPaths.read,
          tmpDir,
          appCacheDir,
          ...(SANDBOX_SYSTEM_CA_BUNDLE ? [SANDBOX_SYSTEM_CA_BUNDLE] : []),
          ...(options.cacheDirectory ? [options.cacheDirectory] : []),
          ...safeHomeReadPaths,
          ...allowReadExtra,
          ...dockerSocketReadException,
          '/usr',
          '/bin',
          '/sbin',
          '/lib',
          '/lib64',
          '/opt',
          '/Library',
          '/System/Library',
          '/usr/local',
          '/opt/homebrew',
        ]
      : standardReadExceptions.length > 0
      ? standardReadExceptions
      : undefined;

  const rawAllowWrite =
    options.allowWrite === false
      ? [tmpDir]
      : [workspaceRoot, tmpDir, ...gitWritePaths.allow, ...(options.cacheDirectory ? [options.cacheDirectory] : [])];
  const protectedFiltered = rawAllowWrite.filter((p) => isPathProtected(p, home));
  const allowWrite = rawAllowWrite.filter((p) => !isPathProtected(p, home));
  if (protectedFiltered.length > 0) {
    options.onProtectedFiltered?.(protectedFiltered);
  }

  const approvalDirectory = resolveProjectNetworkStateDirectory();
  let protectedApprovalDirectory = approvalDirectory;
  for (const writable of allowWrite) {
    if (!approvalDirectory.startsWith(writable + path.sep)) continue;
    const firstDirectory = path.relative(writable, approvalDirectory).split(path.sep)[0];
    if (protectedApprovalDirectory.startsWith(path.join(writable, firstDirectory) + path.sep)) {
      protectedApprovalDirectory = path.join(writable, firstDirectory);
    }
  }

  // The approval floor (headless-approval-redesign.md, decision 3): the project's `.term2` holds hooks and
  // remembered read grants inside the writable workspace. The whole directory is read-only to a sandboxed
  // command: denying only `.term2/hooks` left the parent renameable (`mv .term2 x; mkdir -p .term2/hooks`),
  // and a deny on a missing child turns the first missing path part into the mount anyway. File tools still
  // write the rest of `.term2` (skills, for example) under their own checks.
  // Known gap, the runtime's and not this list's: `.git/hooks` is denied by a mount too, and renaming `.git`
  // moves that mount aside. Git hooks are on the file-tool floor; the shell side waits on the runtime.
  const floorWritePaths = options.allowWrite === false ? [] : [path.join(workspaceRoot, '.term2')];
  const allowNetworking = options.allowNetworking ?? false;
  return {
    network: {
      allowedDomains: [],
      deniedDomains: allowNetworking ? [] : ['*'],
      strictAllowlist: allowNetworking ? false : true,
      allowLocalBinding: options.allowLocalBinding ?? false,
      ...(allowUnixSockets.length > 0 ? { allowUnixSockets } : {}),
    },
    filesystem: {
      denyRead,
      ...(allowRead ? { allowRead } : {}),
      allowWrite,
      denyWrite: [protectedApprovalDirectory, ...gitWritePaths.deny, ...floorWritePaths],
      allowGitConfig: true,
    },
    credentials: {
      files: absoluteCredentialFiles.map((filePath) => ({ path: filePath, mode: 'deny' as const })),
      envVars: credentialEnvVars.map((name) => ({ name, mode: 'deny' as const })),
    },
  };
}

export const SANDBOX_ESCAPE_INSTRUCTION =
  'Sandbox blocked this command. To request a one-shot escape, call shell again with sandbox="unsandboxed"; user approval will be required.';
