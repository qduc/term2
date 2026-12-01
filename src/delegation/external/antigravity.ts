/**
 * The Google Antigravity CLI (`agy`) as a contained external agent: the parts of §4.3 and §4.4 of
 * docs/plans/subagents/acp-external-agents.md that are facts about agy rather than about containment.
 * Probed on agy 1.5.20–1.5.21 (Appendix A). agy updates itself, so these are re-checked by the Appendix B recipe.
 */
import type { ContainmentProfile } from './containment.js';

/** The Term2-owned agy profile directory under `~/.gemini/antigravity-cli` (D1). */
const ANTIGRAVITY_PROFILE = 'term2';

/** agy's model API, login refresh (kept until E16 settles it) and nothing else; with `--disable-telemetry` (D6). */
const ANTIGRAVITY_HOSTS = [
  'daily-cloudcode-pa.googleapis.com',
  'aicode.googleapis.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
] as const;

export const ANTIGRAVITY_CONTAINMENT: ContainmentProfile = {
  allowedDomains: ANTIGRAVITY_HOSTS,
  // Under `sandbox.readPolicy: strict` home is unreadable; agy needs its own data, login and configuration.
  readExtra: ['~/.gemini'],
  // agy rewrites bin/agentapi before every command, so its data directory cannot be narrower (probe "narrow policy").
  writable: ['~/.gemini/antigravity-cli'],
  protectedWrites: [
    '~/.gemini/config',
    '~/.gemini/antigravity-cli/settings.json',
    '~/.gemini/antigravity-cli/skills',
    '~/.gemini/antigravity-cli/builtin',
    '~/.gemini/antigravity-cli/updater',
    '~/.gemini/antigravity-cli/plugins',
    `~/.gemini/antigravity-cli/${ANTIGRAVITY_PROFILE}/settings.json`,
  ],
  workspaceRoots: ['.agents', '.agent', '_agents', '_agent'],
};

/** The agent's argv inside containment. */
export function antigravityArgv(command: string, logFile: string): string[] {
  return [command, 'acp', '--cli_dir_name', ANTIGRAVITY_PROFILE, '--disable-telemetry', '--log-file', logFile];
}

/** `_meta` for `session/new`: the role framing, appended to agy's own system prompt (probe "bridge"). */
export function antigravitySessionMeta(systemAppend: string): Record<string, unknown> {
  return { antigravity: { systemPrompt: { append: systemAppend } } };
}
