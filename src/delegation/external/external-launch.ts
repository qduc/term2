/**
 * The Antigravity executor (docs/plans/subagents/acp-external-agents.md §4.5, §4.6): turns a `run_subagent` launch
 * with `executor: "antigravity"` into an external nested authority. It decides whether agy can run here (enabled,
 * a local workspace, the binary and its version, containment or the supervised fallback), maps the Term2 role onto
 * agy (system-prompt append, model, thought level, read-only sandbox), and wires the approval bridge.
 *
 * Guards (guard-design): `agy --version` 10 s, cached 10 min per command (agy updates itself, so the answer can
 * change while Term2 runs). The runner's own guards are in acp-runner.ts.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import envPaths from 'env-paths';
import type { ItemId } from '../../model/index.js';
import type { DirectNestedAuthority } from '../../session/branches.js';
import { createExternalAsker } from './external-asker.js';
import type { ExternalAgentLaunch, ExternalAgentRunner } from '../../session/external/external-agent-port.js';
import type { ILoggingService, ISettingsService } from '../../shared/service-interfaces.js';
import { buildVersion } from '../../shared/utils/output/build-version.js';
import type { NestedRunRequest, Workspace } from '../../tools/index.js';
import { getProjectAllowReadStore } from '../../tools/shell/sandbox/denied-read-stores.js';
import { loadRoleDefinition } from '../subagents/role-loader.js';
import type { SubagentDefinition } from '../subagents/types.js';
import { SUBAGENT_ROLES } from '../../tools/subagents/types.js';
import { createAcpRunner } from './acp-runner.js';
import { ContainedRunStates } from './containment/containment-sweep.js';
import {
  ANTIGRAVITY_CONTAINMENT,
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_ROLES,
  ANTIGRAVITY_TESTED_VERSION,
  antigravityArgv,
  antigravityBridgeTool,
  antigravityLogFile,
  antigravitySessionMeta,
  antigravityThoughtLevel,
  classifyAntigravityEnd,
  compareVersions,
  writeAntigravityProfile,
} from './antigravity.js';
import { createApprovalBridge, type ApprovalBridgeOptions } from './approval-bridge.js';
import { describeRestoredLink, type RestoredLink } from './containment/link-guard.js';
import { probeContainment } from './containment/containment.js';
import { createNetworkGrants } from './network-grants.js';
import { noteQuotaExhausted, quotaCooldown } from './quota-cooldown.js';
import { BRIDGE_SCRIPT, bridgeServerName } from './term2-bridge.js';
import { createClaudeExecutor } from './claude/index.js';

const VERSION_TIMEOUT_MS = 10_000;
const VERSION_CACHE_MS = 10 * 60_000;

export type ExternalExecutorOptions = {
  readonly settings: ISettingsService;
  readonly logger: ILoggingService;
  /** Contained runs' state; must lie outside every run's writable roots (the runner refuses otherwise). */
  readonly stateDirectory?: string;
  readonly home?: string;
};

export type { ExternalExecutorId } from '../../tools/agent/run-subagent.js';
import type { ExternalExecutorId } from '../../tools/agent/run-subagent.js';

/** One `run_subagent` launch that asked for an external `executor`, or continues a run that had one. */
export type ExternalLaunchInput = {
  /** Which agent runs it; absent: Antigravity. */
  readonly executor?: ExternalExecutorId;
  readonly launch: {
    readonly role?: string;
    readonly task?: string;
    readonly agent_spec?: unknown;
    readonly continue_run_id?: string;
    readonly name?: string;
  };
  readonly mode: 'foreground' | 'background';
  /** The run's workspace: the session's, or a worker's pinned worktree. */
  readonly workspace: Workspace;
  /** A checked worker worktree path, from the direct launcher rather than model input. */
  readonly pinnedWorktree?: string;
  readonly remote: boolean;
  /** The native approval for a projected call (approval-bridge.ts step 3). */
  readonly native?: ApprovalBridgeOptions['native'];
  /** The native call's checks after approval (approval-bridge.ts step 6). */
  readonly gate?: ApprovalBridgeOptions['gate'];
  /** A continuation: the task it restarts and the agent's own session it resumes (§4.6). */
  readonly resume?: { readonly runId: string; readonly externalSessionId: string };
  /** The run settles failed with this, as a native worker whose worktree could not be pinned does. */
  readonly failure?: string;
  /** Formats a background run's completion notice. */
  readonly report?: DirectNestedAuthority['report'];
  /** A tier pool's external entry drew this run (design §4.5): its model and effort replace the defaults. */
  readonly pooled?: { readonly model: string; readonly reasoningEffort?: string };
};

