/**
 * `term2 doctor antigravity` (docs/plans/subagents/acp-external-agents.md §4.5): what a launch would check, each on its
 * own line, plus a live PONG run that proves the login and the network allowlist under containment.
 *
 * Guard (guard-design): the live run is bounded at 120 s (a contained session was ready in 2.6 s at most and a short
 * reply took about 9 s, Appendix A); on expiry it is cancelled and closed, and the check reports the timeout.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExternalAgentEvent, ExternalStop } from '../../session/external/external-agent-port.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import {
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_PROFILE,
  ANTIGRAVITY_TESTED_VERSION,
  compareVersions,
  writeAntigravityProfile,
} from './antigravity.js';
import { probeContainment } from './containment/containment.js';
import { antigravityReadiness, createAntigravityRunner, resolveCommand } from './external-launch.js';

const LIVE_TIMEOUT_MS = 120_000;

export type DoctorCheck = { readonly name: string; readonly ok: boolean; readonly detail: string };

export async function diagnoseAntigravity(options: {
  readonly settings: ISettingsService;
  readonly live: boolean;
  readonly home?: string;
}): Promise<DoctorCheck[]> {
  const { settings } = options;
  const home = options.home ?? os.homedir();
  const checks: DoctorCheck[] = [];
  const enabled = settings.get('externalAgents.antigravity.enabled') === true;
  checks.push({
    name: 'enabled',
    ok: enabled,
    detail: enabled
      ? 'run_subagent offers executor "antigravity"'
      : 'externalAgents.antigravity.enabled is false, so run_subagent does not offer it',
  });
  const configured = settings.get('externalAgents.antigravity.command');
  const command = resolveCommand(configured);
  checks.push({ name: 'binary', ok: Boolean(command), detail: command ?? `\`${configured}\` was not found on PATH` });
  const readiness = await antigravityReadiness(settings);
  if (command) {
    const version = readiness.ok ? readiness.version : undefined;
    checks.push({
      name: 'version',
      ok: Boolean(version),
      detail: version
        ? `${version} (supported from ${ANTIGRAVITY_MIN_VERSION}; tested ${ANTIGRAVITY_TESTED_VERSION}${
            compareVersions(version, ANTIGRAVITY_TESTED_VERSION) > 0 ? ', newer than tested' : ''
          })`
        : readiness.ok
        ? 'unknown'
        : readiness.reason,
    });
  }
  const containment = await probeContainment();
  const confinement = settings.get('externalAgents.antigravity.confinement');
  checks.push({
    name: 'containment',
    ok: containment.available || confinement === 'preferred',
    detail: containment.available
      ? `available (sandbox runtime ${containment.sandboxRuntime})`
      : `unavailable: ${containment.reason}; confinement "${confinement}" ${
          confinement === 'preferred' ? 'falls back to supervised runs' : 'means Antigravity is not offered'
        }`,
  });
  try {
    await writeAntigravityProfile(home);
    const profile = path.join(home, '.gemini', 'antigravity-cli', ANTIGRAVITY_PROFILE, 'settings.json');
    const content = JSON.parse(await readFile(profile, 'utf8')) as Record<string, unknown>;
    const strict = content.toolPermission === 'strict' && content.allowNonWorkspaceAccess === false;
    checks.push({ name: 'profile', ok: strict, detail: `${profile}: ${JSON.stringify(content)}` });
  } catch (error) {
    checks.push({ name: 'profile', ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
  if (!options.live) {
    checks.push({ name: 'login and network', ok: true, detail: 'skipped (--no-live)' });
    return checks;
  }
  if (!readiness.ok) {
    checks.push({ name: 'login and network', ok: false, detail: `not run: ${readiness.reason}` });
    return checks;
  }
  checks.push(...(await livePong(settings, home, readiness.command, readiness.confined)));
  return checks;
}

/** One short contained run that refuses every request: `session` proves the login, a PONG reply the allowlist. */
async function livePong(
  settings: ISettingsService,
  home: string,
  command: string,
  confined: boolean,
): Promise<DoctorCheck[]> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'term2-agy-doctor-'));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LIVE_TIMEOUT_MS);
  const runner = createAntigravityRunner({ settings, home }, command);
  const run = runner.start(
    {
      agentId: 'antigravity',
      role: 'explorer',
      prompt: 'Reply with exactly the word PONG and nothing else. Do not use any tools.',
      systemAppend: 'You are answering a connectivity check from Term2.',
      cwd,
      write: false,
      config: { model: settings.get('externalAgents.antigravity.defaultModel') },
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
  }
  const login: DoctorCheck = session
    ? {
        name: 'session (login, model)',
        ok: true,
        detail: `session ${session.externalSessionId} (agy ${session.agentVersion}${
          session.tier ? `, ${session.tier}` : ''
        })`,
      }
    : { name: 'session (login, model)', ok: false, detail: stopDetail(stop, abort.signal.aborted) };
  const pong = /\bPONG\b/.test(text) && stop?.stop === 'end_turn';
  return [
    login,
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
    return `quota exhausted${
      stop.resetsInMs !== undefined ? `; resets in about ${Math.ceil(stop.resetsInMs / 60_000)} min` : ''
    }`;
  if (stop.stop === 'error') return stop.message.slice(0, 500);
  return `${stop.stop}${text ? `: ${text.trim().slice(0, 200)}` : ''}`;
}
