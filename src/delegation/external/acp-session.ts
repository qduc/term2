/**
 * The ACP client side of one external agent process. This is the only module that imports
 * `@agentclientprotocol/sdk` for external agents (docs/plans/subagents/acp-external-agents.md §4.1); it uses the
 * SDK's `client()` builder, which SDK 2.x keeps when it removes `ClientSideConnection` (§2.3).
 *
 * It translates in both directions and decides nothing: `session/update` becomes port events, a permission
 * request becomes an `ExternalApproval` whose decision picks `allow_once` or `reject_once` (never an `*_always`
 * option), and an elicitation form becomes an `ExternalQuestion`. Policy stays with the caller.
 */
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';
import { DeltaRedactor, redactTokensDeep } from './token-redaction.js';
import type {
  ContentBlock,
  McpServer,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  StopReason,
  ToolCallContent,
  ToolKind,
  Usage,
} from '@agentclientprotocol/sdk';
import type {
  ExternalAgentEvent,
  ExternalAnswer,
  ExternalApproval,
  ExternalDecision,
  ExternalQuestion,
  ExternalToolKind,
} from '../../session/external/external-agent-port.js';

export type AcpSessionHandlers = {
  event(event: ExternalAgentEvent): void;
  approve(request: ExternalApproval): Promise<ExternalDecision>;
  ask(question: ExternalQuestion): Promise<ExternalAnswer>;
};

export type AcpOpenRequest = {
  readonly cwd: string;
  readonly resumeSessionId?: string;
  /** Agent-specific `_meta` for `session/new` and `session/resume` (the system-prompt extension). */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** stdio MCP servers the agent spawns for this session (the Term2 bridge, term2-bridge.ts); none by default. */
  readonly mcpServers?: readonly {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly env: readonly { readonly name: string; readonly value: string }[];
  }[];
  readonly config: Readonly<Record<string, string>>;
  readonly clientVersion: string;
};
export type AcpOpened = { readonly sessionId: string; readonly agentVersion: string; readonly tier?: string };
export type AcpPromptResult = { readonly stopReason: StopReason; readonly usage?: Usage | null };

/** A JSON-RPC error answer or a lost connection, as the runner reports it. */
/** JSON-RPC's internal error, which agy returns for a `session/resume` of a session it no longer has. */
const INTERNAL_ERROR = -32603;

export class AcpFailure extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export type AcpSession = {
  open(request: AcpOpenRequest): Promise<AcpOpened>;
  prompt(text: string): Promise<AcpPromptResult>;
  /** `session/cancel`, after every pending request has been answered `cancelled` (ACP requires it). */
  cancel(): Promise<void>;
  close(): void;
};

