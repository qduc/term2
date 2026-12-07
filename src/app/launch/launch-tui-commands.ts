import { printUsage, sessionUsage } from '../usage-report.js';
import { VALID_REASONING_EFFORTS } from '../../model/models/reasoning-effort.js';
import { parseModelProviderArg } from '../../shared/utils/ai/model-provider-arg.js';
/**
 * The slash commands no wire command covers by itself. Each one is either a real
 * host or wire operation here, or it fails visibly. The TUI sends `/compact`, `/retry-*`,
 * `/clear` and `/rewind` itself, and calls `switchSession` or `bridge` here for the app's part.
 *
 * A replacement always attaches fresh, so there is no retained cursor: this host's
 * connections cannot drop, and a fresh snapshot needs no reasoning about what
 * transient state a cursor covers.
 */
import { randomUUID } from 'node:crypto';
import { createDurableGoal, formatGoalStatus } from '../../shared/contracts/durable-goal.js';
import { composeHandoffMessage } from '../../shared/handoff/handoff-flow-reducer.js';
import { formatMcpStatus } from '../../tools/mcp/mcp-status.js';
import { injectSkillIntoTurn } from '../../shared/types/user-turn.js';
import { helpText } from '../../clients/tui/slash-commands.js';
import { copyToClipboard } from '../../shared/utils/clipboard.js';
import { buildCopySelections } from '../../shared/utils/copy-selections.js';
import { isControlSocketName } from '../../clients/control/index.js';
import type { DirectConnection } from '../../host/in-process-direct-types.js';
import { previewConfirmation, receiptNotice, sendNativeCommand, submitText } from '../../clients/tui/commands.js';
import type { BridgeStatus, TuiConnection, TuiIntegration } from '../../clients/tui/integration.js';
import type { WireCommand, WireSnapshot } from '../../protocol/wire.js';
import type { DirectSessionTarget } from '../application-target.js';
import type { DirectControlBridge } from './launch-control.js';
import { prepareRestart, type DirectRestartPlan } from './launch-tui-restart.js';
import { createDirectTuiSettings } from './launch-tui-settings.js';
import type { TuiBackend } from '../lib/tui-backend.js';
import { displaySessionId, storedSessionId } from '../../protocol/session-id.js';

type CommandResult = Awaited<ReturnType<TuiIntegration['command']>>;

export type DirectTuiCommandOptions = {
  readonly backend: TuiBackend;
  readonly root: string;
  readonly onMcpAuthorizationUrl?: (url: string) => void;
  readonly bridge: DirectControlBridge;
  readonly remote?: DirectSessionTarget['restart'];
  /** The current session as this client last folded it. */
  readonly latest: () => WireSnapshot;
  /** Shows this connection. Control has already moved or closed, so the two never disagree. */
  readonly publish: (connection: DirectConnection) => void;
  /** The app closes the host, then runs this plan. */
  readonly restart: (plan: DirectRestartPlan) => void;
};

type Configuration = Extract<WireCommand, { type: 'configure' }>['configuration'];

/**
 * One typed command, one id, sent once. The notice names the id, because a pending
 * or lost reply is reported as such, never sent again.
 */
async function configure(
  connection: TuiConnection,
  configuration: Configuration,
  /** What a completed change says, so the user sees the new value rather than a command id. */
  done?: string,
  onConfigured?: () => Promise<void>,
): Promise<CommandResult> {
  const command = { type: 'configure', commandId: randomUUID(), configuration } as const;
  const result = await sendNativeCommand(connection, command);
  const configured = result.kind === 'finished' && result.receipt.outcome?.kind === 'configured';
  if (configured) {
    await onConfigured?.();
    if (done) return { message: done, applied: true };
  }
  if (result.kind === 'rejected' || result.kind === 'error') {
    const outcome = result.receipt?.outcome;
    throw new Error(outcome?.kind === 'rejected' ? outcome.message : result.message.replace(/^[a-z_]+: /, ''));
  }
  return { message: receiptNotice(result) };
}

