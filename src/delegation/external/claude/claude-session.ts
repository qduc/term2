/**
 * One Claude Code session over the Claude Agent SDK, which `claude-sdk.ts` loads beforehand (this module imports only
 * its types, so `connect` spawns synchronously) (docs/plans/subagents/claude-code-external-agent.md §3). It pins the `query()`
 * options that make every tool call reach Term2 (§4.1), turns SDK messages into port events, turns `canUseTool` into
 * `host.approve` / `host.ask`, and runs the two canaries:
 *
 * - **Launch canary** (§4.2): the initialize answer and every `system/init` must show permission mode `default`, Term2's
 *   hooks applied, a first-party subscription login (`apiKeySource: none`), no MCP server but the run's own, only
 *   offered tools, and only built-in plugins. Otherwise the run fails before (or as soon as) anything else happens.
 * - **Run canary** (§4.3): every successful or accepted tool result must have a Term2 allow. Claude Code reporting
 *   that it ran a tool without one, or that it started or moved work to the background, fails the run.
 *
 * It decides nothing itself: what the agent may do is the host's `approve`. An approval returns the exact input
 * Term2 judged as `updatedInput`, never `updatedPermissions`, so Claude Code remembers no rule.
 */
import { randomUUID } from 'node:crypto';
import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  ExternalApproval,
  ExternalQuestion,
  ExternalStop,
} from '../../../session/external/external-agent-port.js';
import type { AgentConnection, ConnectIo, PromptOutcome } from '../containment/contained-process.js';
import { Deferred, EventQueue } from '../../../shared/lib/async-primitives.js';
import { redactAgentTokens, redactTokensDeep } from '../../../shared/lib/agent-token-redaction.js';
import type { ClaudeSdk } from './claude-sdk.js';
import { claudeBridgeTool, claudeBridgeToolNames, createClaudeBridge } from './claude-bridge.js';
import {
  CLAUDE_TOOL_ALIASES,
  NO_CLAUDE_SPEND,
  classifyClaudeEnd,
  claudeTurnUsage,
  claudeToolKind,
  claudeToolPaths,
  type ClaudeTurnEnd,
} from './claude-code.js';

export type ClaudeSessionOptions = {
  /** The loaded SDK (claude-sdk.ts). */
  readonly sdk: ClaudeSdk;
  /** The user's own `claude` (resolved path); never the SDK's bundled binary. */
  readonly command: string;
  /** The tools the role is offered. */
  readonly tools: readonly string[];
  /** `effort` for the session, when the role sets one. */
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Variables the SDK may add to the process environment (it adds its entrypoint and version). */
  readonly sdkEnv: ReadonlySet<string>;
};

/** A run's failure that no prompt outcome carries: the canaries, and a credential in a tool call. */
class ClaudeRunFailure extends Error {}

const ASK_EVERY_CALL: HookCallback = async () => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
});

