import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SandboxManager as RuntimeSandboxManager, SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import {
  resolveWorkspaceSandboxTempDir,
  SANDBOX_TEMP_DIR,
  scratchDirectoryHint,
} from '../../../shared/utils/shell/temp-dir.js';
import { sandboxCommandReport } from './sandbox-failure-classifier.js';
import {
  createSandboxRuntimeConfig,
  type SandboxAvailability,
  type SandboxLeaseRelease,
  type ShellSandboxRunner,
} from './sandbox-policy.js';
import {
  createSandboxNetworkApprovalScope,
  requestSandboxNetworkApproval,
  type SandboxNetworkApprovalScope,
} from './sandbox-network-approval.js';
import { windowsSandboxCommand, windowsSandboxConfig, windowsSandboxPrograms } from './windows-shell-sandbox.js';
import { quoteShellArg } from '../../ssh-service.js';

export { resolveWindowsGitBash } from './windows-shell-sandbox.js';

/**
 * The runtime loads with the first sandbox check or command: importing it at
 * startup cost every start ~50 ms (some 45 modules, node-forge among them). Its
 * per-command state (violations, bwrap mount points) exists only after a wrap,
 * so before it loads there is nothing to clean up or annotate.
 */
let loadedManager: typeof RuntimeSandboxManager | undefined;
async function sandboxManager(): Promise<typeof RuntimeSandboxManager> {
  loadedManager ??= (await import('@anthropic-ai/sandbox-runtime')).SandboxManager;
  return loadedManager;
}

/**
 * The runtime puts its own `TMPDIR` into every wrapped command that gets the
 * network proxy, overriding the one the shell tool passes: `/tmp/claude` unless
 * `CLAUDE_CODE_TMPDIR` names another directory. Term2 never creates
 * `/tmp/claude`, so inside the sandbox `mktemp` and anything else honouring
 * `$TMPDIR` failed with ENOENT while the writable temp directory went unused.
 * Name that per-workspace directory strictly inside the held manager lease for
 * the duration of the wrap, and make sure it exists so the runtime can bind it.
 */
const RUNTIME_TMPDIR_ENV = 'CLAUDE_CODE_TMPDIR';
async function withRuntimeTempDir<T>(tmpDir: string, operation: () => Promise<T>): Promise<T> {
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const previous = process.env[RUNTIME_TMPDIR_ENV];
  process.env[RUNTIME_TMPDIR_ENV] = tmpDir;
  try {
    return await operation();
  } finally {
    if (previous === undefined) delete process.env[RUNTIME_TMPDIR_ENV];
    else process.env[RUNTIME_TMPDIR_ENV] = previous;
  }
}

/** Distinguish missing runtime prerequisites from a command denied by a working sandbox. */
export function sandboxFailure(
  availability: Exclude<SandboxAvailability, { type: 'available' }> | undefined,
  command: string,
): string {
  const problem = availability
    ? `Shell sandbox unavailable (${availability.type})${'reason' in availability ? `: ${availability.reason}` : ''}`
    : 'Shell sandbox initialization failed. Check Term2 logs for details';
  return sandboxCommandReport({
    command,
    sandboxed: false,
    blocked: problem,
    exitCode: null,
    hint:
      `${problem}. The command was not run. Resolve the sandbox issue before retrying the sandboxed command. ` +
      'If policy and interactive approval allow it, a one-shot run with sandbox="unsandboxed" may be requested; user approval is required.',
  });
}

/**
 * Model-facing note for a sandbox found unable to run, so the model asks for an unsandboxed
 * run up front instead of spending a call on the refusal above. '' when it can run or is unknown.
 */
export function sandboxUnavailableNote(availability: SandboxAvailability | undefined): string {
  if (!availability || availability.type === 'available') return '';
  const reason = 'reason' in availability && availability.reason ? `: ${availability.reason}` : '';
  return (
    ` The shell sandbox cannot run on this machine (${availability.type}${reason}), so sandboxed commands are refused. ` +
    'Set sandbox: "unsandboxed" on each command; every unsandboxed run needs approval.'
  );
}

