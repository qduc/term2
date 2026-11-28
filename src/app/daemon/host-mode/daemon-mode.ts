/**
 * Which host a local launcher uses (Step 14f, D017). Since the flip every local surface
 * (TUI, headless, `term2 serve`/`term2-web`, ACP, and through the TUI the control socket and
 * Discord) is a client of the singleton daemon by default. In-process mode stays as the
 * escape hatch: `--in-process`, `TERM2_IN_PROCESS=1`, or the pre-flip opt-out
 * `TERM2_DAEMON_MODE=0`, and an in-process request always wins.
 *
 * Some launches fall back to in-process with a stated reason:
 * - the daemon cannot serve them: SSH sessions, a custom `term2 serve` issuer or audience,
 *   and platforms without Unix domain sockets;
 * - the daemon would serve them differently from today: ACP v1 clients (worth-revisiting
 *   item 11). `TERM2_DAEMON_MODE=1` sends these to the daemon anyway, accepting the gap.
 */
import process from 'node:process';
import { parseBooleanEnv } from '../../../config/settings/settings-env.js';
import { resolveDaemonPaths } from '../daemon-paths.js';

/** Pure: whether the environment asks for the in-process escape hatch. */
function inProcessRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanEnv(env['TERM2_IN_PROCESS']) || env['TERM2_DAEMON_MODE'] === '0';
}

/**
 * Why this platform cannot use the daemon at all, or null. The daemon's only local transport
 * is a Unix domain socket owned by the current uid (`spec/transport-unix.md` §1).
 */
function daemonPlatformUnsupported(platform: NodeJS.Platform = process.platform): string | null {
  return platform === 'win32' ? 'the daemon needs Unix domain sockets, which this platform lacks' : null;
}

/** Whether a local launcher should use the daemon, before any surface-specific fallback. */
export function daemonModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !inProcessRequested(env) && daemonPlatformUnsupported() === null;
}

/**
 * `TERM2_DAEMON_MODE=1`: use the daemon even where the default keeps in-process behaviour for
 * parity (ACP v1). It cannot override a fallback the daemon has no way to serve.
 */
export function daemonModeForced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['TERM2_DAEMON_MODE'] === '1' && daemonModeEnabled(env);
}

/** Usable `sun_path` bytes: 108 on Linux and 104 on macOS, each including the terminating NUL. */
const MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;

/**
 * Why this launch cannot reach a daemon at all, or null: no Unix sockets here, or a socket path
 * the kernel would refuse (a deep state directory, a long XDG_RUNTIME_DIR). The launch then runs
 * in-process with this reason instead of failing on an obscure EINVAL.
 */
export function daemonUnavailableReason(
  options: { readonly conversationsDir?: string; readonly stateDir?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const platform = daemonPlatformUnsupported();
  if (platform) return platform;
  const { socketPath } = resolveDaemonPaths({ ...options, env });
  const bytes = Buffer.byteLength(socketPath);
  return bytes > MAX_SOCKET_PATH_BYTES
    ? `the daemon socket path is longer than a Unix socket allows (${bytes} bytes): ${socketPath}`
    : null;
}

/** Hint appended to daemon connection failures, so the escape hatch is discoverable where it is needed. */
export const IN_PROCESS_HINT = 'run with --in-process (or TERM2_IN_PROCESS=1) to use an in-process host instead';

/**
 * Pure: removes the global `--in-process` flag, which any command accepts (the subcommand
 * parsers never see it). Tokens after `--` are prompt text and stay.
 */
export function takeInProcessFlag(argv: readonly string[]): { readonly argv: string[]; readonly inProcess: boolean } {
  const end = argv.indexOf('--');
  const head = end === -1 ? argv : argv.slice(0, end);
  const kept = head.filter((token) => token !== '--in-process');
  return { argv: [...kept, ...(end === -1 ? [] : argv.slice(end))], inProcess: kept.length !== head.length };
}