export type ExternalPoolSpawn = {
  readonly role: string;
  readonly mode: 'foreground' | 'background';
  readonly remote: boolean;
  /** Where this entry would run; undefined if a required worker pin could not be made. */
  readonly getCwd: () => Promise<string | undefined>;
};

export type AntigravityReadiness =
  | {
      readonly ok: true;
      readonly command: string;
      readonly version: string;
      /** False: supervised mode (`confinement: preferred` where containment is unavailable). */
      readonly confined: boolean;
      readonly containment: string;
    }
  | { readonly ok: false; readonly reason: string };

const versionCache = new Map<string, { readonly at: number; readonly version: Promise<string> }>();
const warnedVersions = new Set<string>();

/** Resolve `command` the way a shell would: a path as given, a bare name on PATH. */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const executable = (candidate: string) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes('/')) return executable(command) ? path.resolve(command) : undefined;
  for (const directory of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

export function agentVersion(command: string): Promise<string> {
  const cached = versionCache.get(command);
  if (cached && Date.now() - cached.at < VERSION_CACHE_MS) return cached.version;
  const version = new Promise<string>((resolve, reject) => {
    execFile(command, ['--version'], { timeout: VERSION_TIMEOUT_MS }, (error, stdout, stderr) => {
      const found = /\d+\.\d+\.\d+/.exec(String(stdout))?.[0];
      if (found) resolve(found);
      else reject(new Error(`\`${command} --version\` failed: ${(stderr || error?.message || stdout).trim()}`));
    });
  });
  versionCache.set(command, { at: Date.now(), version });
  version.catch(() => versionCache.delete(command));
  return version;
}

/**
 * The runner's state directory. srt's proxy sockets live in `<state>/runs/<16 hex>/`, and a socket path must fit in
 * 107 bytes (acp-runner.ts refuses a longer one). The default data directory fits only a home of at most 8
 * characters (`/home/qduc` already overflows by 2), so it falls back to a per-user directory under /tmp. The runner
 * creates it and everything it makes beneath it 0700, and refuses one that another user owns, that is a symbolic
 * link or that has another mode (containment-sweep.ts `privateDirectory`).
 */
export function defaultStateDirectory(): { stateDirectory: string; privateRoot?: string } {
  const preferred = path.join(envPaths('term2').data, 'external-agents');
  const longest = preferred.length + '/runs/'.length + 16 + `/claude-socks-${'0'.repeat(16)}.sock`.length;
  if (longest <= 107) return { stateDirectory: preferred };
  const privateRoot = path.join('/tmp', `term2-${os.userInfo().uid}`);
  return { stateDirectory: path.join(privateRoot, 'external-agents'), privateRoot };
}

/** Whether agy can run a role here, and how: checked at each launch and by `term2 doctor antigravity`. */
export async function antigravityReadiness(
  settings: ISettingsService,
  options: { readonly remote?: boolean } = {},
): Promise<AntigravityReadiness> {
  if (options.remote) return { ok: false, reason: 'Antigravity runs only in a local workspace, not over SSH.' };
  const configured = settings.get('externalAgents.antigravity.command');
  const command = resolveCommand(configured);
  if (!command)
    return {
      ok: false,
      reason: `The Antigravity CLI (\`${configured}\`) was not found. Install it, or set externalAgents.antigravity.command.`,
    };
  let version: string;
  try {
    version = await agentVersion(command);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (compareVersions(version, ANTIGRAVITY_MIN_VERSION) < 0)
    return {
      ok: false,
      reason: `Antigravity ${version} is older than ${ANTIGRAVITY_MIN_VERSION}, the oldest version Term2 supports. Update it.`,
    };
  const containment = await probeContainment();
  if (containment.available) return { ok: true, command, version, confined: true, containment: 'contained' };
  if (settings.get('externalAgents.antigravity.confinement') === 'preferred')
    return { ok: true, command, version, confined: false, containment: `supervised (${containment.reason})` };
  return {
    ok: false,
    reason: `Antigravity cannot be contained on this machine (${containment.reason}), and externalAgents.antigravity.confinement is "required". Run \`term2 doctor antigravity\` for details.`,
  };
}

/** The role framing appended to an external agent's system prompt: the Term2 role file, told it runs on its own tools. */
export function systemAppend(role: string, roleFile: string, write: boolean, background: boolean): string {
  // The section is about Term2's ask_orchestrator tool, which agy does not have (role-loader.ts drops it likewise).
  const body = roleFile.replace(/^## Asking the orchestrator\r?\n[\s\S]*?(?=^#{1,2} |(?![\s\S]))/m, '').trim();
  return [
    `You are running as a Term2 ${role} subagent. Term2, another coding assistant, delegated the task in the user message to you and reads only your final message.`,
    'The role description below was written for Term2’s own tools. Use your equivalent tools, and skip any tool it names that you do not have.',
    write
      ? 'You may change files only inside this workspace; everything outside it is read-only for this run. Term2 approves or refuses each command, each edit and each read outside the workspace; if it refuses one, do not retry it.'
      : 'You cannot change files in this workspace: it is mounted read-only for this run. Term2 approves or refuses each command and each read outside the workspace; if it refuses one, do not retry it.',
    ...(background
      ? [
          'Only for a genuine blocker that the task, the workspace and your tools cannot resolve, ask one specific question with your question tool: it reaches the agent that delegated this task, and its answer comes back to you.',
        ]
      : []),
    body,
  ].join('\n\n');
}

/** The contained ACP runner for agy with the sandboxed shell's read inputs; one per surface (it sweeps on creation). */
export function createAntigravityRunner(
  options: Pick<ExternalExecutorOptions, 'settings' | 'home' | 'stateDirectory'> & {
    readonly logger?: ExternalExecutorOptions['logger'];
  },
  command: string,
): ExternalAgentRunner {
  const { settings } = options;
  const home = options.home ?? os.homedir();
  return createAcpRunner({
    profile: ANTIGRAVITY_CONTAINMENT,
    // agy writes its log inside its own data directory, the only place outside the workspace a run may write.
    argv: () => antigravityArgv(command, antigravityLogFile(home)),
    policy: (launch) => ({
      readPolicy: settings.get('sandbox.readPolicy'),
      allowReadExtra: [
        ...(settings.get('sandbox.allowReadExtra') ?? []),
        ...getProjectAllowReadStore(launch.cwd).load(),
        // Under `readPolicy: strict` the binary is unreadable otherwise; so are Node and the bridge's MCP server.
        command,
        process.execPath,
        BRIDGE_SCRIPT,
      ],
      home,
    }),
    ...(options.stateDirectory ? { stateDirectory: options.stateDirectory } : defaultStateDirectory()),
    env: settings.get('externalAgents.antigravity.env') ?? {},
    sessionMeta: (launch) => antigravitySessionMeta(launch.systemAppend),
    clientVersion: buildVersion,
    // A quota reply makes the pools skip agy until it resets (quota-cooldown.ts), whoever launched the run.
    classifyEnd: (stop, text) => {
      const end = classifyAntigravityEnd(stop, text);
      if (end.stop === 'quota_exhausted') noteQuotaExhausted('antigravity', end);
      return end;
    },
    onRestored: (restored) => logRestored(options.logger, restored),
  });
}

function logRestored(logger: ILoggingService | undefined, restored: readonly RestoredLink[]): void {
  logger?.warn('A contained Antigravity run changed a protected link', { links: restored.map(describeRestoredLink) });
}

/** How long after the executor is built (at startup) the crashed-run sweep starts: off the startup path. */
const STARTUP_SWEEP_DELAY_MS = 1_000;
let startupSweep = false;

/**
 * Design §5 risk 12: a Term2 killed during a contained run leaves the links that run replaced until a sweep puts them
 * back, and an agy started outside Term2 meanwhile loads the replacement. The runner sweeps when it is first used,
 * which can be days later, so with the executor enabled each Term2 process also sweeps once, shortly after startup,
 * on an unreferenced timer, and only when the state directory exists (no state, nothing to sweep).
 */
function sweepCrashedRunsSoon(options: ExternalExecutorOptions): void {
  if (startupSweep) return;
  startupSweep = true;
  setTimeout(() => {
    const { stateDirectory, privateRoot } = options.stateDirectory
      ? { stateDirectory: options.stateDirectory, privateRoot: undefined }
      : defaultStateDirectory();
    if (!existsSync(stateDirectory)) return;
    const states = new ContainedRunStates(stateDirectory, undefined, privateRoot, (restored) =>
      logRestored(options.logger, restored),
    );
    void states.sweepStale().catch(() => undefined);
  }, STARTUP_SWEEP_DELAY_MS).unref();
}

export function createExternalExecutor(options: ExternalExecutorOptions) {
  const { settings, logger } = options;
  const home = options.home ?? os.homedir();
  let runner: ExternalAgentRunner | undefined;
  const runnerFor = (command: string): ExternalAgentRunner =>
    (runner ??= createAntigravityRunner({ ...options, home }, command));
  // Both agents share the state directory, so either one enabled sweeps it.
  if (
    settings.get('externalAgents.antigravity.enabled') === true ||
    settings.get('externalAgents.claude.enabled') === true
  )
    sweepCrashedRunsSoon(options);
  const claude = createClaudeExecutor({ ...options, home });

  return {
    /** The executors `run_subagent` offers: each whose setting is on, in a local workspace. */
    offered: (remote: boolean): readonly ExternalExecutorId[] => [
      ...(settings.get('externalAgents.antigravity.enabled') === true && !remote ? (['antigravity'] as const) : []),
      ...(claude.offered(remote) ? (['claude'] as const) : []),
    ],

    /**
     * Whether this provider's tier pool entry may take the spawn (design §4.5, §4.8; D4): enabled here, supports
     * the role and mode, off quota cool-down, ready and contained (a supervised run needs a person).
     */
    async routable(provider: ExternalExecutorId, spawn: ExternalPoolSpawn) {
      if (provider === 'claude') return claude.routable(spawn);
      const { role, mode, remote } = spawn;
      if (settings.get('externalAgents.antigravity.enabled') !== true || remote) return false;
      if (!ANTIGRAVITY_ROLES.has(role) || (role === 'worker' && mode !== 'background')) return false;
      if (quotaCooldown('antigravity')) return false;
      const readiness = await antigravityReadiness(settings, { remote });
      return readiness.ok && readiness.confined;
    },

    /** The display request and the external authority for one launch; throws a reason the model reads. */
    async prepare(input: ExternalLaunchInput): Promise<{
      request: NestedRunRequest & { readonly input: string };
      authority: DirectNestedAuthority;
      definition: SubagentDefinition;
    }> {
      if (input.executor === 'claude') return claude.prepare(input);
      const { launch: params, mode } = input;
      if (settings.get('externalAgents.antigravity.enabled') !== true || input.remote)
        throw new Error('The Antigravity executor is not available in this session.');
      if (params.agent_spec || !params.role || !params.task || (params.continue_run_id && !input.resume))
        throw new Error('executor "antigravity" takes a role and a task, without agent_spec.');
      const role = SUBAGENT_ROLES.find((candidate) => candidate === params.role);
      if (!role || !ANTIGRAVITY_ROLES.has(role))
        throw new Error(`Antigravity runs only the explorer, reviewer and worker roles, not "${params.role}".`);
      const definition = loadRoleDefinition(role, settings);
      if (definition.canWrite && mode !== 'background')
        throw new Error(
          `Antigravity runs a ${role} only in the background, as Term2 does; use execution: "background".`,
        );
      const task = params.task;
      const readiness = await antigravityReadiness(settings, { remote: input.remote });
      if (!readiness.ok) throw new Error(readiness.reason);
      // Supervised mode (§4.4 step 5): a person decides every action, so a run nobody watches is not offered.
      if (!readiness.confined && mode === 'background')
        throw new Error(
          `Antigravity cannot be contained on this machine (${readiness.containment}), so it runs only in the foreground, supervised; use execution: "foreground".`,
        );
      if (
        compareVersions(readiness.version, ANTIGRAVITY_TESTED_VERSION) > 0 &&
        !warnedVersions.has(readiness.version)
      ) {
        warnedVersions.add(readiness.version);
        logger.warn('Antigravity is newer than the version Term2 was tested with', {
          version: readiness.version,
          tested: ANTIGRAVITY_TESTED_VERSION,
        });
      }
      await writeAntigravityProfile(home);
      const model = input.pooled?.model ?? settings.get('externalAgents.antigravity.defaultModel');
      const thoughtLevel = antigravityThoughtLevel(input.pooled?.reasoningEffort ?? definition.reasoningEffort);
      const cwd = input.workspace.root;
      // A read-only role's sandbox has no writable project path; a worker's has its workspace or worktree.
      const write = definition.canWrite === true;
      const bridgeServer = readiness.confined ? bridgeServerName() : undefined;
      const launch: ExternalAgentLaunch = {
        agentId: 'antigravity',
        role: role,
        prompt: task,
        systemAppend: systemAppend(role, definition.instructions, write, mode === 'background'),
        cwd,
        write,
        config: { model, ...(thoughtLevel ? { thought_level: thoughtLevel } : {}) },
        ...(input.resume ? { resumeSessionId: input.resume.externalSessionId } : {}),
        confined: readiness.confined,
        ...(bridgeServer ? { bridgeServer } : {}),
      };
      const approve = createApprovalBridge({
        agentName: 'Antigravity',
        origin: 'antigravity',
        profile: ANTIGRAVITY_CONTAINMENT,
        cwd,
        confined: readiness.confined,
        mode: () => settings.get('shell.autoApproveMode'),
        ...(input.native ? { native: input.native } : {}),
        ...(input.gate ? { gate: input.gate } : {}),
        home,
        env: process.env,
        logBypass: (data) => logger.info('Antigravity request approved by policy without asking', data),
        logUnprojected: (data) => logger.warn('Antigravity request input is not a known shape; a person decides', data),
        ...(bridgeServer ? { bridgeTool: antigravityBridgeTool(bridgeServer) } : {}),
      });
      // Shown only: the run's model, its task and no Term2 tools (the external driver runs no model loop).
      const request: NestedRunRequest & { readonly input: string } = Object.freeze({
        mode,
        ...(input.resume ? { runId: input.resume.runId } : {}),
        ...(params.name ? { name: params.name } : {}),
        role: role,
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
        // The task panel shows `agy · <model>`; a supervised run says so there too.
        model: Object.freeze({ provider: 'antigravity', model: readiness.confined ? model : `${model} (supervised)` }),
        budget: Object.freeze({ maxModelCalls: definition.maxTurns, maxToolCalls: Number.MAX_SAFE_INTEGER }),
      });
      logger.info('Antigravity run prepared', {
        role: role,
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
        role: role,
        label: task,
        ...(input.failure !== undefined ? { failure: input.failure } : {}),
        ...(input.report ? { report: input.report } : {}),
        external: {
          runner: runnerFor(readiness.command),
          launch,
          approve,
          ask: createExternalAsker(),
          // A destination the sandbox refused is asked as a native sandboxed command's is (§4.3).
          ...(readiness.confined
            ? {
                network: createNetworkGrants({
                  workspaceRoot: cwd,
                  presentation: { origin: 'antigravity', agentName: 'Antigravity' },
                }),
              }
            : {}),
        },
      });
      return { request, authority, definition };
    },
  };
}

export type ExternalExecutor = ReturnType<typeof createExternalExecutor>;
