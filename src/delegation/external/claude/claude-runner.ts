/**
 * Runs Claude Code as one contained process behind the session layer's `ExternalAgentRunner` port
 * (docs/plans/subagents/claude-code-external-agent.md §3): `contained-process.ts` owns the process, containment,
 * steering bookkeeping and shutdown ladder; `claude-session.ts` is the Agent SDK session over it. This module binds a
 * launch to its profile (the workspace's transcript directory is the only writable part of `~/.claude`), the role's
 * tools and the environment.
 */
import type { ExternalAgentLaunch, ExternalAgentRunner } from '../../../session/external/external-agent-port.js';
import { createContainedRunner, type ContainedRunnerOptions } from '../containment/contained-process.js';
import { claudeContainment, claudeEnv, claudeRoleTools } from './claude-code.js';
import type { ClaudeSdk } from './claude-sdk.js';
import { connectClaudeSession } from './claude-session.js';
import { noteQuotaExhausted } from '../quota-cooldown.js';

/** The variables the Agent SDK 0.3.333 adds to the process environment (F3); any other it passes is dropped. */
const SDK_ENV = new Set([
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_SDK_READS_SESSION_STATE',
  'BUN_ENABLE_CRASH_REPORTING',
]);

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export type ClaudeRunnerOptions = Pick<
  ContainedRunnerOptions,
  'policy' | 'stateDirectory' | 'privateRoot' | 'readyTimeoutMs' | 'onRestored'
> & {
  /** The user's own `claude`, resolved. */
  readonly command: string;
  /** Directories the CLI reads itself from, readable under the strict read policy. */
  readonly binaryReads: readonly string[];
  readonly clientVersion: string;
  /** The loaded Agent SDK (claude-sdk.ts). */
  readonly sdk: ClaudeSdk;
  /** `externalAgents.claude.env`, already checked against `forbiddenClaudeEnv`. */
  readonly env?: Readonly<Record<string, string>>;
};

export function createClaudeRunner(options: ClaudeRunnerOptions): ExternalAgentRunner {
  return createContainedRunner({
    stateDirectory: options.stateDirectory,
    ...(options.privateRoot ? { privateRoot: options.privateRoot } : {}),
    ...(options.readyTimeoutMs ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    ...(options.onRestored ? { onRestored: options.onRestored } : {}),
    policy: options.policy,
    profile: (launch: ExternalAgentLaunch) => claudeContainment(launch.cwd, options.binaryReads),
    env: { ...(options.env ?? {}), ...claudeEnv(options.clientVersion) },
    // A policy refusal is the call's result and Claude carries on (claude-session.ts), as native does.
    continuesAfterRefusal: true,
    // A quota reply makes the pools skip Claude Code until it resets (quota-cooldown.ts), whoever launched the run.
    classifyEnd: (stop) => {
      if (stop.stop === 'quota_exhausted') noteQuotaExhausted('claude', stop);
      return stop;
    },
    connect: (io) => {
      const effort = io.launch.config['effort'];
      return connectClaudeSession(io, {
        sdk: options.sdk,
        command: options.command,
        tools: claudeRoleTools(io.launch.role, io.launch.write),
        ...(effort && EFFORTS.has(effort) ? { effort: effort as 'low' } : {}),
        sdkEnv: SDK_ENV,
      });
    },
  });
}
