import { createHmac } from 'node:crypto';
import { resolveSettingsDirectory } from '../../../config/settings/settings-path.js';
import { resolvedStorePath } from '../store-paths.js';

const HOST_ENVIRONMENT = new Set([
  'CODEX_HOME',
  'CODEX_BASE_URL',
  'CHATGPT_LOCAL_HOME',
  'GROK_HOME',
  'GROK_BASE_URL',
  'CLAUDE_CONFIG_DIR',
  'OPENROUTER_BASE_URL',
  'OPENROUTER_REFERRER',
  'OPENROUTER_TITLE',
  'FIRECRAWL_BASE_URL',
  'SEARXNG_BASE_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'TERM2_GROK_API',
  'TERM2_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
]);

function isHostEnvironmentKey(key: string): boolean {
  return HOST_ENVIRONMENT.has(key) || /(?:_API_KEY$|^(?:OPENAI|ANTHROPIC|GOOGLE|GEMINI)_)/.test(key);
}

/** Local Unix handshake only; never persist or log credential values or their fingerprint. */
export function launchEnvironmentFingerprint(env: NodeJS.ProcessEnv, daemonId: string): string {
  const settingsDir = env.TERM2_SETTINGS_DIR?.trim() || resolveSettingsDirectory({ env, homeDir: env.HOME });
  const values = Object.keys(env)
    .filter((key) => isHostEnvironmentKey(key) && env[key] !== undefined)
    .sort()
    .map((key) => [key, env[key]]);
  return createHmac('sha256', daemonId)
    .update(JSON.stringify([resolvedStorePath(settingsDir), env.HOME ?? '', values]))
    .digest('hex');
}
