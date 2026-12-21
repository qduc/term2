import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { resolveSettingsDirectory } from '../../../config/settings/settings-path.js';
import type { ClientApiError, LaunchEnvironmentProof } from '../../../protocol/client-api/client-api-schema.js';
import { resolvedStorePath } from '../store-paths.js';

/**
 * The environment an auto-started daemon gets from the client that starts it (D014).
 *
 * The rule: forward what term2's own host-side code reads (settings env overrides, provider endpoints and
 * credential homes, logging switches, paths, the Node runtime and network setup), by exact name or by one
 * of the provider prefixes in `isForwardedDaemonEnvKey`. Nothing else: the daemon outlives the client and
 * serves later clients from other shells, whose ambient environment never replaces it (item 9).
 *
 * Deliberately not forwarded:
 * - Per-launch posture (`DAEMON_LAUNCH_ONLY_ENV_KEYS`). A client sends what these set with each
 *   `session.launch` (`launch-overrides.ts`). Only `TERM2_SHOW_REVIEW` was forwarded on `main` (via the
 *   `TERM2_*` prefix); `SHELL_AUTO_APPROVE_MODE` and `SANDBOX_ENABLED` matched no rule and are listed so a
 *   future prefix cannot forward them. A daemon started directly with them in its own environment uses
 *   them as defaults for clients that send none: unchanged, and a deliberate act of whoever starts it.
 * - The client's terminal identity (`TERM_PROGRAM`, `TMUX`, `COLORFGBG`, `SSH_*`): the client reads them.
 * - `SSH_AUTH_SOCK`: SSH sessions stay in-process; per-client forwarding is worth-revisiting item 6.
 *
 * A new `process.env` read in host-side code needs an entry here, or the daemon silently runs without it
 * (a dropped `CODEX_HOME` made Codex read `~/.codex`, which can hold another account's login).
 */
const FORWARDED_DAEMON_ENV_KEYS = [
  // Process basics and locale.
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  // Scratch and XDG roots.
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  // Node runtime. NODE_COMPILE_CACHE saves about 200 ms of every cold daemon start.
  'NODE_ENV',
  'NODE_COMPILE_CACHE',
  // Logging (settings-env, logging-service).
  'LOG_LEVEL',
  'LOG_CATEGORIES',
  'LOG_SAMPLE_RATE',
  'LOG_VERBOSE_PAYLOADS',
  'LOG_FILE_OPERATIONS',
  'DISABLE_LOGGING',
  'DEBUG_LOGGING',
  'DEBUG_BASH_TOOL',
] as const;

/** Read from the environment by `buildEnvOverrides`, but a launch choice: sent per launch, never inherited. */
const DAEMON_LAUNCH_ONLY_ENV_KEYS: ReadonlySet<string> = new Set([
  'SHELL_AUTO_APPROVE_MODE',
  'SANDBOX_ENABLED',
  'TERM2_SHOW_REVIEW',
  'TERM2_SUPERVISED',
]);

function isForwardedDaemonEnvKey(key: string): boolean {
  return !DAEMON_LAUNCH_ONLY_ENV_KEYS.has(key) && (key.startsWith('TERM2_') || isHostEnvironmentKey(key));
}

export function buildDaemonEnv(
  source: NodeJS.ProcessEnv,
  overrides: { conversationsDir?: string; socketPath?: string },
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of FORWARDED_DAEMON_ENV_KEYS) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && isForwardedDaemonEnvKey(key)) out[key] = value;
  }
  if (overrides.conversationsDir) out['TERM2_CONVERSATIONS_DIR'] = overrides.conversationsDir;
  if (overrides.socketPath) out['TERM2_DAEMON_SOCKET'] = overrides.socketPath;
  return out;
}

const HOST_PATHS = new Set([
  'HOME',
  'CODEX_HOME',
  'CHATGPT_LOCAL_HOME',
  'GROK_HOME',
  'CLAUDE_CONFIG_DIR',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'TERM2_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
]);

const DAEMON_PATH_KEYS = [
  ...HOST_PATHS,
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_COMPILE_CACHE',
  'TERM2_SETTINGS_DIR',
  'TERM2_CONVERSATIONS_DIR',
  'TERM2_DAEMON_DIR',
  'TERM2_DAEMON_SOCKET',
  'TERM2_CACHE_DIR',
  'TERM2_SESSION_INDEX_PATH',
  'TERM2_TEST_DB_DIR',
  'TERM2_TEST_LOG_DIR',
  'TERM2_NESTED_CALL_LOG',
] as const;

/** Pin paths consumed by the host to the launch directory, before the standalone daemon moves. */
export function anchorDaemonEnvironmentPaths(env: NodeJS.ProcessEnv, launchDirectory: string): void {
  for (const key of DAEMON_PATH_KEYS) {
    let value = env[key];
    if (key === 'TERM2_SETTINGS_DIR' || key === 'TERM2_DAEMON_DIR' || key === 'TERM2_DAEMON_SOCKET') {
      value = value?.trim();
    }
    if (value && !path.isAbsolute(value)) {
      // Unlike path.resolve, prefixing keeps traversal through symlinks intact.
      value = `${launchDirectory}${path.sep}${value}`;
    }
    if (value !== undefined) env[key] = value;
  }
}