/** Denials every sandboxed shell produces that never explain a failure. */
const BENIGN_VIOLATION = /\) deny\(\d+\) (?:sysctl-read|system-info) /;
/** The kernel log reaches the monitor shortly after the command exits. */
const VIOLATION_SETTLE_POLL_MS = 50;
const VIOLATION_SETTLE_MAX_MS = 400;
const MAX_REPORTED_VIOLATIONS = 12;

async function annotateWithViolations(
  manager: typeof RuntimeSandboxManager,
  command: string,
  stderr: string,
): Promise<string> {
  const store = manager.getSandboxViolationStore();
  // Only macOS has the kernel log monitor, and its reports arrive after the command exits. Every sandboxed
  // shell logs a few harmless denials first, so once any report for this command has arrived and the count
  // holds for one poll, the rest are in; a command whose reports never arrive waits the cap.
  if (process.platform === 'darwin') {
    let seen = store.getViolationsForCommand(command).length;
    for (let waited = 0; waited < VIOLATION_SETTLE_MAX_MS; waited += VIOLATION_SETTLE_POLL_MS) {
      await new Promise((resolve) => setTimeout(resolve, VIOLATION_SETTLE_POLL_MS));
      const now = store.getViolationsForCommand(command).length;
      if (seen > 0 && now === seen) break;
      seen = now;
    }
  }
  const relevantLines = () => [
    ...new Set(
      store
        .getViolationsForCommand(command)
        .map((violation) => violation.line)
        .filter((line) => !BENIGN_VIOLATION.test(line)),
    ),
  ];
  const lines = relevantLines();
  if (lines.length === 0) return stderr;
  // The denial that ended the command is usually among the last; keep those.
  const shown = lines.slice(-MAX_REPORTED_VIOLATIONS);
  const omitted = lines.length - shown.length;
  const body = [...(omitted > 0 ? [`(${omitted} earlier denials omitted)`] : []), ...shown].join('\n');
  return `${stderr}\n<sandbox_violations>\n${body}\n</sandbox_violations>`;
}

export class AnthropicShellSandboxRunner implements ShellSandboxRunner {
  // The shell holds a scoped lease through execution because SandboxManager owns
  // a process-wide policy and proxy. Callers without the active lease token queue
  // behind #managerOperation so concurrent multi-workspace sessions never collide.
  static #initializedForKey: string | undefined;
  static #initializedNetworkScope: SandboxNetworkApprovalScope | undefined;
  static #managerOperation: Promise<void> = Promise.resolve();
  static #activeLeaseToken: symbol | undefined;
  // Probed once per process: a missing binary does not appear mid-run, and
  // re-checking on every command only repeated the same refusal to the model.
  static #availability: Promise<SandboxAvailability> | undefined;
  static #knownAvailability: SandboxAvailability | undefined;

