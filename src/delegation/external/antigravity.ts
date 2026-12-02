/**
 * The Google Antigravity CLI (`agy`) as a contained external agent: the parts of §4.3 and §4.4 of
 * docs/plans/subagents/acp-external-agents.md that are facts about agy rather than about containment.
 * Probed on agy 1.5.20–1.5.21 (Appendix A). agy updates itself, so these are re-checked by the Appendix B recipe.
 */
import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExternalApproval, ExternalStop } from '../../session/external/external-agent-port.js';
import type { ContainmentProfile } from './containment/containment.js';
import { BRIDGE_TOOL_INPUTS, BRIDGE_TOOLS } from './term2-bridge.js';

/** The Term2-owned agy profile directory under `~/.gemini/antigravity-cli` (D1). */
export const ANTIGRAVITY_PROFILE = 'term2';

/** D1: every edit, command and read outside the workspace becomes a permission request Term2 answers (§4.4). */
const ANTIGRAVITY_PROFILE_SETTINGS = '{"toolPermission":"strict","allowNonWorkspaceAccess":false}\n';

/**
 * Write the Term2 profile before a launch, atomically, so what governs agy is D1's content whatever the file held
 * (a run never writes it: it is on every run's protected paths).
 */
export async function writeAntigravityProfile(home: string): Promise<void> {
  const target = path.join(home, '.gemini', 'antigravity-cli', ANTIGRAVITY_PROFILE, 'settings.json');
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temporary, ANTIGRAVITY_PROFILE_SETTINGS, { mode: 0o600 });
  await rename(temporary, target).catch(async (error: unknown) => {
    await rm(temporary, { force: true });
    throw error;
  });
}

/** agy's model API, login refresh (kept until E16 settles it) and nothing else; with `--disable-telemetry` (D6). */
const ANTIGRAVITY_HOSTS = [
  'daily-cloudcode-pa.googleapis.com',
  'aicode.googleapis.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
] as const;

export const ANTIGRAVITY_CONTAINMENT: ContainmentProfile = {
  allowedDomains: ANTIGRAVITY_HOSTS,
  // agy fetches the signed-in account's avatar at startup (live, 1.5.21); refused in every phase, it changes nothing.
  unaskedHosts: ['lh3.googleusercontent.com'],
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
  ownCredentials: ['~/.gemini/antigravity-cli/antigravity-oauth-token', '~/.gemini/jetski-standalone-oauth-token'],
  ownCredentialText: { names: ['oauth-token', 'jetski-standalone', 'antigravity-oauth'], roots: ['.gemini'] },
  // A missing protected path gets an srt placeholder that a concurrent run would share (§4.3 "Placeholders"). These
  // are created when missing so runs never share one: agy ships `builtin/plugins` and `builtin/skills` as directories,
  // so an empty one means none installed, and the profile file holds what D1 decided. The rest (`settings.json`,
  // `config`, `builtin`, `updater`) exist once agy has logged in, and agy might read an empty one as set up, so a run
  // that would share a placeholder on one waits for the run that holds it instead.
  prepare: {
    directories: ['~/.gemini/antigravity-cli/plugins', '~/.gemini/antigravity-cli/skills'],
    files: {
      [`~/.gemini/antigravity-cli/${ANTIGRAVITY_PROFILE}/settings.json`]: ANTIGRAVITY_PROFILE_SETTINGS,
    },
  },
};

/**
 * Guard: log retention. Each run gets its own `--log-file`, so the logs Term2 names accumulate in agy's data
 * directory. Keep the newest ANTIGRAVITY_LOGS_KEPT (this run's included): enough to debug the last several runs,
 * which is what the logs are read for. Only names Term2 gives (`term2-<ms>-<6 hex>.log`, regular files) are removed;
 * agy's own logs and anything else are left. A false positive loses an older run's log, nothing a run needs.
 */
const ANTIGRAVITY_LOGS_KEPT = 20;
const TERM2_LOG = /^term2-(\d+)-[0-9a-f]{6}\.log$/;

/** A new log file path for one run, after pruning Term2's older logs there; pruning never fails the launch. */
export function antigravityLogFile(home: string): string {
  const directory = path.join(home, '.gemini', 'antigravity-cli', 'log');
  try {
    const ours = readdirSync(directory)
      .map((name) => ({ name, at: Number(TERM2_LOG.exec(name)?.[1]) }))
      .filter((entry) => Number.isFinite(entry.at) && lstatSync(path.join(directory, entry.name)).isFile())
      .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
    for (const old of ours.slice(ANTIGRAVITY_LOGS_KEPT - 1)) unlinkSync(path.join(directory, old.name));
  } catch {
    // No directory yet (agy creates it), or a file that vanished: nothing to prune.
  }
  return path.join(directory, `term2-${Date.now()}-${randomBytes(3).toString('hex')}.log`);
}