const HOST_ENVIRONMENT = new Set([
  'CODEX_BASE_URL',
  'GROK_BASE_URL',
  'OPENROUTER_BASE_URL',
  'OPENROUTER_REFERRER',
  'OPENROUTER_TITLE',
  'FIRECRAWL_BASE_URL',
  'SEARXNG_BASE_URL',
  'WEB_SEARCH_PROVIDER',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'NODE_OPTIONS',
  'TERM2_GROK_API',
]);

function isHostEnvironmentKey(key: string): boolean {
  return (
    HOST_PATHS.has(key) ||
    HOST_ENVIRONMENT.has(key) ||
    key.endsWith('_API_KEY') ||
    /^(?:OPENAI|ANTHROPIC|GOOGLE|GEMINI)_/.test(key)
  );
}

function resolvedSettingsDir(env: NodeJS.ProcessEnv): string {
  const settingsDir = env.TERM2_SETTINGS_DIR?.trim() || resolveSettingsDirectory({ env, homeDir: env.HOME });
  return resolvedStorePath(settingsDir);
}

/** Older clients sent one aggregate digest of a narrower set; keep their original guard intact. */
function legacyLaunchEnvironmentSnapshot(env: NodeJS.ProcessEnv): string {
  const values = Object.keys(env)
    .filter((key) => isHostEnvironmentKey(key) && env[key] !== undefined)
    .sort()
    .map((key) => {
      const value = env[key]!;
      return [key, value && HOST_PATHS.has(key) ? path.resolve(value) : value];
    });
  return JSON.stringify([resolvedSettingsDir(env), values]);
}

/** Inherited tool defaults and client-only choices are not launch admission inputs. */
const NOT_COMPARED = new Set([
  // Neither the daemon's executable lookup nor its shell/MCP children adopt a later client's PATH.
  'PATH',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TERM',
  // Ambient temp roots vary between wrappers (e.g. systemd/web setting TMPDIR=/tmp vs an unset shell).
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM2_DAEMON_MODE',
  'TERM2_IN_PROCESS',
  'TERM2_DAEMON_SOCKET', // Already selected and ownership-checked by the client.
  'TERM2_CONTROL_HANDOFF_LEASE',
  'TERM2_EXIT_CONFIRM_WINDOW_MS',
  'TERM2_HARNESS_IDLE_PATH',
  'TERM2_TEST_CURSOR_PATH',
]);

function isComparedKey(key: string): boolean {
  return (
    !NOT_COMPARED.has(key) &&
    (isForwardedDaemonEnvKey(key) || FORWARDED_DAEMON_ENV_KEYS.some((forwarded) => key === forwarded))
  );
}

function launchEnvironmentInputs(source: NodeJS.ProcessEnv, conversationsDir: string): ReadonlyMap<string, string> {
  const env = { ...source };
  anchorDaemonEnvironmentPaths(env, process.cwd());
  env.TERM2_SETTINGS_DIR = resolvedSettingsDir(env);
  env.TERM2_CONVERSATIONS_DIR = conversationsDir;
  const inputs = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && isComparedKey(key)) inputs.set(key, value);
  }
  return inputs;
}

function digest(data: string, nonce: string): Buffer {
  return createHmac('sha256', Buffer.from(nonce, 'hex')).update(data).digest();
}

/** Owner-only Unix hello: a client nonce and per-input digests, never logged or persisted. */
export function createLaunchEnvironmentProof(env: NodeJS.ProcessEnv, conversationsDir: string): LaunchEnvironmentProof {
  const nonce = randomBytes(16).toString('hex');
  const inputs = launchEnvironmentInputs(env, conversationsDir);
  return {
    nonce,
    digests: Object.fromEntries(
      [...inputs].map(([key, value]) => [key, digest(JSON.stringify([key, value]), nonce).toString('hex')]),
    ),
  };
}

/** Freeze host inputs at startup. On mismatch, disclose names only, not values or digests. */
export function captureLaunchEnvironmentCheck(env: NodeJS.ProcessEnv, conversationsDir: string) {
  const inputs = launchEnvironmentInputs(env, conversationsDir);
  const legacySnapshot = legacyLaunchEnvironmentSnapshot(env);
  return (proof: LaunchEnvironmentProof): ClientApiError | undefined => {
    if (typeof proof === 'string') {
      return timingSafeEqual(digest(legacySnapshot, proof.slice(0, 32)), Buffer.from(proof.slice(32), 'hex'))
        ? undefined
        : mismatchError([]);
    }
    const keys = new Set([...inputs.keys(), ...Object.keys(proof.digests)]);
    const differing = [...keys].filter((key) => {
      const own = inputs.get(key);
      const offered = Object.hasOwn(proof.digests, key) ? proof.digests[key] : undefined;
      return (
        own === undefined ||
        offered === undefined ||
        !timingSafeEqual(digest(JSON.stringify([key, own]), proof.nonce), Buffer.from(offered, 'hex'))
      );
    });
    return differing.length
      ? mismatchError(differing.filter((key) => /^[A-Z_][A-Z0-9_]*$/i.test(key) && isComparedKey(key)).sort())
      : undefined;
  };
}

function mismatchError(differingKeys: string[]): ClientApiError {
  return {
    code: 'forbidden',
    message:
      'the running term2 daemon has a different launch environment' +
      (differingKeys.length ? ` (${differingKeys.join(', ')})` : '') +
      '; use the matching shell or stop it with `term2 daemon stop` before retrying',
    ...(differingKeys.length ? { details: { differingKeys } } : {}),
  };
}