export function connectClaudeSession(io: ConnectIo, options: ClaudeSessionOptions): AgentConnection {
  const { launch, host } = io;
  const bridgeName = launch.confined && host.bridge ? launch.bridgeServer : undefined;
  const bridge =
    bridgeName && host.bridge ? createClaudeBridge(options.sdk, bridgeName, host.bridge, host.signal) : undefined;
  const bridgeTools = bridgeName ? new Set(claudeBridgeToolNames(bridgeName)) : undefined;
  const input = new EventQueue<SDKUserMessage>();
  // A prompt's uuid and the outcome it settles with; a `result` settles every prompt it consumed.
  const pending = new Map<string, Deferred<PromptOutcome>>();
  // The reply actually returned to the SDK, keyed by tool use ID. A pending callback is not an allow.
  const allowed = new Map<string, boolean>();
  // canUseTool answers still open: a cancel or a canary failure answers them `deny` at once.
  const open = new Set<(result: PermissionResult) => void>();
  let failure: ClaudeRunFailure | undefined;
  let checkedInit = false;
  let checkedBridge = false;
  let bridgeTurn = 0;
  let sessionReported = false;
  // This turn's signals for classifyClaudeEnd.
  let turn = { assistantError: undefined as string | undefined, rejectedResetsAt: undefined as number | undefined };
  let interruptedBy: 'cancel' | 'refusal' | undefined;
  let lastText = '';
  // The process's tokens at the last `result` (`modelUsage` is cumulative), so each turn reports only its own.
  let spent = NO_CLAUDE_SPEND;

  const clearBridge = (): void => {
    bridgeTurn++;
    bridge?.clear();
  };

  const denyOpen = (message: string): void => {
    for (const answer of open) answer({ behavior: 'deny', message, interrupt: true });
  };

  const fail = (message: string): void => {
    if (failure) return;
    failure = new ClaudeRunFailure(message);
    clearBridge();
    denyOpen('The run was stopped.');
    for (const prompt of pending.values()) prompt.reject(failure);
    pending.clear();
    // The process is shut down by the driver's close(), which the failed prompt starts.
    void q.interrupt().catch(() => undefined);
  };

  const canUseTool: CanUseTool = (toolName, toolInput, context) =>
    new Promise<PermissionResult>((resolve) => {
      if (failure) return resolve({ behavior: 'deny', message: 'The run was stopped.', interrupt: true });
      const { toolUseID, signal } = context;
      allowed.set(toolUseID, false);
      const abort = (): void => answer({ behavior: 'deny', message: 'The call was cancelled.', interrupt: true });
      const answer = (result: PermissionResult): void => {
        if (!open.delete(answer)) return;
        signal.removeEventListener('abort', abort);
        allowed.set(toolUseID, result.behavior === 'allow');
        resolve(result);
      };
      open.add(answer);
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      decide(toolName, toolInput, context).then(answer, (error: unknown) =>
        answer({ behavior: 'deny', message: error instanceof Error ? error.message : String(error), interrupt: true }),
      );
    });

  const decide = async (
    toolName: string,
    toolInput: Record<string, unknown>,
    context: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> => {
    const callId = context.toolUseID;
    if (!checkedInit) return { behavior: 'deny', message: 'Term2 has not checked this session yet.', interrupt: true };
    // The judged input is a copy no one else holds; it is what runs (updatedInput), so what ran is what was judged.
    const judged = structuredClone(toolInput);
    if (JSON.stringify(redactTokensDeep(judged)) !== JSON.stringify(judged))
      return { behavior: 'deny', message: 'Term2 refuses a call that carries a credential token.' };
    const approval: ExternalApproval = {
      agentCallId: callId,
      kind: claudeToolKind(toolName),
      name: toolName,
      ...(toolName === 'Bash' && typeof judged.command === 'string' ? { command: judged.command } : {}),
      paths: claudeToolPaths(judged),
      cwd: launch.cwd,
      rawInput: judged,
      ...(context.mcpServer ? { mcpServer: context.mcpServer } : {}),
    };
    const mcp = toolName.startsWith('mcp__') || context.mcpServer !== undefined;
    const bridgeTool =
      mcp && checkedBridge && bridgeName && pending.size ? claudeBridgeTool(bridgeName, approval) : undefined;
    if (mcp && !bridgeTool) return { behavior: 'deny', message: 'Term2 did not configure this MCP tool.' };
    if (toolName === 'AskUserQuestion') return askQuestion(judged, callId);
    const approvedTurn = bridgeTurn;
    const decision = await host.approve(approval);
    if (decision.decision === 'approve') {
      if (
        bridgeTool &&
        (!checkedBridge || bridgeTurn !== approvedTurn || !bridge?.authorize(bridgeTool, judged, context.signal))
      )
        return { behavior: 'deny', message: 'Term2 could not authorize this bridge call.' };
      return { behavior: 'allow', updatedInput: judged, toolUseID: callId };
    }
    // A person's refusal, or the refusal limit, ends the turn as agy's does; a policy refusal is the call's result
    // and Claude carries on, as a native call's refusal does.
    const ends = decision.by !== 'policy' || decision.stop === true;
    if (ends) interruptedBy = 'refusal';
    return {
      behavior: 'deny',
      message: decision.reason ?? `Term2 refused ${toolName}.`,
      ...(ends ? { interrupt: true } : {}),
      toolUseID: callId,
    };
  };

  const askQuestion = async (judged: Record<string, unknown>, callId: string): Promise<PermissionResult> => {
    const entries = Array.isArray(judged.questions) ? (judged.questions as unknown[]) : [];
    const questions = entries.flatMap((entry, index) => {
      if (!entry || typeof entry !== 'object') return [];
      const record = entry as { question?: unknown; options?: unknown };
      if (typeof record.question !== 'string') return [];
      const labels = Array.isArray(record.options)
        ? record.options.flatMap((option) =>
            option && typeof (option as { label?: unknown }).label === 'string'
              ? [(option as { label: string }).label]
              : [],
          )
        : [];
      return [
        {
          id: `q${index}`,
          title: record.question,
          ...(labels.length ? { choices: labels.map((label) => ({ id: label, title: label })) } : {}),
          freeText: true,
        },
      ];
    });
    if (!questions.length) return { behavior: 'deny', message: 'Term2 could not read the question.' };
    const question: ExternalQuestion = { agentCallId: callId, questions };
    const answer = await host.ask(question);
    if (answer === 'decline') return { behavior: 'deny', message: 'The user declined to answer.' };
    const answers: Record<string, string> = {};
    for (const entry of questions) if (answer[entry.id] !== undefined) answers[entry.title] = answer[entry.id]!;
    return { behavior: 'allow', updatedInput: { ...judged, answers }, toolUseID: callId };
  };

  const spawnClaudeCodeProcess = (spawnOptions: {
    command: string;
    args: string[];
    env: Record<string, string | undefined>;
  }): SpawnedProcess => {
    // Term2's environment, plus only the variables the SDK is known to add (F3); nothing the SDK might pass through.
    const env: Record<string, string> = { ...io.env };
    for (const [key, value] of Object.entries(spawnOptions.env))
      if (options.sdkEnv.has(key) && value !== undefined) env[key] = value;
    const started = io.spawn([spawnOptions.command, ...spawnOptions.args], env);
    // The SDK signals only after closing stdin and a grace; SIGTERM is the ladder's (srt, not the launcher).
    return {
      stdin: started.stdin!,
      stdout: started.stdout!,
      get killed() {
        return started.killed;
      },
      get exitCode() {
        return started.exitCode;
      },
      get signalCode() {
        return started.signalCode;
      },
      kill: (signal) => {
        if (signal === 'SIGKILL') return started.kill('SIGKILL');
        io.terminate(started);
        return true;
      },
      on: (event: 'exit' | 'error', listener: (...args: any[]) => void) => void started.on(event, listener),
      once: (event: 'exit' | 'error', listener: (...args: any[]) => void) => void started.once(event, listener),
      off: (event: 'exit' | 'error', listener: (...args: any[]) => void) => void started.off(event, listener),
    } as SpawnedProcess;
  };

  const sdkOptions: Options = {
    pathToClaudeCodeExecutable: options.command,
    spawnClaudeCodeProcess,
    cwd: launch.cwd,
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: 'default',
    permissionPrompts: 'host',
    tools: [...options.tools, ...(bridgeTools ?? [])],
    hooks: { PreToolUse: [{ hooks: [ASK_EVERY_CALL] }] },
    canUseTool,
    mcpServers: bridgeName && bridge ? { [bridgeName]: bridge.server } : {},
    systemPrompt: { type: 'preset', preset: 'claude_code', append: launch.systemAppend },
    // The prompt is model-composed: no `@path` expansion or slash command.
    verbatimPrompts: true,
    enableFileCheckpointing: false,
    env: { ...io.env },
    ...(launch.config['model'] ? { model: launch.config['model'] } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(launch.resumeSessionId ? { resume: launch.resumeSessionId } : {}),
    stderr: () => undefined,
  };
  const q: Query = options.sdk.query({ prompt: input, options: sdkOptions });

  const offered = new Set(options.tools);
  const checkInit = (init: Record<string, unknown>): void => {
    const problems: string[] = [];
    if (init.permissionMode !== 'default') problems.push(`permission mode ${String(init.permissionMode)}`);
    if (init.apiKeySource !== 'none')
      problems.push(`an API key (${String(init.apiKeySource)}) instead of a subscription`);
    const servers = Array.isArray(init.mcp_servers) ? (init.mcp_servers as { name?: unknown; source?: unknown }[]) : [];
    let ownServer = false;
    for (const server of servers) {
      if (bridgeName && server?.name === bridgeName && server.source === 'sdk' && !ownServer) ownServer = true;
      else problems.push(`MCP server ${String(server?.name)}`);
    }
    const tools = Array.isArray(init.tools) ? (init.tools as unknown[]) : [];
    for (const tool of tools) {
      const name = typeof tool === 'string' ? CLAUDE_TOOL_ALIASES[tool] ?? tool : String(tool);
      if (!offered.has(name) && !(ownServer && bridgeTools?.has(name))) problems.push(`tool ${String(tool)}`);
    }
    const plugins = Array.isArray(init.plugins) ? (init.plugins as { name?: unknown; path?: unknown }[]) : [];
    for (const plugin of plugins) if (plugin?.path !== 'builtin') problems.push(`plugin ${String(plugin?.name)}`);
    if (problems.length)
      return fail(
        `Claude Code started with ${problems.join(
          ', ',
        )}, which Term2 did not configure; its tool calls would not all reach Term2, so the run was stopped.`,
      );
    checkedInit = true;
    checkedBridge = ownServer;
    if (!ownServer) clearBridge();
  };

  const resultOutput = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content))
      return content
        .map((part) =>
          part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '',
        )
        .join('');
    return '';
  };

  const onMessage = (message: SDKMessage): void => {
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          checkInit(message as unknown as Record<string, unknown>);
          if (launch.resumeSessionId && message.session_id !== launch.resumeSessionId)
            return fail(
              'Claude Code opened a different session instead of resuming; start a new run without continue_run_id.',
            );
          if (!failure && !sessionReported && (sessionReported = true))
            io.emit({
              type: 'session',
              externalSessionId: message.session_id,
              agentVersion: message.claude_code_version,
            });
        } else if (
          (message.subtype === 'task_started' && message.is_backgrounded === true) ||
          (message.subtype === 'task_updated' && message.patch?.is_backgrounded === true)
        )
          fail('Claude Code reported its own background work, which Term2 does not allow; the run was stopped.');
        return;
      case 'rate_limit_event': {
        const info = (message as { rate_limit_info?: { status?: string; resetsAt?: number } }).rate_limit_info;
        if (info?.status === 'rejected' && typeof info.resetsAt === 'number') turn.rejectedResetsAt = info.resetsAt;
        return;
      }
      case 'assistant': {
        const error = (message as { error?: string }).error;
        if (error) turn.assistantError = error;
        const subagent = message.parent_tool_use_id !== null;
        for (const block of message.message.content as unknown as Record<string, unknown>[]) {
          if (block.type === 'text' && !subagent && typeof block.text === 'string') {
            const text = redactAgentTokens(block.text);
            lastText = text;
            if (text) io.emit({ type: 'text', delta: text });
          } else if (block.type === 'thinking' && !subagent && typeof block.thinking === 'string') {
            io.emit({ type: 'thought', delta: redactAgentTokens(block.thinking) });
          } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
            const toolInput = redactTokensDeep(block.input);
            io.emit({
              type: 'tool_seen',
              agentCallId: block.id,
              name: block.name,
              kind: claudeToolKind(block.name),
              input: toolInput,
              paths: claudeToolPaths(toolInput),
            });
          }
        }
        return;
      }
      case 'user': {
        const content = message.message.content;
        if (!Array.isArray(content)) return;
        const meta = (message as { tool_result_meta?: { id?: string; permission_decision?: { decision?: string } }[] })
          .tool_result_meta;
        for (const block of content as unknown as Record<string, unknown>[]) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const id = block.tool_use_id;
          const accepted = meta?.some((entry) => entry.id === id && entry.permission_decision?.decision === 'accept');
          const permission = allowed.get(id);
          if (permission !== true && (block.is_error !== true || accepted)) {
            const violation = permission === undefined ? 'that never reached Term2' : 'without Term2’s approval';
            return fail(
              `Claude Code ran a tool call ${violation}; its permission profile no longer governs it, so the run was stopped.`,
            );
          }
          const output = redactAgentTokens(resultOutput(block.content));
          io.emit({ type: 'tool_done', agentCallId: id, ok: block.is_error !== true, output, paths: [] });
        }
        return;
      }
      case 'result':
        settle(message);
        return;
      default:
        return;
    }
  };

  const settle = (message: Extract<SDKMessage, { type: 'result' }>): void => {
    clearBridge();
    const consumed = message.user_message_uuids?.length
      ? message.user_message_uuids
      : message.user_message_uuid
      ? [message.user_message_uuid]
      : undefined;
    const raw = message as unknown as Record<string, unknown>;
    const end: ClaudeTurnEnd = {
      subtype: message.subtype,
      isError: message.is_error,
      stopReason: (raw.stop_reason as string | null | undefined) ?? null,
      text: typeof raw.result === 'string' ? (raw.result as string) : lastText,
      errors: Array.isArray(raw.errors) ? (raw.errors as string[]) : [],
      ...(turn.assistantError ? { assistantError: turn.assistantError } : {}),
      ...(turn.rejectedResetsAt !== undefined ? { rejectedResetsAt: turn.rejectedResetsAt } : {}),
      interrupted: interruptedBy !== undefined,
      refused: interruptedBy === 'refusal',
    };
    const stop: ExternalStop = classifyClaudeEnd(end);
    turn = { assistantError: undefined, rejectedResetsAt: undefined };
    interruptedBy = undefined;
    lastText = '';
    const { usage, spent: now } = claudeTurnUsage(raw, spent);
    spent = now;
    const outcome: PromptOutcome = { stop, ...(usage ? { usage } : {}) };
    // A steer folded into the running turn is consumed by its result: every consumed prompt settles, and the turn's
    // usage counts once, on the last of them.
    // Some results only echo the triggering UUID. Without either field, a run-level failure can end all prompts;
    // a successful result without coverage is ambiguous if a steer might still be queued.
    if (!consumed && pending.size > 1 && stop.stop === 'end_turn')
      return fail(
        'Claude Code did not identify which user messages its result answered; the run could not settle safely.',
      );
    const settled = consumed ? consumed.filter((uuid) => pending.has(uuid)) : [...pending.keys()];
    settled.forEach((uuid, index) => {
      const prompt = pending.get(uuid)!;
      pending.delete(uuid);
      prompt.resolve(index === settled.length - 1 ? outcome : { stop: outcome.stop });
    });
  };

  // The message pump: ends when the process does; a prompt still pending then fails with the SDK's reason, or with
  // the exit itself when the stream just ended (the process died mid-turn), and no call is left waiting for an answer.
  const pumped = (async () => {
    let reason: unknown = new Error('Claude Code exited before it finished the turn.');
    try {
      for await (const message of q) {
        if (failure) continue;
        onMessage(message);
      }
    } catch (error) {
      reason = error;
    }
    if (!failure) for (const prompt of pending.values()) prompt.reject(reason);
    pending.clear();
    clearBridge();
    denyOpen('Claude Code exited.');
  })();
  void pumped;

  return {
    open: async () => {
      const init = (await q.initializationResult()) as unknown as Record<string, unknown>;
      const problems: string[] = [];
      if (init.current_permission_mode !== undefined && init.current_permission_mode !== 'default')
        problems.push(`permission mode ${String(init.current_permission_mode)}`);
      if (init.hooks_applied === false) problems.push('Term2’s hooks not applied');
      const account = init.account as { apiProvider?: unknown } | undefined;
      if (account?.apiProvider !== undefined && account.apiProvider !== 'firstParty')
        problems.push(`API provider ${String(account.apiProvider)}`);
      if (problems.length) {
        fail(`Claude Code started with ${problems.join(', ')}, which Term2 did not configure, so the run was stopped.`);
        throw failure;
      }
      return undefined;
    },
    prompt: (text) => {
      if (failure) return Promise.reject(failure);
      const uuid = randomUUID();
      const outcome = new Deferred<PromptOutcome>();
      pending.set(uuid, outcome);
      input.push({
        type: 'user',
        uuid,
        session_id: '',
        parent_tool_use_id: null,
        message: { role: 'user', content: text },
      } as SDKUserMessage);
      return outcome.promise;
    },
    cancel: () => {
      interruptedBy = 'cancel';
      clearBridge();
      denyOpen('The run was cancelled.');
      void q.interrupt().catch(() => undefined);
    },
    close: () => {
      checkedBridge = false;
      clearBridge();
      input.end();
      denyOpen('The run was stopped.');
    },
    dispose: () => q.close(),
  };
}