export function connectAcpSession(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
  cwd: string,
  handlers: AcpSessionHandlers,
): AcpSession {
  const seen = new Set<string>();
  // Requests the agent is waiting on; cancel answers each with `cancelled` before session/cancel goes out.
  const pending = new Set<() => void>();
  let sessionId: string | undefined;
  const waitOrCancel = <T>(work: Promise<T>, cancelled: T): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const cancel = () => resolve(cancelled);
      pending.add(cancel);
      work.then(resolve, reject).finally(() => pending.delete(cancel));
    });

  // Google tokens never pass this point (token-redaction.ts); a delta's open tail waits for the next event.
  const deltas = { text: new DeltaRedactor(), thought: new DeltaRedactor() };
  const flush = (): void => {
    for (const type of ['text', 'thought'] as const) {
      const rest = deltas[type].flush();
      if (rest) handlers.event({ type, delta: rest });
    }
  };
  const app = client({ name: 'term2-external-agent' })
    .onNotification('session/update', ({ params }) => {
      for (const event of translateUpdate(params.update, seen)) {
        if (event.type === 'text' || event.type === 'thought') {
          const delta = deltas[event.type].push(event.delta);
          if (delta) handlers.event({ ...event, delta });
          continue;
        }
        flush();
        handlers.event(redactTokensDeep(event));
      }
    })
    .onRequest('session/request_permission', async ({ params }): Promise<RequestPermissionResponse> => {
      flush();
      const decision = await waitOrCancel<ExternalDecision | 'cancelled'>(
        handlers.approve(redactTokensDeep(toApproval(params, cwd))),
        'cancelled',
      );
      if (decision === 'cancelled') return { outcome: { outcome: 'cancelled' } };
      const kind = decision.decision === 'approve' ? 'allow_once' : 'reject_once';
      const option = params.options.find((candidate) => candidate.kind === kind);
      // No allow_once offered: reject. No reject_once offered: the only safe answer left is `cancelled`.
      const fallback = params.options.find((candidate) => candidate.kind === 'reject_once');
      const chosen = option ?? (decision.decision === 'approve' ? fallback : undefined);
      return chosen
        ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    })
    .onRequest('elicitation/create', async ({ params }): Promise<CreateElicitationResponse> => {
      const question = toQuestion(params);
      if (!question) return { action: 'decline' };
      flush();
      const answer = await waitOrCancel<ExternalAnswer | 'cancelled'>(
        handlers.ask(redactTokensDeep(question.question)),
        'cancelled',
      );
      if (answer === 'cancelled') return { action: 'cancel' };
      if (answer === 'decline') return { action: 'decline' };
      return { action: 'accept', content: question.content(answer) };
    });
  const connection = app.connect(
    ndJsonStream(
      Writable.toWeb(stdin as Writable) as WritableStream<Uint8Array>,
      Readable.toWeb(stdout as Readable) as ReadableStream<Uint8Array>,
    ),
  );
  const agent = connection.agent;
  const call = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof RequestError) throw new AcpFailure(error.message, error.code);
      throw new AcpFailure(error instanceof Error ? error.message : String(error));
    }
  };

  return {
    async open(request) {
      const initialized = await call(() =>
        agent.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: { name: 'term2', version: request.clientVersion },
        }),
      );
      const meta = request.meta ? { _meta: { ...request.meta } } : {};
      const mcpServers: McpServer[] = (request.mcpServers ?? []).map((server) => ({
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: server.env.map((variable) => ({ ...variable })),
      }));
      if (request.resumeSessionId) {
        const resumeId = request.resumeSessionId;
        await call(() =>
          agent.request('session/resume', { sessionId: resumeId, cwd: request.cwd, mcpServers, ...meta }),
        ).catch((error: unknown) => {
          // agy answers a session it no longer has with an internal error; the parent can only start afresh.
          if (error instanceof AcpFailure && error.code === INTERNAL_ERROR)
            throw new AcpFailure(
              `The agent no longer has session ${resumeId} (${error.message}); start a new run without continue_run_id.`,
              error.code,
            );
          throw error;
        });
        sessionId = resumeId;
      } else {
        const created = await call(() => agent.request('session/new', { cwd: request.cwd, mcpServers, ...meta }));
        sessionId = created.sessionId;
      }
      for (const [configId, value] of Object.entries(request.config)) {
        const id = sessionId;
        await call(() => agent.request('session/set_config_option', { sessionId: id, configId, value }));
      }
      const tier = (initialized._meta as { antigravity?: { tier?: unknown } } | null | undefined)?.antigravity?.tier;
      return {
        sessionId,
        agentVersion: initialized.agentInfo?.version ?? 'unknown',
        ...(typeof tier === 'string' ? { tier } : {}),
      };
    },
    async prompt(text) {
      const id = sessionId;
      if (!id) throw new AcpFailure('No external session is open');
      const response = await call(() =>
        agent.request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }] }),
      ).finally(flush);
      return { stopReason: response.stopReason, ...(response.usage ? { usage: response.usage } : {}) };
    },
    async cancel() {
      for (const cancel of [...pending]) cancel();
      if (sessionId) await agent.notify('session/cancel', { sessionId }).catch(() => undefined);
    },
    close() {
      for (const cancel of [...pending]) cancel();
      connection.close();
    },
  };
}

function toolKind(kind: ToolKind | null | undefined): ExternalToolKind {
  return kind === 'read' ||
    kind === 'edit' ||
    kind === 'delete' ||
    kind === 'move' ||
    kind === 'search' ||
    kind === 'execute' ||
    kind === 'fetch'
    ? kind
    : 'other';
}

function paths(locations: readonly { readonly path: string }[] | null | undefined): string[] {
  return (locations ?? []).map((location) => location.path);
}

