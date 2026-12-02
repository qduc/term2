/**
 * The Claude Code executor (docs/plans/subagents/claude-code-external-agent.md §3, §8): turns a
 * `run_subagent` launch with `executor: "claude"` into an external nested authority. It decides whether Claude Code
 * can run here (enabled, a local workspace, the user's own binary and its version, a subscription login that will not
 * expire mid-run, containment or the supervised fallback), maps the Term2 role onto Claude Code (system-prompt
 * append with the project instructions native subagents get, model, effort, the role's tools), and wires the approval
 * bridge with Claude's projection shapes.
 *
 * Guards (guard-design): `claude --version` 10 s, cached 10 min per command (Claude Code updates itself);
 * `claude auth status --json` 10 s, run before every launch, uncached (the login's expiry is what it is read for).
 * The runner's own guards are in contained-process.ts.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { ItemId } from '../../../model/index.js';
import type { DirectNestedAuthority } from '../../../session/branches.js';
import type { ExternalAgentLaunch, ExternalAgentRunner } from '../../../session/external/external-agent-port.js';
import { getAgentsInstructions } from '../../../session/prompts/environment.js';
import { buildVersion } from '../../../shared/utils/output/build-version.js';
import type { NestedRunRequest } from '../../../tools/index.js';
import { getProjectAllowReadStore } from '../../../tools/shell/sandbox/denied-read-stores.js';
import { SUBAGENT_ROLES } from '../../../tools/subagents/types.js';
import { loadRoleDefinition } from '../../subagents/role-loader.js';
import type { SubagentDefinition } from '../../subagents/types.js';
import { createApprovalBridge } from '../approval-bridge.js';
import { compareVersions } from '../antigravity.js';
import {
  CLAUDE_MAX_SLUG,
  CLAUDE_MIN_VERSION,
  CLAUDE_ROLES,
  CLAUDE_TESTED_VERSION,
  claudeContainment,
  claudeLoginProblem,
  claudePolicyRefusal,
  claudePolicyTool,
  claudeProjectSlug,
  claudeProjectionShapes,
  forbiddenClaudeEnv,
  type ClaudeAuthStatus,
} from './claude-code.js';
import { createClaudeRunner } from './claude-runner.js';
import { ENV_ALLOWLIST } from '../containment/contained-process.js';
import { describeRestoredLink } from '../containment/link-guard.js';
import { probeContainment } from '../containment/containment.js';
import { createExternalAsker } from '../external-asker.js';
import { createNetworkGrants } from '../network-grants.js';
import { quotaCooldown } from '../quota-cooldown.js';
import { bridgeServerName } from '../term2-bridge.js';
import {
  agentVersion,
  defaultStateDirectory,
  resolveCommand,
  systemAppend,
  type ExternalExecutorOptions,
  type ExternalLaunchInput,
  type ExternalPoolSpawn,
} from '../external-launch.js';
import { loadClaudeSdk, type ClaudeSdk } from './claude-sdk.js';
import { claudeBridgeTool } from './claude-bridge.js';

const AUTH_TIMEOUT_MS = 10_000;

export type ClaudeReadiness =
  | {
      readonly ok: true;
      readonly command: string;
      readonly version: string;
      readonly confined: boolean;
      readonly containment: string;
      readonly login: ClaudeAuthStatus;
      readonly sdk: ClaudeSdk;
    }
  | { readonly ok: false; readonly reason: string };

const warnedVersions = new Set<string>();

/** The environment `claude auth status` runs with: Term2's allowlist, so no key or token of Term2's reaches it. */
function scrubbedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  return env;
}

/**
 * The login, as `claude auth status --json` reports it (uncontained, so the CLI may refresh it itself; it prints no
 * token). Term2 never reads the credential file (D-C2).
 */
export function claudeAuthStatus(command: string): Promise<ClaudeAuthStatus> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['auth', 'status', '--json'],
      { timeout: AUTH_TIMEOUT_MS, env: scrubbedEnv(), cwd: os.homedir() },
      (error, stdout) => {
        try {
          resolve(JSON.parse(String(stdout)) as ClaudeAuthStatus);
        } catch {
          reject(new Error(`\`${command} auth status --json\` failed: ${error?.message ?? String(stdout).trim()}`));
        }
      },
    );
  });
}

