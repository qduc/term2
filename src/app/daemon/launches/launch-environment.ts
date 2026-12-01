import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { resolveSettingsDirectory } from '../../../config/settings/settings-path.js';
import { resolvedStorePath } from '../store-paths.js';

/**
 * The environment an auto-started daemon gets from the client that starts it (D014).
 *
 * The rule: forward what term2's own host-side code reads (settings env overrides, provider endpoints and
 * credential homes, logging switches, paths, the Node runtime and network setup), by exact name or by one
 * of the provider prefixes in `isForwardedDaemonEnvKey`. Nothing else: the daemon outlives the client and
 * serves later clients from other shells, which never reach it (worth-revisiting item 9).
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

/** Pin paths consumed by the host to the launch directory, before the standalone daemon moves. */
export function anchorDaemonEnvironmentPaths(env: NodeJS.ProcessEnv, launchDirectory: string): void {
  for (const key of ['TERM2_SETTINGS_DIR', 'TERM2_DAEMON_DIR', 'TERM2_DAEMON_SOCKET']) {
    if (env[key] !== undefined) env[key] = env[key].trim();
  }
  for (const key of [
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
  ]) {
    const value = env[key];
    if (value && !path.isAbsolute(value)) {
      // Unlike path.resolve, prefixing keeps traversal through symlinks intact.
      env[key] = `${launchDirectory}${path.sep}${value}`;
    }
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

function launchEnvironmentSnapshot(env: NodeJS.ProcessEnv): string {
  const settingsDir = env.TERM2_SETTINGS_DIR?.trim() || resolveSettingsDirectory({ env, homeDir: env.HOME });
  const values = Object.keys(env)
    .filter((key) => isHostEnvironmentKey(key) && env[key] !== undefined)
    .sort()
    .map((key) => {
      const value = env[key]!;
      return [key, value && HOST_PATHS.has(key) ? path.resolve(value) : value];
    });
  return JSON.stringify([resolvedStorePath(settingsDir), values]);
}

function digest(snapshot: string, nonce: string): Buffer {
  return createHmac('sha256', Buffer.from(nonce, 'hex')).update(snapshot).digest();
}

/** Owner-only Unix hello: a client nonce and digest, never logged or persisted. */
export function createLaunchEnvironmentProof(env: NodeJS.ProcessEnv): string {
  const nonce = randomBytes(16).toString('hex');
  return nonce + digest(launchEnvironmentSnapshot(env), nonce).toString('hex');
}

/** Freeze host inputs at startup; answer only whether the client's proof matches. */
export function captureLaunchEnvironmentCheck(env: NodeJS.ProcessEnv): (proof: string) => boolean {
  const snapshot = launchEnvironmentSnapshot(env);
  return (proof) => timingSafeEqual(digest(snapshot, proof.slice(0, 32)), Buffer.from(proof.slice(32), 'hex'));
}
