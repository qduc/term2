/**
 * Containment for an external agent process (docs/plans/subagents/acp-external-agents.md §4.3).
 *
 * One contained run is one process tree:
 *
 *   setpriv --pdeathsig KILL -- unshare --user --map-current-user --pid --fork --kill-child --mount --mount-proc --
 *     node <sandbox-runtime>/dist/cli.js -s <policy.json> --control-fd 3 -- <agent argv>
 *
 * The PID namespace makes the agent's whole tree die with `unshare` (a SIGKILL of `srt` alone orphans `setsid`
 * commands); the parent-death signal makes `unshare` die with its owner, so a killed Term2 cannot leave a run alive.
 * The policy is Term2's own sandboxed-shell policy plus the agent profile's changes, so the agent can read and write
 * what the sandboxed shell can, plus its data directory, and reach only its own API hosts.
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import {
  createSandboxRuntimeConfig,
  credentialStorePaths,
  type SandboxReadPolicy,
} from '../../../tools/shell/sandbox/sandbox-policy.js';

/** What one external agent needs beyond the sandboxed shell's policy. Paths may start with `~/`. */
export type ContainmentProfile = {
  /** The only hosts the agent may reach before Term2 grants more. */
  readonly allowedDomains: readonly string[];
  /** Hosts the agent reaches on its own, for no task (agy's account avatar): refused, and never asked about. */
  readonly unaskedHosts?: readonly string[];
  /** Readable even under `sandbox.readPolicy: strict` (the agent's own data, login and configuration). */
  readonly readExtra: readonly string[];
  /** Writable in every run, whatever the role (the agent's data directory). */
  readonly writable: readonly string[];
  /** Never writable, even inside `writable` (the agent's configuration, profiles and update machinery). */
  readonly protectedWrites: readonly string[];
  /**
   * Names under a writable workspace that the agent treats as customisation roots (hooks, rules). They are denied
   * whether or not they exist, so a contained run cannot plant one that a later, uncontained run would load.
   */
  readonly workspaceRoots: readonly string[];
  /**
   * The agent's own login files. The agent process reads them itself, so containment leaves them readable, but no
   * tool request may name them: the approval bridge refuses one at its floor, in every mode.
   */
  readonly ownCredentials?: readonly string[];
  /**
   * Text that marks a command as reaching the agent's login files without naming their full path: `names` (fragments
   * of the token file names, matched anywhere, case-insensitive), and `roots` (directory names that, with a glob, an
   * expansion or a recursive reader, could reach them). Best-effort: shell text is not fully resolvable.
   */
  readonly ownCredentialText?: { readonly names: readonly string[]; readonly roots: readonly string[] };
  /**
   * Paths on Term2's credential floor that only the agent's own process reads (Claude's login file): taken out of the
   * base policy's `denyRead` and its masked `credentials.files`, so the agent can sign in. Read-only to the process
   * (never in `writable`); no tool request may name them (list them in `ownCredentials` too), and Term2 never reads them.
   */
  readonly agentReadable?: readonly string[];
  /** Protected paths created before a run when they are missing (directories, and files with their content). */
  readonly prepare?: {
    readonly directories: readonly string[];
    readonly files: Readonly<Record<string, string>>;
  };
};

export type ContainmentPolicyOptions = {
  readonly profile: ContainmentProfile;
  readonly cwd: string;
  /** The role's authority: whether the workspace is writable. */
  readonly write: boolean;
  readonly readPolicy?: SandboxReadPolicy;
  readonly allowReadExtra?: readonly string[];
  /** Domains the session has already granted to sandboxed commands. */
  readonly grantedDomains?: readonly string[];
  /** Unix sockets the agent may connect to (the Phase 4 bridge). */
  readonly allowUnixSockets?: readonly string[];
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
};

function expand(filePath: string, home: string): string {
  return filePath === '~' ? home : filePath.startsWith('~/') ? path.join(home, filePath.slice(2)) : filePath;
}

/**
 * Each external agent's login and configuration that another agent has no use for: Claude Code's login and its
 * `~/.claude.json` (account metadata and MCP server settings, which can hold secrets), agy's tokens. A run denies every
 * one its own profile does not read; the native sandbox's base list covers the rest (SSH, cloud, forge tokens).
 */
const AGENT_STORES = [
  '~/.claude/.credentials.json',
  '~/.claude.json',
  '~/.gemini/antigravity-cli/antigravity-oauth-token',
  '~/.gemini/jetski-standalone-oauth-token',
];

/** The other agents' stores under the run's home: those the profile neither owns nor reads itself. */
function otherAgentStores(home: string, profile: ContainmentProfile): string[] {
  const own = new Set(
    [...(profile.ownCredentials ?? []), ...(profile.agentReadable ?? []), ...profile.readExtra].map((p) =>
      path.resolve(expand(p, home)),
    ),
  );
  return AGENT_STORES.map((p) => path.resolve(expand(p, home))).filter((p) => !own.has(p));
}

