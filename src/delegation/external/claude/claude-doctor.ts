/**
 * `term2 doctor claude` (docs/plans/subagents/claude-code-external-agent.md §3): what a launch would check, each on its
 * own line (the binary, its version, the login from `claude auth status`, containment), plus a live PONG run that
 * proves the login, the launch canary and the network allowlist under containment.
 *
 * Guard (guard-design): the live run is bounded at 120 s (a contained Haiku reply took a few seconds in the probes);
 * on expiry it is cancelled and closed, and the check reports the timeout.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExternalAgentEvent, ExternalStop } from '../../../session/external/external-agent-port.js';
import type { ISettingsService } from '../../../shared/service-interfaces.js';
import type { DoctorCheck } from '../antigravity-doctor.js';
import { compareVersions } from '../antigravity.js';
import { CLAUDE_MIN_VERSION, CLAUDE_TESTED_VERSION, claudeLoginProblem, claudeProjectSlug } from './claude-code.js';
import { claudeAuthStatus, claudeReadiness, createClaudeCodeRunner } from './claude-launch.js';
import { probeContainment } from '../containment/containment.js';
import { agentVersion, resolveCommand } from '../external-launch.js';
import { loadClaudeSdk, type ClaudeSdk } from './claude-sdk.js';

const LIVE_TIMEOUT_MS = 120_000;

export async function diagnoseClaude(options: {
  readonly settings: ISettingsService;
  readonly live: boolean;
  readonly home?: string;
}): Promise<DoctorCheck[]> {
  const { settings } = options;
  const checks: DoctorCheck[] = [];
  const enabled = settings.get('externalAgents.claude.enabled') === true;
  checks.push({
    name: 'enabled',
    ok: enabled,
    detail: enabled
      ? 'run_subagent offers executor "claude"'
      : 'externalAgents.claude.enabled is false, so run_subagent does not offer it',
  });
  const sdk = await loadClaudeSdk();
  checks.push(
    sdk.ok
      ? { name: 'agent sdk', ok: true, detail: `${sdk.version} (${sdk.location})` }
      : { name: 'agent sdk', ok: false, detail: sdk.reason },
  );
  const configured = settings.get('externalAgents.claude.command');
  const command = resolveCommand(configured);
  checks.push({ name: 'binary', ok: Boolean(command), detail: command ?? `\`${configured}\` was not found on PATH` });
  if (command) {
    const version = await agentVersion(command).catch((error: unknown) => error as Error);
    checks.push(
      typeof version === 'string'
        ? {
            name: 'version',
            ok: compareVersions(version, CLAUDE_MIN_VERSION) >= 0,
            detail: `${version} (supported from ${CLAUDE_MIN_VERSION}; tested ${CLAUDE_TESTED_VERSION}${
              compareVersions(version, CLAUDE_TESTED_VERSION) > 0 ? ', newer than tested' : ''
            })`,
          }
        : { name: 'version', ok: false, detail: version.message },
    );
    const login = await claudeAuthStatus(command).catch((error: unknown) => error as Error);
    if (login instanceof Error) checks.push({ name: 'login', ok: false, detail: login.message });
    else {
      const problem = claudeLoginProblem(login);
      checks.push({
        name: 'login',
        ok: !problem,
        detail:
          problem ??
          `${login.authMethod} (${login.subscriptionType ?? 'subscription'}), expires ${
            login.loginExpiresAt ?? 'unknown'
          }`,
      });
    }
  }
  const containment = await probeContainment();
  const confinement = settings.get('externalAgents.claude.confinement');
  checks.push({
    name: 'containment',
    ok: containment.available || confinement === 'preferred',
    detail: containment.available
      ? `available (sandbox runtime ${containment.sandboxRuntime})`
      : `unavailable: ${containment.reason}; confinement "${confinement}" ${
          confinement === 'preferred' ? 'falls back to supervised runs' : 'means Claude Code is not offered'
        }`,
  });
  if (!options.live) {
    checks.push({ name: 'session and network', ok: true, detail: 'skipped (--no-live)' });
    return checks;
  }
  const readiness = await claudeReadiness(settings);
  if (!readiness.ok) {
    checks.push({ name: 'session and network', ok: false, detail: `not run: ${readiness.reason}` });
    return checks;
  }
  checks.push(...(await livePong(settings, options.home, readiness.command, readiness.confined, readiness.sdk)));
  return checks;
}

/** One short contained run that refuses every request: `session` proves the login and the launch canary, PONG the allowlist. */
async function livePong(
  settings: ISettingsService,
  home: string | undefined,
  command: string,
  confined: boolean,
  sdk: ClaudeSdk,
): Promise<DoctorCheck[]> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'term2-claude-doctor-'));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LIVE_TIMEOUT_MS);
  const runner = createClaudeCodeRunner({ settings, ...(home ? { home } : {}) }, command, sdk);
  const run = runner.start(
    {
      agentId: 'claude',
      role: 'explorer',
      prompt: 'Reply with exactly the word PONG and nothing else. Do not use any tools.',
      systemAppend: 'You are answering a connectivity check from Term2.',
      cwd,
      write: false,
      config: { model: settings.get('externalAgents.claude.defaultModel') },
      confined,
    },
    {
      signal: abort.signal,
      approve: async () => ({ decision: 'reject', by: 'policy', reason: 'The connectivity check uses no tools.' }),
      ask: async () => 'decline',
    },
  );
  let session: Extract<ExternalAgentEvent, { type: 'session' }> | undefined;
  let text = '';
  let stop: ExternalStop | undefined;
  try {
    for await (const event of run.events) {
      if (event.type === 'session') session = event;
      else if (event.type === 'text') text += event.delta;
      else if (event.type === 'prompt_ended') {
        stop = event.result;
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    await run.close();
    await rm(cwd, { recursive: true, force: true });
    // The check's own transcript directory: nothing will ever resume it.
    await rm(path.join(home ?? os.homedir(), '.claude', 'projects', claudeProjectSlug(cwd)), {
      recursive: true,
      force: true,
    });
  }
  const pong = /\bPONG\b/.test(text) && stop?.stop === 'end_turn';
  return [
    session
      ? {
          name: 'session (login, launch check)',
          ok: true,
          detail: `session ${session.externalSessionId} (Claude Code ${session.agentVersion})`,
        }
      : { name: 'session (login, launch check)', ok: false, detail: stopDetail(stop, abort.signal.aborted) },
    {
      name: confined ? 'network (contained)' : 'network (supervised)',
      ok: pong,
      detail: pong
        ? `PONG received${confined ? ' under the composed containment policy' : ''}`
        : stopDetail(stop, abort.signal.aborted, text),
    },
  ];
}

function stopDetail(stop: ExternalStop | undefined, timedOut: boolean, text = ''): string {
  if (timedOut) return `no answer within ${LIVE_TIMEOUT_MS / 1000} s`;
  if (!stop) return 'the run ended without a result';
  if (stop.stop === 'quota_exhausted')
    return `plan limit reached${
      stop.resetsInMs !== undefined ? `; resets in about ${Math.ceil(stop.resetsInMs / 60_000)} min` : ''
    }`;
  if (stop.stop === 'error') return stop.message.slice(0, 500);
  return `${stop.stop}${text ? `: ${text.trim().slice(0, 200)}` : ''}`;
}