  availability(): Promise<SandboxAvailability> {
    AnthropicShellSandboxRunner.#availability ??= this.#probeAvailability().then((availability) => {
      AnthropicShellSandboxRunner.#knownAvailability = availability;
      return availability;
    });
    return AnthropicShellSandboxRunner.#availability;
  }

  knownAvailability(): SandboxAvailability | undefined {
    return AnthropicShellSandboxRunner.#knownAvailability;
  }

  async #probeAvailability(): Promise<SandboxAvailability> {
    let SandboxManager: typeof RuntimeSandboxManager;
    try {
      if (process.platform === 'win32') {
        const { runtime, srtWinPath } = await windowsSandboxPrograms();
        const dependencyCheck = await runtime.checkWindowsDependenciesAsync({
          srtWin: runtime.resolveSrtWin({ path: srtWinPath }),
        });
        return dependencyCheck.errors.length > 0
          ? { type: 'missing_dependency', reason: dependencyCheck.errors.join('; ') }
          : { type: 'available' };
      }
      SandboxManager = await sandboxManager();
    } catch (error) {
      // Once a startup crash, a broken installation now reports like any other missing dependency.
      return { type: 'missing_dependency', reason: error instanceof Error ? error.message : String(error) };
    }
    if (!SandboxManager.isSupportedPlatform()) {
      return { type: 'unsupported_platform', reason: 'Sandbox runtime does not support this platform.' };
    }

    let dependencyCheck: ReturnType<typeof SandboxManager.checkDependencies>;
    try {
      dependencyCheck = SandboxManager.checkDependencies();
    } catch (error) {
      return { type: 'missing_dependency', reason: error instanceof Error ? error.message : String(error) };
    }
    if (dependencyCheck.errors.length > 0) {
      return { type: 'missing_dependency', reason: dependencyCheck.errors.join('; ') };
    }

    return { type: 'available' };
  }

  async wrap(
    command: string,
    options: {
      cwd: string;
      config?: SandboxRuntimeConfig;
      signal?: AbortSignal;
      lease?: SandboxLeaseRelease;
      tmpDir?: string;
      cacheDirectory?: string;
      /** Opaque per-invocation id. The runtime keys denials on its first 100 characters. */
      commandId?: string;
    },
  ): Promise<{
    command: string;
    launch?: { argv: [string, ...string[]]; env?: NodeJS.ProcessEnv };
    diagnostics?: string[];
    commandId: string;
  }> {
    const commandId = options.commandId ?? randomUUID();
    const operation = async (): Promise<Awaited<ReturnType<AnthropicShellSandboxRunner['wrap']>>> => {
      const tmpDir = options.tmpDir ?? resolveWorkspaceSandboxTempDir(options.cwd);
      const config = options.config;
      if (process.platform === 'win32') {
        const programs = await windowsSandboxPrograms();
        fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        const effectiveConfig = windowsSandboxConfig(
          config ?? createSandboxRuntimeConfig({ cwd: options.cwd, tmpDir }),
          programs,
        );
        await this.#initialize(options.cwd, effectiveConfig, tmpDir, options.lease?.networkScope);
        const { argv, env } = await programs.runtime.SandboxManager.wrapWithSandboxArgv(
          windowsSandboxCommand(command, tmpDir, options.cacheDirectory),
          programs.gitBash,
          undefined,
          options.signal,
          options.cwd,
          { commandId, commandText: command },
        );
        const [executable, ...args] = argv;
        if (!executable) throw new Error('Windows shell sandbox returned an empty executable.');
        return { command, launch: { argv: [executable, ...args], env }, commandId };
      }
      const directHosts = config?.network.allowLocalBinding ? 'localhost,127.0.0.1,::1' : '';
      // Self-hosted and private-address services use the same approval proxy.
      let setup = `export NO_PROXY='${directHosts}' no_proxy='${directHosts}';`;
      if (process.platform === 'darwin' && config && !config.network.deniedDomains?.includes('*')) {
        // BSD nc cannot authenticate to the SOCKS proxy. Use authenticated HTTP CONNECT
        // and let the same proxy decide which destinations may receive SSH traffic.
        const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
        const script = fileURLToPath(new URL(`./ssh-proxy-command.${extension}`, import.meta.url));
        const nodeArguments = [process.execPath, script].map((value) => quoteShellArg(value.replaceAll('%', '%%')));
        const proxyCommand = `${nodeArguments.join(' ')} '%h' '%p'`;
        const sshCommand = `ssh -o ControlMaster=no -o ControlPath=none -o ProxyCommand=${quoteShellArg(proxyCommand)}`;
        setup += ` export GIT_SSH_COMMAND=${quoteShellArg(sshCommand)};`;
        if (config.filesystem.allowRead) {
          config.filesystem.allowRead.push(script);
        }
      }
      await this.#initialize(options.cwd, config, tmpDir, options.lease?.networkScope);
      const SandboxManager = await sandboxManager();
      const wrapped = await withRuntimeTempDir(tmpDir, () =>
        // The runtime truncates the attribution key to 100 characters. An opaque
        // id keeps two commands that share a prefix from inheriting each other's
        // denials. commandText is the real command, for ignore patterns and reports.
        SandboxManager.wrapWithSandbox(`${setup} ${command}`, undefined, undefined, options.signal, {
          commandId,
          commandText: command,
          // The patched runtime's built-in project protections must not follow the daemon's cwd.
          mandatoryDenyRoot: options.cwd,
        }),
      );
      const diagnostics = SandboxManager.getLinuxGlobPatternWarnings?.() ?? [];
      return { command: wrapped, diagnostics, commandId };
    };
    const holdsActiveLease =
      options.lease?.token !== undefined && options.lease.token === AnthropicShellSandboxRunner.#activeLeaseToken;
    return holdsActiveLease ? operation() : this.#withManagerLock(operation);
  }

  async acquire(signal?: AbortSignal): Promise<SandboxLeaseRelease> {
    signal?.throwIfAborted();
    const previous = AnthropicShellSandboxRunner.#managerOperation;
    let release!: () => void;
    AnthropicShellSandboxRunner.#managerOperation = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          void previous.then(() => {
            signal.removeEventListener('abort', abort);
            resolve();
          });
        });
        signal.throwIfAborted();
      } else {
        await previous;
      }
    } catch (error) {
      // Leave the queue intact until the preceding execution has settled.
      void previous.then(release);
      throw error;
    }
    const token = Symbol('sandboxLease');
    const networkScope = createSandboxNetworkApprovalScope();
    AnthropicShellSandboxRunner.#activeLeaseToken = token;
    let released = false;
    const handle = (() => {
      if (released) return;
      released = true;
      if (AnthropicShellSandboxRunner.#activeLeaseToken === token) {
        AnthropicShellSandboxRunner.#activeLeaseToken = undefined;
      }
      release();
    }) as SandboxLeaseRelease;
    Object.defineProperties(handle, {
      token: { value: token, enumerable: true },
      networkScope: { value: networkScope, enumerable: true },
    });
    return handle;
  }

  async cleanupAfterCommand(lease?: SandboxLeaseRelease): Promise<void> {
    const cleanup = async (): Promise<void> => {
      try {
        loadedManager?.cleanupAfterCommand();
        // reset() keeps the store; a rerun of the same command must not inherit the last run's denials.
        loadedManager?.getSandboxViolationStore().clear();
        // Revoke this command's proxy credential even if a descendant survived.
        if (AnthropicShellSandboxRunner.#initializedForKey) await loadedManager?.reset();
      } finally {
        AnthropicShellSandboxRunner.#initializedForKey = undefined;
        AnthropicShellSandboxRunner.#initializedNetworkScope = undefined;
      }
    };
    const holdsActiveLease =
      lease?.token !== undefined && lease.token === AnthropicShellSandboxRunner.#activeLeaseToken;
    if (holdsActiveLease) return cleanup();
    return this.#withManagerLock(cleanup);
  }

  async annotateFailure(
    command: string,
    stderr: string,
    exitCode?: number | null,
    commandId?: string,
  ): Promise<string> {
    // Only a failed command is annotated: every sandboxed shell logs a few harmless denials, and an
    // annotation makes the failure classifier report the command as blocked by the sandbox.
    // Look up by the opaque id from wrap. The command text is a 100-character key and collides.
    const annotated =
      loadedManager && exitCode !== 0
        ? await annotateWithViolations(loadedManager, commandId ?? command, stderr)
        : stderr;
    // A write to plain /tmp fails on the sandbox's read-only mount; say where scratch files go instead.
    const hint = /Read-only file system/.test(stderr) ? scratchDirectoryHint(`${command}\n${stderr}`) : undefined;
    return hint ? `${annotated}\n${hint}` : annotated;
  }

  async #initialize(
    cwd: string,
    config: SandboxRuntimeConfig | undefined,
    tmpDir: string,
    networkScope?: SandboxNetworkApprovalScope,
  ): Promise<void> {
    const effectiveConfig = config ?? createSandboxRuntimeConfig({ cwd, tmpDir: tmpDir || SANDBOX_TEMP_DIR });
    const initializationKey = JSON.stringify({ cwd, config: effectiveConfig, tmpDir });
    if (
      AnthropicShellSandboxRunner.#initializedForKey === initializationKey &&
      AnthropicShellSandboxRunner.#initializedNetworkScope === networkScope
    ) {
      return;
    }

    const SandboxManager = await sandboxManager();
    if (AnthropicShellSandboxRunner.#initializedForKey) {
      await SandboxManager.reset();
    }
    const sandboxAskCallback = async ({ host, port }: { host: string; port?: number }): Promise<boolean> => {
      return requestSandboxNetworkApproval({ host, port }, cwd, networkScope);
    };
    // The log monitor reports each denied operation and path; without it a failed command shows
    // only the tool's own error, which may not name the path (pnpm's lock error does not).
    await SandboxManager.initialize(effectiveConfig, sandboxAskCallback, process.platform === 'darwin');
    AnthropicShellSandboxRunner.#initializedForKey = initializationKey;
    AnthropicShellSandboxRunner.#initializedNetworkScope = networkScope;
  }

  async #withManagerLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = AnthropicShellSandboxRunner.#managerOperation;
    let release: () => void;
    AnthropicShellSandboxRunner.#managerOperation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release!();
    }
  }
}