/**
 * The account's own home when the policy is composed for another one (a test's scratch HOME, or a HOME override): every
 * well-known token store there is denied (`credentialStorePaths`, the agents' stores and the profile's own login),
 * since nothing about the run makes them its own. Empty when the homes agree.
 */
function otherHomeCredentials(home: string, profile: ContainmentProfile): string[] {
  let account: string;
  try {
    account = os.userInfo().homedir;
  } catch {
    return [];
  }
  if (!account || path.resolve(account) === path.resolve(home)) return [];
  const stores = [...AGENT_STORES, ...(profile.ownCredentials ?? [])].map((p) => path.resolve(expand(p, account)));
  return [...new Set([...credentialStorePaths(account, {}), ...stores])];
}

/**
 * The composed policy of §4.3. Only the network domain lists are replaced: the base's `deniedDomains: ['*']` is
 * checked first by `srt` and would block the agent's own API.
 */
export function composeContainmentPolicy(options: ContainmentPolicyOptions): SandboxRuntimeConfig {
  const home = options.home ?? os.homedir();
  const { profile } = options;
  const base = createSandboxRuntimeConfig({
    cwd: options.cwd,
    allowWrite: options.write,
    home,
    ...(options.readPolicy ? { readPolicy: options.readPolicy } : {}),
    allowReadExtra: [...(options.allowReadExtra ?? []), ...profile.readExtra],
    ...(options.env ? { env: options.env } : {}),
  });
  const workspace = path.resolve(options.cwd);
  const agentReadable = new Set((profile.agentReadable ?? []).map((p) => path.resolve(expand(p, home))));
  const unixSockets = [...(base.network.allowUnixSockets ?? []), ...(options.allowUnixSockets ?? [])];
  return {
    ...base,
    network: {
      ...base.network,
      allowedDomains: [...new Set([...profile.allowedDomains, ...(options.grantedDomains ?? [])])],
      deniedDomains: [],
      strictAllowlist: true,
      ...(unixSockets.length ? { allowUnixSockets: unixSockets } : {}),
    },
    ...(agentReadable.size && base.credentials
      ? {
          credentials: {
            ...base.credentials,
            files: base.credentials.files?.filter((entry) => !agentReadable.has(path.resolve(entry.path))),
          },
        }
      : {}),
    filesystem: {
      ...base.filesystem,
      denyRead: [
        ...base.filesystem.denyRead.filter(
          (entry) => !agentReadable.has(path.resolve(typeof entry === 'string' ? entry : entry.path)),
        ),
        ...otherAgentStores(home, profile),
        ...otherHomeCredentials(home, profile),
      ],
      allowWrite: [...base.filesystem.allowWrite, ...profile.writable.map((p) => expand(p, home))],
      denyWrite: [
        ...base.filesystem.denyWrite,
        ...profile.protectedWrites.map((p) => expand(p, home)),
        ...(options.write ? profile.workspaceRoots.map((name) => path.join(workspace, name)) : []),
      ],
    },
  };
}

/**
 * Create the profile's `prepare` paths that are missing. Only an absent path is created (`lstat`, so a dangling
 * symlink the user made stays as it is); a path that cannot be created is left to the admission wait.
 */
/**
 * `policy` with every other run's srt directory unreadable, so no run can reach another run's proxy sockets (N2).
 * The run's own directory is read back: it holds the run's bridge FIFOs, which the filesystem rules would hide.
 */
export function privateRuns(policy: SandboxRuntimeConfig, runsDirectory: string, own: string): SandboxRuntimeConfig {
  const { filesystem } = policy;
  return {
    ...policy,
    filesystem: {
      ...filesystem,
      denyRead: [...filesystem.denyRead, runsDirectory],
      allowRead: [...(filesystem.allowRead ?? []), own],
    },
  };
}

export async function prepareProfilePaths(profile: ContainmentProfile, home: string): Promise<void> {
  const missing = (target: string) =>
    lstat(target).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
  for (const directory of profile.prepare?.directories ?? []) {
    const target = expand(directory, home);
    if (await missing(target)) await mkdir(target, { recursive: true }).catch(() => undefined);
  }
  for (const [file, content] of Object.entries(profile.prepare?.files ?? {})) {
    const target = expand(file, home);
    if (!(await missing(target))) continue;
    await mkdir(path.dirname(target), { recursive: true }).catch(() => undefined);
    await writeFile(target, content, { flag: 'wx', mode: 0o600 }).catch(() => undefined);
  }
}

const UNSHARE_FLAGS = ['--user', '--map-current-user', '--pid', '--fork', '--kill-child', '--mount', '--mount-proc'];
/** The descriptor `srt` reads whole-config updates from; the sandboxed command cannot read it (srt README). */
export const CONTROL_FD = 3;