/** Directories the CLI reads itself from: where the command and its resolved binary live, and srt's own helpers. */
function claudeBinaryReads(command: string): string[] {
  const reads = new Set([path.dirname(command)]);
  try {
    reads.add(path.dirname(realpathSync(command)));
  } catch {
    // resolved again at launch
  }
  try {
    reads.add(path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json')));
  } catch {
    // no sandbox runtime: containment is unavailable anyway
  }
  return [...reads];
}

/** Whether Claude Code can run a role here, and how: checked at each launch and by `term2 doctor claude`. */
export async function claudeReadiness(
  settings: ExternalExecutorOptions['settings'],
  options: { readonly remote?: boolean; readonly cwd?: string } = {},
): Promise<ClaudeReadiness> {
  if (options.remote) return { ok: false, reason: 'Claude Code runs only in a local workspace, not over SSH.' };
  const configured = settings.get('externalAgents.claude.command');
  const command = resolveCommand(configured);
  if (!command)
    return {
      ok: false,
      reason: `The Claude Code CLI (\`${configured}\`) was not found. Install it, or set externalAgents.claude.command.`,
    };
  const forbidden = forbiddenClaudeEnv(settings.get('externalAgents.claude.env') ?? {});
  if (forbidden.length)
    return {
      ok: false,
      reason: `externalAgents.claude.env may not set ${forbidden.join(
        ', ',
      )}: Term2 never hands Claude Code a key, a token or another API.`,
    };
  if (options.cwd && claudeProjectSlug(options.cwd).length > CLAUDE_MAX_SLUG)
    return { ok: false, reason: 'The workspace path is too long for Claude Code’s transcript directory.' };
  const sdk = await loadClaudeSdk();
  if (!sdk.ok) return { ok: false, reason: sdk.reason };
  let version: string;
  try {
    version = await agentVersion(command);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (compareVersions(version, CLAUDE_MIN_VERSION) < 0)
    return {
      ok: false,
      reason: `Claude Code ${version} is older than ${CLAUDE_MIN_VERSION}, the oldest version Term2 supports. Update it.`,
    };
  let login: ClaudeAuthStatus;
  try {
    login = await claudeAuthStatus(command);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const containment = await probeContainment();
  const confined = containment.available;
  if (!confined && settings.get('externalAgents.claude.confinement') !== 'preferred')
    return {
      ok: false,
      reason: `Claude Code cannot be contained on this machine (${containment.reason}), and externalAgents.claude.confinement is "required". Run \`term2 doctor claude\` for details.`,
    };
  // Supervised, Claude Code may refresh its own login; contained, it cannot (D-C2), so a login near expiry is refused.
  const problem = claudeLoginProblem(confined ? login : { ...login, loginExpiresAt: undefined });
  if (problem) return { ok: false, reason: problem };
  return {
    ok: true,
    command,
    version,
    confined,
    containment: confined ? 'contained' : `supervised (${containment.reason})`,
    login,
    sdk: sdk.sdk,
  };
}

/** The contained Claude runner with the sandboxed shell's read inputs; one per surface (it sweeps on creation). */
export function createClaudeCodeRunner(
  options: Pick<ExternalExecutorOptions, 'settings' | 'home' | 'stateDirectory'> & {
    readonly logger?: ExternalExecutorOptions['logger'];
  },
  command: string,
  sdk: ClaudeSdk,
): ExternalAgentRunner {
  const { settings } = options;
  const home = options.home ?? os.homedir();
  const binaryReads = claudeBinaryReads(command);
  return createClaudeRunner({
    command,
    sdk,
    binaryReads,
    clientVersion: buildVersion,
    env: settings.get('externalAgents.claude.env') ?? {},
    policy: (launch) => ({
      readPolicy: settings.get('sandbox.readPolicy'),
      allowReadExtra: [
        ...(settings.get('sandbox.allowReadExtra') ?? []),
        ...getProjectAllowReadStore(launch.cwd).load(),
        command,
      ],
      home,
    }),
    ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : defaultStateDirectory()),
    onRestored: (restored) =>
      options.logger?.warn('A contained Claude Code run changed a protected link', {
        links: restored.map(describeRestoredLink),
      }),
  });
}

/** The role framing for Claude Code: agy's, plus exactly the project instructions a native subagent gets (D-C4). */
function claudeSystemAppend(role: string, roleFile: string, cwd: string, write: boolean, background: boolean): string {
  return `${systemAppend(role, roleFile, write, background)}${getAgentsInstructions(cwd)}`;
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Only resume a transcript in this launch's project directory, not a session from another workspace. */
async function checkResume(home: string, cwd: string, id: string): Promise<void> {
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
  const transcript =
    uuid &&
    (await lstat(path.join(home, '.claude', 'projects', claudeProjectSlug(cwd), `${id}.jsonl`)).catch(() => undefined));
  if (!transcript || !transcript.isFile())
    throw new Error(
      'Claude Code no longer has this session in the current workspace; start a new run without continue_run_id.',
    );
}

export function createClaudeExecutor(options: ExternalExecutorOptions) {
  const { settings, logger } = options;
  const home = options.home ?? os.homedir();
  let runner: { readonly command: string; readonly runner: ExternalAgentRunner } | undefined;
  const runnerFor = (command: string, sdk: ClaudeSdk): ExternalAgentRunner => {
    if (runner?.command !== command)
      runner = { command, runner: createClaudeCodeRunner({ ...options, home }, command, sdk) };
    return runner.runner;
  };

  return {
    offered: (remote: boolean): boolean => settings.get('externalAgents.claude.enabled') === true && !remote,

    async routable({ role, mode, remote, getCwd }: ExternalPoolSpawn): Promise<boolean> {
      if (settings.get('externalAgents.claude.enabled') !== true || remote || quotaCooldown('claude')) return false;
      if (!CLAUDE_ROLES.has(role) || (role === 'worker' && mode !== 'background')) return false;
      const cwd = await getCwd();
      if (!cwd) return false;
      const readiness = await claudeReadiness(settings, { remote, cwd });
      return readiness.ok && readiness.confined;
    },

    async prepare(input: ExternalLaunchInput): Promise<{
      request: NestedRunRequest & { readonly input: string };
      authority: DirectNestedAuthority;
      definition: SubagentDefinition;
    }> {
      const { launch: params, mode } = input;
      if (settings.get('externalAgents.claude.enabled') !== true || input.remote)
        throw new Error('The Claude Code executor is not available in this session.');
      if (params.agent_spec || !params.role || !params.task || (params.continue_run_id && !input.resume))
        throw new Error('executor "claude" takes a role and a task, without agent_spec.');
      const role = SUBAGENT_ROLES.find((candidate) => candidate === params.role);
      if (!role || !CLAUDE_ROLES.has(role))
        throw new Error(`Claude Code runs only the explorer, reviewer and worker roles, not "${params.role}".`);
      if (role === 'worker' && (mode !== 'background' || input.pinnedWorktree !== input.workspace.root))
        throw new Error(
          input.failure ?? 'Claude Code runs workers only in the background in a pinned worktree; supply worktree.',
        );
      const definition = loadRoleDefinition(role, settings);
      const write = role === 'worker' && definition.canWrite === true;
      const cwd = input.workspace.root;
      if (input.resume) await checkResume(home, cwd, input.resume.externalSessionId);
      const readiness = await claudeReadiness(settings, { remote: input.remote, cwd });
      if (!readiness.ok) throw new Error(readiness.reason);
      // Supervised (§5.6): a person decides every call, so a run nobody watches is not offered, as for agy.
      if (!readiness.confined && mode === 'background')
        throw new Error(
          `Claude Code cannot be contained on this machine (${readiness.containment}), so it runs only in the foreground, supervised; use execution: "foreground".`,
        );
      if (compareVersions(readiness.version, CLAUDE_TESTED_VERSION) > 0 && !warnedVersions.has(readiness.version)) {
        warnedVersions.add(readiness.version);
        logger.warn('Claude Code is newer than the version Term2 was tested with', {
          version: readiness.version,
          tested: CLAUDE_TESTED_VERSION,
        });
      }
      const task = params.task;
      const model = input.pooled?.model ?? settings.get('externalAgents.claude.defaultModel');
      const configuredEffort = input.pooled?.reasoningEffort ?? definition.reasoningEffort;
      const effort = configuredEffort && EFFORTS.has(configuredEffort) ? configuredEffort : undefined;
      const bridgeServer = readiness.confined ? bridgeServerName() : undefined;
      const launch: ExternalAgentLaunch = {
        agentId: 'claude',
        role,
        prompt: task,
        systemAppend: claudeSystemAppend(role, definition.instructions, cwd, write, mode === 'background'),
        cwd,
        write,
        config: { model, ...(effort ? { effort } : {}) },
        ...(input.resume ? { resumeSessionId: input.resume.externalSessionId } : {}),
        confined: readiness.confined,
        ...(bridgeServer ? { bridgeServer } : {}),
      };
      const approve = createApprovalBridge({
        agentName: 'Claude Code',
        origin: 'claude',
        profile: claudeContainment(cwd, claudeBinaryReads(readiness.command)),
        cwd,
        confined: readiness.confined,
        mode: () => settings.get('shell.autoApproveMode'),
        ...(input.native ? { native: input.native } : {}),
        ...(input.gate ? { gate: input.gate } : {}),
        home,
        env: process.env,
        logBypass: (data) => logger.info('Claude Code request approved by policy without asking', data),
        logUnprojected: (data) => logger.warn('Claude Code request input is not a known shape; a person decides', data),
        shapes: claudeProjectionShapes(write),
        bridgeTool: (approval) =>
          (bridgeServer ? claudeBridgeTool(bridgeServer, approval) : undefined) ?? claudePolicyTool(approval),
        policyRefusal: (approval) => claudePolicyRefusal(approval, readiness.confined),
      });
      const request: NestedRunRequest & { readonly input: string } = Object.freeze({
        mode,
        ...(input.resume ? { runId: input.resume.runId } : {}),
        ...(params.name ? { name: params.name } : {}),
        role,
        input: task,
        label: task,
        instructions: launch.systemAppend,
        items: Object.freeze([
          {
            type: 'user_message' as const,
            id: randomUUID() as ItemId,
            content: [{ type: 'text' as const, text: task }],
          },
        ]),
        toolNames: Object.freeze([]),
        // The task panel shows `claude · <model>`; a supervised run says so there too.
        model: Object.freeze({ provider: 'claude', model: readiness.confined ? model : `${model} (supervised)` }),
        budget: Object.freeze({ maxModelCalls: definition.maxTurns, maxToolCalls: Number.MAX_SAFE_INTEGER }),
      });
      logger.info('Claude Code run prepared', {
        role,
        mode,
        version: readiness.version,
        containment: readiness.containment,
        model,
        ...(input.resume ? { resumes: input.resume.externalSessionId } : {}),
        ...(input.pooled ? { routedBy: 'pool' } : {}),
      });
      const authority: DirectNestedAuthority = Object.freeze({
        request,
        workspace: input.workspace,
        tools: { get: () => undefined, available: () => [] },
        role,
        label: task,
        ...(input.failure !== undefined ? { failure: input.failure } : {}),
        ...(input.report ? { report: input.report } : {}),
        external: {
          runner: runnerFor(readiness.command, readiness.sdk),
          launch,
          approve,
          ask: createExternalAsker('Claude Code', 'claude'),
          ...(readiness.confined
            ? {
                network: createNetworkGrants({
                  workspaceRoot: cwd,
                  presentation: { origin: 'claude', agentName: 'Claude Code' },
                }),
              }
            : {}),
        },
      });
      return { request, authority, definition };
    },
  };
}