/** `2026-11-02 20:22` in the user's own time zone; the log stores UTC. */
function localMinute(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(
    date.getMinutes(),
  )}`;
}

function parseModel(reference: string | undefined): { provider: string; model: string } {
  const separator = reference?.indexOf('/') ?? -1;
  if (!reference || separator <= 0 || separator === reference.length - 1) throw new Error('Use <provider>/<model>.');
  return { provider: reference.slice(0, separator), model: reference.slice(separator + 1) };
}

function assistantTexts(snapshot: WireSnapshot): readonly string[] {
  return snapshot.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.text)
    .filter((text) => text.length > 0);
}

export function createDirectTuiCommands(options: DirectTuiCommandOptions): TuiIntegration {
  const { backend, root, bridge, remote, latest, publish, restart } = options;

  const configuration = createDirectTuiSettings(backend, latest);

  const listResumeSessions = async () => {
    const { sessions } = await backend.listWorkspaceSessions(root);
    return sessions
      .map((session) => ({
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        firstUserMessage: session.title,
        messageCount: session.messageCount,
        model: `${session.model.provider}/${session.model.model}`,
        activity: session.activity,
      }))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  };

  // Legacy's resume applies the conversation's model, effort and profile through its configuration service,
  // which saves them; the switch to a resumed session does the same once that session is open.
  const resumed = new Set<string>();
  const saveResumedSelection = (sessionId: string) => {
    const settings = backend.liveSettings(sessionId);
    if (!settings) return;
    for (const key of ['agent.modelSelection', 'agent.reasoningEffort', 'app.activeProfileId'])
      settings.setDynamic(key, settings.getDynamic(key));
  };

  const resume = async (sessionId: string | undefined): Promise<CommandResult> => {
    if (sessionId && sessionId !== 'ls') {
      // legacy app.tsx resumeConversation; legacy ids are bare UUIDs, and either form resumes
      resumed.add(storedSessionId(sessionId));
      return { sessionId: storedSessionId(sessionId), message: `Resumed conversation: ${displaySessionId(sessionId)}` };
    }
    // Legacy's bare /resume puts its trigger in the input, which opens the resume menu.
    if (!sessionId) return { draft: { text: '/resume ', attachments: [] } };
    const here = (await listResumeSessions()).map((session) =>
      [
        displaySessionId(session.id),
        session.updatedAt ? localMinute(session.updatedAt) : undefined,
        session.title ?? '(no messages yet)',
        session.activity === 'waiting' ? '(waiting for you)' : session.activity ? '(running)' : undefined,
      ]
        .filter(Boolean)
        .join('  '),
    );
    return { message: here.length ? here.join('\n') : 'No direct sessions in this workspace.' };
  };

  const model = async (connection: TuiConnection, args: string): Promise<CommandResult> => {
    // Legacy model-command.ts: bare `/model` puts `/model ` in the composer, which opens the model menu.
    if (!args) return { draft: { text: '/model ', attachments: [] } };
    // The legacy menu submits `/model <id> --provider=<provider>`; legacy also takes a bare id on the
    // current provider. `<provider>/<model>` stays for next's existing callers.
    const legacy = parseModelProviderArg(args);
    const current = backend.sessionDetails(connection.sessionId).settings?.get('agent.modelSelection');
    const provider =
      legacy.provider || !legacy.modelId.includes('/') ? legacy.provider ?? current?.provider : undefined;
    const reference = provider === undefined ? legacy.modelId : `${provider}/${legacy.modelId}`;
    const done = provider === undefined ? `Model set to ${reference}.` : `Set model to ${legacy.modelId} (${provider})`;
    const selected = parseModel(reference);
    // Legacy model-command.ts saves the selection as the default for the next launch.
    const save = async (result: CommandResult): Promise<CommandResult> => {
      if (result.applied) await backend.saveApprovalPreference(connection.sessionId, 'agent.modelSelection');
      return result;
    };
    const refresh = () => backend.refreshSessionSettings?.(connection.sessionId) ?? Promise.resolve();
    // Legacy set a `<id> [--provider=]` selection without checking the catalog; the menu submits that form.
    if (provider !== undefined) return await save(await configure(connection, { model: selected }, done, refresh));
    const catalog = await backend.modelCatalog(connection.sessionId, selected.provider);
    if (catalog.error || catalog.models.length === 0) {
      throw new Error(
        `Cannot validate ${reference}: ${
          catalog.error || 'provider model catalog is unavailable or empty'
        }. Current model unchanged.`,
      );
    }
    if (!catalog.models.some((model) => model.id === selected.model)) {
      throw new Error(
        `Unknown model ${reference}. Current model unchanged. Available models: ${catalog.models
          .map((model) => `${selected.provider}/${model.id}`)
          .join(', ')}.`,
      );
    }
    return await save(await configure(connection, { model: selected }, done, refresh));
  };

  const effort = async (connection: TuiConnection, value: string | undefined): Promise<CommandResult> => {
    if (!value)
      return {
        message: `Use /effort ${VALID_REASONING_EFFORTS.join('|')}.`,
      };
    if (!(VALID_REASONING_EFFORTS as readonly string[]).includes(value))
      throw new Error(`Unknown effort '${value}'. Use: ${VALID_REASONING_EFFORTS.join(', ')}.`);
    return configure(
      connection,
      { reasoning: value as NonNullable<Configuration['reasoning']> },
      `Reasoning effort set to ${value}.`,
      () => backend.refreshSessionSettings?.(connection.sessionId) ?? Promise.resolve(),
    );
  };

  /** `/goal`, with the same arguments as today. A failed update is a message, not an error. */
  const goal = async (sessionId: string, input: string): Promise<CommandResult> => {
    const [action, ...parts] = input.trim().split(/\s+/);
    const empty = 'No durable goal is set. Use /goal set <outcome> [--criteria <text>].';
    const expectedGeneration = latest().goalGeneration ?? 0;
    try {
      if (!action || action === 'show') {
        const current = await backend.goal(sessionId, latest());
        return { message: current ? formatGoalStatus(current) : empty };
      }
      if (action === 'set') {
        const text = parts.join(' ');
        const marker = text.indexOf(' --criteria ');
        const outcome = marker < 0 ? text : text.slice(0, marker);
        const criteria = marker < 0 ? undefined : text.slice(marker + ' --criteria '.length);
        const next = createDurableGoal(outcome, criteria);
        await backend.setGoal(sessionId, { action: 'set', goal: next, expectedGeneration });
        return { message: formatGoalStatus(next) };
      }
      if (action === 'achieved' || action === 'abandon') {
        const current = await backend.goal(sessionId, latest());
        if (!current) throw new Error('No durable goal is set. Use /goal set <outcome> first.');
        const next = { ...current, status: action === 'achieved' ? ('achieved' as const) : ('abandoned' as const) };
        await backend.setGoal(sessionId, { action, expectedGeneration });
        return { message: formatGoalStatus(next) };
      }
      return { message: 'Usage: /goal [show|set <outcome> [--criteria <text>]|achieved|abandon]' };
    } catch (error) {
      return { message: `Goal update failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const bridgeStatus = (): BridgeStatus => {
    const { server, isStartup } = bridge;
    return {
      sessionId: latest().sessionId,
      startup: isStartup,
      attachment: server
        ? { name: server.name, socketPath: server.socketPath, discordInputEnabled: server.discordInputEnabled }
        : null,
    };
  };

  /** Legacy copy-command.ts: several code blocks open the copy menu, otherwise the whole reply is copied. */
  const copy = async (argument: string | undefined): Promise<CommandResult> => {
    const back = argument === undefined ? 1 : /^\d+$/.test(argument) ? Number(argument) : NaN;
    if (!Number.isSafeInteger(back) || back < 1) {
      return { message: 'Copy response number must be a positive whole number, e.g. /copy 2.' };
    }
    const texts = assistantTexts(latest());
    const text = texts[texts.length - back];
    if (text === undefined) {
      return {
        message:
          back === 1
            ? 'No assistant response is available to copy yet.'
            : `No assistant response #${back} (counting from latest) is available to copy.`,
      };
    }
    const selections = buildCopySelections(text);
    if (selections.length > 1) return { menu: { kind: 'copy', items: selections } };
    try {
      await copyToClipboard(text);
    } catch (error) {
      return { message: `Failed to copy to clipboard: ${error instanceof Error ? error.message : String(error)}` };
    }
    const label = back === 1 ? 'the latest assistant response' : `assistant response #${back} (counting from latest)`;
    return { message: `Copied ${label} to the clipboard.` };
  };

  const usage = (): CommandResult => ({ message: sessionUsage(latest()) }); // legacy usage-command: one system line

  /** A skill always belongs to a request, so naming one alone hands the line back to finish. */
  const skills = async (connection: TuiConnection, input: string): Promise<CommandResult> => {
    if (remote) return { message: 'Skills are read from this machine, so they are not available over SSH.' };
    const [, name, request] = /^\/skills(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/.exec(input.trim()) ?? [];
    const available = backend.skills(root, connection.sessionId);
    // Legacy's bare /skills reopens its menu: the command puts its trigger back in the input.
    if (!name) return { draft: { text: '/skills ', attachments: [] } };
    const skill = available.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!skill) return { message: `Unknown skill: "${name}". Use /skills to list them.` };
    if (!request) {
      return {
        message: `Skill "${skill.name}": type your request after it.`,
        draft: { text: `/skills ${skill.name} `, attachments: [] },
      };
    }
    if (backend.serverResolvesSkills) {
      let held: string | null = null;
      try {
        const previewRes = await connection.send({
          type: 'preview',
          text: request,
          skill: skill.name,
        } as unknown as WireCommand);
        if (!previewRes.ok) throw new Error(`${previewRes.code}: ${previewRes.message}`);
        if (previewRes.kind === 'preview' && previewRes.requiresConfirmation) {
          held =
            previewRes.notices.map((notice) => notice.message).join(' ') || 'Confirmation required before sending.';
        }
      } catch (error) {
        return {
          message: error instanceof Error ? error.message : String(error),
          draft: { text: input.trim(), attachments: [] },
        };
      }
      if (held !== null) {
        return {
          message: `${held} Not sent; the request is in the input box.`,
          draft: { text: input.trim(), attachments: [] },
        };
      }
      const submitRes = await connection.send({
        type: 'submit',
        requestId: randomUUID(),
        text: request,
        delivery: 'auto',
        skill: skill.name,
        origin: { kind: 'tui', skill: { name: skill.name, request } },
      } as unknown as WireCommand);
      if (!submitRes.ok) throw new Error(`${submitRes.code}: ${submitRes.message}`);
      return {};
    }
    const { name: skillName, description, body = '' } = skill;
    const turn = { text: request, skill: { name: skillName, description, body } };
    const injected = injectSkillIntoTurn(turn).text;
    // Hand the expanded request back as an ordinary draft; Enter then confirms like any other send.
    // Enter already cleared the typed line: if the preview itself fails, hand it back instead of losing it.
    let held: string | null;
    try {
      held = await previewConfirmation(connection, injected);
    } catch (error) {
      return {
        message: error instanceof Error ? error.message : String(error),
        draft: { text: input.trim(), attachments: [] },
      };
    }
    if (held !== null)
      return {
        message: `${held} Not sent; the request is in the input box.`,
        draft: { text: input.trim(), attachments: [] },
      };
    await submitText(connection, injected, [], 'auto', undefined, undefined, { name: skillName, request });
    return {};
  };

  const handoff = async (connection: TuiConnection, input: string): Promise<CommandResult> => {
    const captured = assistantTexts(latest()).at(-1);
    if (captured === undefined) return { message: 'No assistant response available to hand off.' };
    const args = input.trim().slice('/handoff'.length).trim();
    const [first] = args.split(/\s+/);
    const named = first?.includes('/') ? parseModel(first) : undefined;
    const handoffMessage = (named ? args.slice(first!.length) : args).trim() || undefined;
    const text = composeHandoffMessage({
      capturedText: captured,
      stage: 'selecting_model',
      ...(handoffMessage ? { handoffMessage } : {}),
    });
    return { sessionId: await backend.handoff(connection.sessionId, named, text) };
  };

  const assertLocalMcp = (): void => {
    if (remote) throw new Error('MCP servers are not available over SSH in this executable.');
  };

  return {
    printUsage: () => printUsage(latest()),
    async command(connection, input) {
      const [name, ...rest] = input.trim().slice(1).split(/\s+/);
      const argument = rest[0];
      // Legacy's bare /settings, /effort and /auto-approve put the trigger in the composer, which opens their menu.
      if ((name === 'settings' || name === 'effort' || name === 'auto-approve') && rest.length === 0)
        return { draft: { text: `/${name} `, attachments: [] } };
      switch (name) {
        case 'help':
          return { message: helpText() };
        case 'quit':
          return { exit: true };
        case 'detach':
          return backend.mode === 'daemon'
            ? { exit: true }
            : { message: 'This session runs inside this terminal, so leaving would stop it. Use /quit to exit.' };
        case 'resume':
          return resume(argument);
        case 'model':
          return model(connection, rest.join(' '));
        case 'effort':
          return effort(connection, argument);
        case 'copy':
          return copy(argument);
        case 'usage':
          return usage();
        case 'sandbox':
          return configuration.sandbox(connection);
        case 'auto-approve':
          return configuration.autoApprove(connection, rest.join(' '));
        case 'settings':
          return configuration.settings(connection, rest.join(' '));
        case 'bare':
        case 'lite':
          return configuration.profile(connection);
        case 'profile':
          return configuration.profile(connection, argument);
        case 'skills':
          return skills(connection, input);
        case 'handoff':
          return handoff(connection, input);
        case 'mcp': {
          assertLocalMcp();
          return { message: formatMcpStatus(await backend.mcpStatus(connection.sessionId)) };
        }
        case 'mcp-login': {
          assertLocalMcp();
          if (!argument || rest.length !== 1) throw new Error('Usage: /mcp-login <server>');
          const server = await backend.mcpLogin(connection.sessionId, argument, options.onMcpAuthorizationUrl);
          return { message: `MCP server "${server.name}" is ${server.state}.` };
        }
        case 'goal':
          return goal(connection.sessionId, input.trim().slice('/goal'.length));
        case 'restart':
          if (argument && argument !== 'stop') throw new Error('Usage: /restart [stop]');
          restart(
            await prepareRestart(
              latest,
              backend,
              bridge,
              remote,
              argument === 'stop' ? (sent) => connection.send(sent) : undefined,
            ),
          );
          return { exit: true };
        default:
          throw new Error(`Unknown command /${name}`);
      }
    },
    async switchSession(sessionId) {
      // Native rollover rotates the backing log, not this attached logical Session.
      if (sessionId === latest().sessionId) return;
      if (resumed.has(sessionId)) await backend.resumeSession?.(sessionId);
      const next = await backend.host.connect(backend.principal, sessionId);
      await backend.prepareSession?.(sessionId);
      if (resumed.delete(sessionId)) saveResumedSelection(sessionId);
      // The session has really changed by now, so the client follows it even if control cannot.
      const failure = await bridge.rebind(sessionId).then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      publish(next);
      return failure === undefined ? undefined : { message: failure };
    },
    bridge: {
      status: async () => bridgeStatus(),
      async connect(name) {
        if (!isControlSocketName(name))
          throw new Error('Invalid bridge socket name. Use 1–64 letters, digits, _ or -.');
        await bridge.connect(latest().sessionId, name);
        return bridgeStatus();
      },
      async disconnect() {
        if (bridge.isStartup) throw new Error('This startup control socket cannot be disconnected at runtime.');
        await bridge.disconnect();
        return bridgeStatus();
      },
    },
  };
}