function sandboxRuntimeCli(): string {
  const require = createRequire(import.meta.url);
  return path.join(path.dirname(require.resolve('@anthropic-ai/sandbox-runtime/package.json')), 'dist', 'cli.js');
}

/** The launcher argv for one contained command. `argv[0]` is resolved by the sandboxed process's PATH. */
export function containedCommand(policyPath: string, argv: readonly string[]): { command: string; args: string[] } {
  return {
    command: 'setpriv',
    args: [
      '--pdeathsig',
      'KILL',
      '--',
      'unshare',
      ...UNSHARE_FLAGS,
      '--',
      process.execPath,
      sandboxRuntimeCli(),
      // Debug output carries the proxy's refusals, the only signal of a blocked connection (parseRefusedConnection).
      '-d',
      '-s',
      policyPath,
      '--control-fd',
      String(CONTROL_FD),
      '--',
      ...argv,
    ],
  };
}

/**
 * A destination the run's proxy refused, read from one line of `srt -d`'s stderr: sandbox-runtime 0.0.83 logs
 * `[SandboxDebug] No matching config rule, denying: <host>:<port>` when a connection matches no allowed domain, for
 * HTTP CONNECT, plain HTTP and SOCKS alike. The agent's own stderr shares the stream, so a line can be forged; a
 * forged one only asks for what a real attempt would (network-grants.ts). Anything else is undefined.
 */
export function parseRefusedConnection(line: string): { host: string; port: number } | undefined {
  const match = /^\[SandboxDebug\] No matching config rule, denying: (.+):(\d{1,5})$/.exec(line.trimEnd());
  if (!match) return undefined;
  const host = match[1]!.replace(/^\[(.*)\]$/, '$1');
  const port = Number(match[2]);
  if (!host || host.length > 253 || !/^[A-Za-z0-9._:-]+$/.test(host) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

/** A destination as srt's allowlist reads it, `host:port` (an IPv6 literal in brackets). */
export function grantPattern(destination: { readonly host: string; readonly port: number }): string {
  return `${destination.host.includes(':') ? `[${destination.host}]` : destination.host}:${destination.port}`;
}

/** One line on the control channel: the whole config, which replaces the running one (network lists apply next). */
export function controlLine(policy: SandboxRuntimeConfig): string {
  return `${JSON.stringify(policy)}\n`;
}

export type ContainmentAvailability =
  | { readonly available: true; readonly sandboxRuntime: string }
  | { readonly available: false; readonly reason: string };

let probed: Promise<ContainmentAvailability> | undefined;

/**
 * Whether this machine can contain an agent: Linux (the only verified platform; E4), and the real launch stack
 * running `true` under a minimal policy. Cached for the process; the first caller pays roughly a second. A probe
 * that timed out says nothing definite (a loaded machine), so it is not cached and the next caller probes again.
 */
export function probeContainment(): Promise<ContainmentAvailability> {
  probed ??= runProbe().then(({ result, transient }) => {
    if (transient) probed = undefined;
    return result;
  });
  return probed;
}

async function runProbe(): Promise<{ result: ContainmentAvailability; transient?: boolean }> {
  if (process.platform !== 'linux')
    return { result: { available: false, reason: `containment is verified only on Linux, not ${process.platform}` } };
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'term2-containment-probe-'));
  try {
    const policyPath = path.join(scratch, 'policy.json');
    const policy: SandboxRuntimeConfig = {
      network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
      filesystem: { denyRead: [], allowWrite: [scratch], denyWrite: [] },
    };
    await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
    const version = await run(process.execPath, [sandboxRuntimeCli(), '--version'], scratch);
    const { command, args } = containedCommand(policyPath, ['true']);
    // The probe opens no control channel; drop `--control-fd 3`, which srt refuses without the descriptor.
    const at = args.indexOf('--control-fd');
    args.splice(at, 2);
    await run(command, args, scratch);
    return { result: { available: true, sandboxRuntime: version.trim() } };
  } catch (error) {
    return {
      result: { available: false, reason: error instanceof Error ? error.message : String(error) },
      transient: error instanceof ProbeTimeout,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

class ProbeTimeout extends Error {}

/**
 * One probe step; 30 s, against roughly a second observed (E1), ends a step that hangs. srt's TMPDIR is the probe's
 * own scratch: every contained srt is PID 1 of its namespace, so concurrent probes sharing one collided on
 * `srt-mux-1-0.sock` (EADDRINUSE, seen with parallel e2e files), as runs did before they got their own (acp-runner.ts).
 */
function run(command: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 30_000, env: { ...process.env, TMPDIR: cwd } }, (error, stdout, stderr) => {
      if (error?.killed) reject(new ProbeTimeout(`${path.basename(command)} did not finish within 30 s`));
      else if (error)
        reject(new Error(`${path.basename(command)} failed: ${(stderr || error.message).trim().slice(0, 500)}`));
      else resolve(stdout);
    });
  });
}