/** The agent's argv inside containment. */
export function antigravityArgv(command: string, logFile: string): string[] {
  return [command, 'acp', '--cli_dir_name', ANTIGRAVITY_PROFILE, '--disable-telemetry', '--log-file', logFile];
}

/**
 * The Term2 bridge tool an agy request calls, if it is exactly one of the run's bridge server (`server`, random per
 * run). agy names a client-supplied MCP server's tool `mcp_<server>_<tool>`, titles its permission request
 * `Run <that>`, gives it kind `other`, and its input carries `toolSummary` (live, 1.5.21, probe E13); a request with a
 * command, paths or other input keys is not a bridge call.
 */
export function antigravityBridgeTool(server: string): (approval: ExternalApproval) => string | undefined {
  return (approval) => {
    if (approval.kind !== 'other' || approval.command !== undefined || approval.paths.length) return undefined;
    const name = approval.name.startsWith('Run ') ? approval.name.slice(4) : approval.name;
    const tool = BRIDGE_TOOLS.find((candidate) => name === `mcp_${server}_${candidate}`);
    const input = approval.rawInput ?? {};
    if (!tool || typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
    const keys = ['toolSummary', ...BRIDGE_TOOL_INPUTS[tool]];
    return Object.keys(input).every((key) => keys.includes(key)) ? tool : undefined;
  };
}

/** `_meta` for `session/new`: the role framing, appended to agy's own system prompt (probe "bridge"). */
export function antigravitySessionMeta(systemAppend: string): Record<string, unknown> {
  return { antigravity: { systemPrompt: { append: systemAppend } } };
}

/** The oldest agy version the probes covered (Appendix A); older ones are refused. Newer ones run with a warning. */
export const ANTIGRAVITY_MIN_VERSION = '1.5.20';
export const ANTIGRAVITY_TESTED_VERSION = '1.5.21';

/** Term2 roles agy runs (§4.5): the read-only explorer and reviewer, and the worker, background-only as native. */
export const ANTIGRAVITY_ROLES: ReadonlySet<string> = new Set(['explorer', 'reviewer', 'worker']);

/** A role's reasoning effort as agy's `thought_level` (low, medium, high, xhigh); anything else keeps agy's own. */
export function antigravityThoughtLevel(effort: string | undefined): string | undefined {
  return effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' ? effort : undefined;
}

/** `a.b.c` compared numerically; a missing part counts as 0. */
export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

const ANTIGRAVITY_SIGN_IN_HINT =
  'Antigravity is not signed in. Run `agy` once in a terminal (or `agy acp --login`) to sign in, then try again.';

/**
 * agy's outcomes that its stop reason hides (§2.2, §4.6): its quota message is an ordinary `end_turn` whose text is
 * "⚠ Individual quota reached … Resets in 4h7m38s."; a safety-filter reply is an ordinary `end_turn` too (E15); a
 * missing login is a `-32000` "Authentication required" error.
 */
export function classifyAntigravityEnd(stop: ExternalStop, text: string): ExternalStop {
  if (stop.stop === 'error' && stop.code === -32000 && /authentication required/i.test(stop.message))
    return { stop: 'error', code: -32000, message: ANTIGRAVITY_SIGN_IN_HINT };
  if (stop.stop !== 'end_turn') return stop;
  const reply = text.trim();
  if (/^⚠?\s*Individual quota reached/i.test(reply)) {
    const resetsInMs = durationMs(/Resets in\s+([0-9dhms ]+)/i.exec(reply)?.[1]);
    return {
      stop: 'quota_exhausted',
      message: reply.slice(0, 300),
      ...(resetsInMs !== undefined ? { resetsInMs } : {}),
    };
  }
  if (reply.length < 600 && SAFETY_FILTER.test(reply)) return { stop: 'filtered' };
  return stop;
}

/** E15: the wording of agy's safety-filter reply, pinned by the Phase 2 live smoke. */
const SAFETY_FILTER = /^⚠?\s*(?:This|Your) (?:request|prompt|response) (?:was|has been) (?:blocked|filtered)/i;

/** "4h7m38s" (a weekly limit may read "2d3h") as milliseconds; undefined when nothing parses. */
function durationMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of value.matchAll(/(\d+)\s*([dhms])/g)) {
    matched = true;
    total += Number(amount) * (unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1000);
  }
  return matched ? total : undefined;
}