let defaultRunner: AnthropicShellSandboxRunner | undefined;

export function getDefaultShellSandboxRunner(): ShellSandboxRunner {
  defaultRunner ??= new AnthropicShellSandboxRunner();
  return defaultRunner;
}

/** Largest delay Node timers honour; larger values fire after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type SandboxLeaseWait =
  | {
      readonly kind: 'acquired';
      readonly release: SandboxLeaseRelease;
      /** What is left of the budget for the process deadline; undefined when unbounded. */
      readonly remainingMs: number | undefined;
      readonly waitedMs: number;
    }
  | { readonly kind: 'busy'; readonly waitedMs: number };

/**
 * Take a sandbox runner's process-wide lease within a command's own time budget.
 *
 * The lease is held until the holder's command settles, so a waiter can sit
 * behind a long-running holder. Waiting spends `timeoutMs`, and `remainingMs`
 * is what the waiter's process deadline gets. `busy` means the budget ran out
 * before the lease arrived (or as it arrived), and nothing is held. An abort of
 * `signal` rejects, as `acquire` does. With no timeout the wait is unbounded.
 */
export async function acquireSandboxLeaseWithinBudget(
  acquire: (signal?: AbortSignal) => Promise<SandboxLeaseRelease>,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<SandboxLeaseWait> {
  const startedAt = Date.now();
  // Clamp so a huge timeout waits (effectively) forever instead of failing at once.
  const budgetSignal = timeoutMs ? AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMER_DELAY_MS)) : undefined;
  const waitSignal = budgetSignal && signal ? AbortSignal.any([signal, budgetSignal]) : budgetSignal ?? signal;
  let release: SandboxLeaseRelease | undefined;
  try {
    release = await acquire(waitSignal);
  } catch (error) {
    if (!budgetSignal?.aborted || signal?.aborted) throw error;
  }
  const waitedMs = Date.now() - startedAt;
  const remainingMs = timeoutMs ? timeoutMs - waitedMs : undefined;
  if (!release || (remainingMs !== undefined && remainingMs <= 0)) {
    release?.();
    return { kind: 'busy', waitedMs };
  }
  return { kind: 'acquired', release, remainingMs, waitedMs };
}