function translateUpdate(update: SessionUpdate, seen: Set<string>): ExternalAgentEvent[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const delta = blockText(update.content);
      return delta ? [{ type: update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thought', delta }] : [];
    }
    case 'tool_call': {
      const events: ExternalAgentEvent[] = [];
      if (!seen.has(update.toolCallId)) {
        seen.add(update.toolCallId);
        events.push({
          type: 'tool_seen',
          agentCallId: update.toolCallId,
          name: update.title || update.name || 'tool',
          kind: toolKind(update.kind),
          input: update.rawInput ?? {},
          paths: paths(update.locations),
        });
      }
      if (update.status === 'completed' || update.status === 'failed') events.push(done(update, update.status));
      return events;
    }
    case 'tool_call_update': {
      // An update for a call never announced is dropped (§4.6); the driver drops duplicate terminals.
      if (!seen.has(update.toolCallId)) return [];
      if (update.status === 'completed' || update.status === 'failed') return [done(update, update.status)];
      if (update.rawInput === undefined) return [];
      return [
        {
          type: 'tool_seen',
          agentCallId: update.toolCallId,
          name: update.title || update.name || 'tool',
          kind: toolKind(update.kind),
          input: update.rawInput,
          paths: paths(update.locations),
        },
      ];
    }
    default:
      return [];
  }
}

function done(
  update: {
    readonly toolCallId: string;
    readonly content?: readonly ToolCallContent[] | null;
    readonly rawOutput?: unknown;
    readonly locations?: readonly { readonly path: string }[] | null;
  },
  status: 'completed' | 'failed',
): ExternalAgentEvent {
  const text = (update.content ?? [])
    .map((part) =>
      part.type === 'content'
        ? blockText(part.content)
        : part.type === 'diff'
        ? `Changed ${part.path}`
        : `[terminal ${part.terminalId}]`,
    )
    .filter(Boolean)
    .join('\n');
  const output = text || (update.rawOutput === undefined ? '' : JSON.stringify(update.rawOutput));
  return {
    type: 'tool_done',
    agentCallId: update.toolCallId,
    ok: status === 'completed',
    output,
    paths: paths(update.locations),
  };
}

function blockText(block: ContentBlock): string {
  return block.type === 'text' ? block.text : block.type === 'resource_link' ? block.uri : '';
}

function toApproval(params: RequestPermissionRequest, cwd: string): ExternalApproval {
  const call = params.toolCall;
  const raw = call.rawInput;
  const command =
    raw && typeof raw === 'object' && typeof (raw as { command?: unknown }).command === 'string'
      ? (raw as { command: string }).command
      : undefined;
  return {
    agentCallId: call.toolCallId,
    kind: toolKind(call.kind),
    name: call.title || call.name || 'tool',
    ...(command !== undefined ? { command } : {}),
    paths: paths(call.locations),
    cwd,
    // Absent when the request does not repeat the call's input; the driver then binds the call's identity only.
    ...(raw !== undefined && raw !== null ? { rawInput: raw } : {}),
  };
}

/**
 * agy's `ask_question` form: each `qN` is a question whose `oneOf` (or `enum`) entries are its choices, and
 * `qN_other` is its free-text answer. Any other string property is a free-text question.
 */
function toQuestion(
  params: CreateElicitationRequest,
):
  | { question: ExternalQuestion; content(answer: Readonly<Record<string, string>>): Record<string, string> }
  | undefined {
  if (params.mode !== 'form' || !('requestedSchema' in params)) return undefined;
  const properties =
    (params.requestedSchema as { properties?: Record<string, ElicitationPropertySchema> }).properties ?? {};
  const keys = Object.keys(properties).filter((key) => !(key.endsWith('_other') && key.slice(0, -6) in properties));
  if (!keys.length) return undefined;
  const questions = keys.map((key) => {
    const property = properties[key] as {
      title?: string | null;
      description?: string | null;
      oneOf?: { const: string; title: string }[] | null;
      enum?: string[] | null;
    };
    const choices =
      property.oneOf?.map((option) => ({ id: option.const, title: option.title })) ??
      property.enum?.map((value) => ({ id: value, title: value }));
    return {
      id: key,
      title: property.title || property.description || params.message,
      ...(choices?.length ? { choices } : {}),
      freeText: !choices?.length || `${key}_other` in properties,
    };
  });
  const toolCallId = (params as { toolCallId?: string | null }).toolCallId;
  return {
    question: { ...(toolCallId ? { agentCallId: toolCallId } : {}), questions },
    content(answer) {
      const content: Record<string, string> = {};
      for (const question of questions) {
        const value = answer[question.id];
        if (value === undefined) continue;
        if (!question.choices || question.choices.some((choice) => choice.id === value)) content[question.id] = value;
        else if (`${question.id}_other` in properties) content[`${question.id}_other`] = value;
        else content[question.id] = value;
      }
      return content;
    },
  };
}
