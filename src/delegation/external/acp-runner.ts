/**
 * Runs an external ACP agent (agy) as one contained process and implements the session layer's
 * `ExternalAgentRunner` port (docs/plans/subagents/acp-external-agents.md §4.3, §4.6). The process lifecycle,
 * containment, steering bookkeeping and shutdown ladder are `contained-process.ts`'s; this module is the ACP session
 * over that process, and the Term2 bridge's FIFOs in the run's private directory.
 */
import type { ExternalAgentLaunch, ExternalStop } from '../../session/external/external-agent-port.js';
import { connectAcpSession, type AcpPromptResult, type AcpSession } from './acp-session.js';
import { openTerm2Bridge, type Term2Bridge } from './term2-bridge.js';
import {
  createContainedRunner,
  type AgentConnection,
  type ContainedRunnerOptions,
} from './containment/contained-process.js';
import type { ContainmentProfile } from './containment/containment.js';
import type { ExternalAgentRunner } from '../../session/external/external-agent-port.js';

export type AcpRunnerOptions = Omit<ContainedRunnerOptions, 'profile' | 'connect'> & {
  readonly profile: ContainmentProfile;
  /** The agent's argv for one launch; argv[0] is found on PATH. */
  readonly argv: (launch: ExternalAgentLaunch) => readonly string[];
  /** Agent-specific `_meta` for the session (the system-prompt extension). */
  readonly sessionMeta?: (launch: ExternalAgentLaunch) => Readonly<Record<string, unknown>> | undefined;
  readonly clientVersion: string;
};

export function createAcpRunner(options: AcpRunnerOptions): ExternalAgentRunner {
  return createContainedRunner({
    ...options,
    profile: () => options.profile,
    connect: ({ launch, host, spawn, emit, runDirectory }): AgentConnection => {
      const child = spawn(options.argv(launch));
      let bridge: Term2Bridge | undefined;
      const acp: AcpSession = connectAcpSession(child.stdin!, child.stdout!, launch.cwd, {
        event: emit,
        approve: (request) => host.approve(request),
        ask: (question) => host.ask(question),
      });
      return {
        open: async () => {
          // In the run's private directory, so close() removes it with the run (closed first).
          if (host.bridge && launch.bridgeServer && runDirectory)
            bridge = await openTerm2Bridge({ runDirectory, name: launch.bridgeServer, host: host.bridge });
          const meta = options.sessionMeta?.(launch);
          return acp.open({
            cwd: launch.cwd,
            config: launch.config,
            clientVersion: options.clientVersion,
            ...(launch.resumeSessionId ? { resumeSessionId: launch.resumeSessionId } : {}),
            ...(meta ? { meta } : {}),
            ...(bridge ? { mcpServers: [bridge.server] } : {}),
          });
        },
        prompt: async (text) => outcomeFor(await acp.prompt(text)),
        cancel: () => void acp.cancel(),
        close: () => acp.close(),
        dispose: () => bridge?.close(),
      };
    },
  });
}

function outcomeFor(result: AcpPromptResult) {
  const stop: ExternalStop = { stop: result.stopReason };
  const usage = result.usage;
  return {
    stop,
    ...(usage
      ? {
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedReadTokens: usage.cachedReadTokens ?? 0,
            thoughtTokens: usage.thoughtTokens ?? 0,
          },
        }
      : {}),
  };
}
