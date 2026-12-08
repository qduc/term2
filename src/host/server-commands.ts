/** Admit keyed HTTP commands and configuration changes through stable native invocation keys.
 * Owns configuration negotiation/validation and native receipt presentation. Session remains the only
 * acceptance/receipt authority; this adapter never retries effects, caches outcomes or allocates IDs.
 */
import type { WireCommand, WireCommandReceipt, WireCommandResult } from '../protocol/wire.js';
import {
  SESSION_TOOL_TOGGLE_KEYS,
  type CommandBody,
  type ServerHostDependencies,
  type ServerResult,
  type ServerSessionRequest,
  type SessionUpdateBody,
} from './server-contracts.js';
import { commandFailure, publicError, unavailable } from './server-errors.js';
import { AGENT_WIRE_V2_RUNTIME_AVAILABLE, encodeAgentConfigureResultV2 } from './server-wire-v2.js';

type ServerWireCommandParity = 'supported' | 'partial' | 'deferred' | 'by-design';

/**
 * Compile-time exhaustiveness anchor for WireCommand parity on `term2 serve`.
 * Adding a new WireCommand['type'] fails `tsc` until classified here; every non-'supported'
 * entry must have a matching reason in scripts/surface-parity-exceptions.json.
 */
const SERVER_WIRE_COMMAND_PARITY: Record<WireCommand['type'], ServerWireCommandParity> = {
  submit: 'supported',
  answer: 'supported',
  take_over_review: 'supported',
  answer_budget: 'supported',
  cancel: 'supported',
  retry: 'supported',
  compact: 'supported',
  configure: 'by-design',
  queue_edit: 'supported',
  queue_retract: 'supported',
  queue_resume: 'supported',
  queue_discard: 'supported',
  task_control: 'supported',
  command_status: 'by-design',
  command_revision: 'supported',
  drain_background_notifications: 'supported',
  list_rewind_targets: 'supported',
  rewind: 'supported',
  edit_retry: 'supported',
  reset: 'by-design',
  rollover: 'supported',
  preview: 'by-design',
};
void SERVER_WIRE_COMMAND_PARITY;

/** A native receipt is admission evidence, not an assumed successful terminal. Same-key lookups are
 * allowed while a later turn runs. Missing outcomes and interrupted recovery stay explicitly unknown.
 */
export async function invokeServerCommand(input: ServerSessionRequest, body: CommandBody): Promise<ServerResult> {
  const { connection } = input;
  // Preserve HTTP's idle-only policy at the real writer, not a snapshot preflight.
  const preconditions = {
    admission: 'idle' as const,
    ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
  };
  let command: WireCommand;
  switch (body.commandId) {
    case 'compact':
      command = { type: 'compact', commandId: body.clientRequestId, ...preconditions };
      break;
    case 'rollover':
      command = { type: 'rollover', commandId: body.clientRequestId, ...preconditions };
      break;
    case 'retry-tool':
    case 'retry-turn':
      command = {
        type: 'retry',
        commandId: body.clientRequestId,
        ...preconditions,
        target: body.commandId === 'retry-tool' ? 'tool' : 'turn',
        ...(body.commandId === 'retry-tool' && body.executionId !== undefined ? { executionId: body.executionId } : {}),
      };
      break;
    default:
      return publicError(422, 'command_not_allowed', 'command is not allowed');
  }
  // Always invoke the same caller key. Native equality includes all requested
  // fields/preconditions and precedes fresh idle/stale rejection, even during later work.
  const result = await connection.send(command);
  if (input.url.searchParams.get('format') === 'direct') return projectServerNativeCommand(result);
  if (!result.ok && result.code !== 'command_rejected' && result.code !== 'command_interrupted')
    return commandFailure(result);
  if (result.ok && result.kind !== 'command_pending' && result.kind !== 'command_finished')
    return unavailable('durable command receipt');
  // Both successful and negative keyed results retain the exact original body and outcome.
  if (!('receipt' in result)) return unavailable('durable command receipt');
  const { receipt } = result;
  const response = projectReceipt(body, receipt, result.ok && result.kind === 'command_pending');
  // Forward only native invocation provenance, including failed/interrupted receipts. Status,
  // snapshot state and accepted command facts never establish first-vs-duplicate invocation.
  return typeof result.replayed === 'boolean' && response.body && typeof response.body === 'object'
    ? { ...response, body: { ...response.body, replayed: result.replayed } }
    : response;
}
function projectReceipt(body: CommandBody, receipt: WireCommandReceipt, pending: boolean): ServerResult {
  if (pending)
    return {
      status: 202,
      body: { commandId: body.commandId, clientRequestId: body.clientRequestId, outcome: 'pending' },
    };
  const { outcome } = receipt;
  if (!outcome) return unavailable('durable command outcome');
  switch (outcome.kind) {
    case 'retried':
      if (body.commandId !== 'retry-tool' && body.commandId !== 'retry-turn')
        return unavailable('matching durable command outcome');
      return {
        status: 200,
        body: { commandId: body.commandId, outcome: 'accepted', turnId: outcome.turnId },
      };
    case 'compacted':
      if (body.commandId !== 'compact') return unavailable('matching durable command outcome');
      return { status: 200, body: { commandId: 'compact', outcome: 'completed' } };
    case 'rolled_over':
      if (body.commandId !== 'rollover') return unavailable('matching durable command outcome');
      return { status: 200, body: { commandId: 'rollover', outcome: 'completed' } };
    case 'interrupted':
    case 'rejected':
      return projectNegativeReceipt(receipt);
    default:
      return unavailable('matching durable command outcome');
  }
}
/** Project native receipts without pretending pending/replayed work is a new installed
 * configuration. Retain request/revision/outcome identity; redact diagnostic text only. */
export function projectServerNativeCommand(result: WireCommandResult): ServerResult {
  if (!('receipt' in result)) return result.ok ? unavailable('durable command receipt') : commandFailure(result);
  return {
    status: result.ok ? (result.kind === 'command_pending' ? 202 : 200) : projectNegativeReceipt(result.receipt).status,
    body: safeNativeCommandResult(result),
  };
}
export function projectServerRewind(result: WireCommandResult): ServerResult {
  if (!('receipt' in result)) return result.ok ? unavailable('durable command receipt') : commandFailure(result);
  if (!result.ok) return projectNegativeReceipt(result.receipt);
  return { status: result.kind === 'command_pending' ? 202 : 200, body: safeNativeCommandResult(result) };
}
/** Retain structural receipt evidence while applying the established safe diagnostic redaction. */
function safeNativeCommandResult(result: WireCommandResult): WireCommandResult {
  if (!('receipt' in result))
    return result.ok ? result : { ...result, message: 'Native command did not complete successfully.' };
  const { receipt } = result;
  if (receipt.outcome?.kind !== 'rejected') return result;
  const safeReceipt = { ...receipt, outcome: { ...receipt.outcome, message: 'Native command was rejected.' } };
  if (result.ok) {
    // Rejected outcomes cannot satisfy command_finished; only a pending receipt remains.
    if (result.kind !== 'command_pending') return result;
    return { ...result, receipt: safeReceipt };
  }
  return { ...result, message: 'Native command did not complete successfully.', receipt: safeReceipt };
}
function projectNegativeReceipt(receipt: WireCommandReceipt): ServerResult {
  const { outcome } = receipt;
  if (!outcome) return unavailable('durable command outcome');
  switch (outcome.kind) {
    case 'interrupted':
      return publicError(
        409,
        'command_outcome_unobserved',
        'command outcome was not observed; do not resubmit with a new key',
        false,
        {
          clientRequestId: receipt.request.commandId,
          accepted: true,
        },
      );
    case 'rejected':
      switch (outcome.code) {
        case 'busy':
          return publicError(409, 'session_busy', 'session is busy');
        case 'stale':
          return publicError(409, 'command_stale', 'command target is stale');
        case 'ineligible':
          // Ineligible also covers unsafe history cuts, not merely nothing_to_retry.
          return publicError(409, 'command_ineligible', 'command is not eligible');
        case 'cancelled':
          return publicError(409, 'command_cancelled', 'command was cancelled');
        case 'failed':
          return publicError(503, 'command_failed', 'command failed; retry only with the same key', false, {
            clientRequestId: receipt.request.commandId,
            accepted: true,
          });
        case 'unavailable':
          // This invocation is durably rejected, not pending. Same-key retry cannot turn the
          // original receipt into a newly supported operation after a runtime upgrade.
          return publicError(503, 'command_unavailable', 'native command operation is unavailable', false, {
            clientRequestId: receipt.request.commandId,
          });
      }
    // falls through
    default:
      return unavailable('negative durable command outcome');
  }
}

export async function configureSession(
  input: ServerSessionRequest,
  dependencies: ServerHostDependencies,
): Promise<ServerResult> {
  const { connection, body, principal } = input;
  const format = input.url.searchParams.get('format');
  if (format !== null && format !== 'direct' && format !== 'agent-wire-v2')
    return invalid('session config format is invalid');
  const rawFormat = input.request.headers['x-term2-event-format'];
  if (rawFormat !== undefined && typeof rawFormat !== 'string')
    return invalid('session config format header is invalid');
  if (rawFormat !== undefined && rawFormat !== 'agent-wire-v2')
    return invalid('session config format header is invalid');
  if (rawFormat === 'agent-wire-v2' && format !== 'agent-wire-v2')
    return publicError(400, 'protocol_conflict', 'session config negotiation does not match');
  if (requiresSessionUpdateKeys(body))
    return publicError(
      400,
      'protocol_upgrade_required',
      'Upgrade the browser and BFF together and use format=agent-wire-v2 with clientRequestId and the original expectedRevision for every config mutation; do not auto-key, rebase or retry the old patch',
      false,
      { requiredFormat: 'agent-wire-v2', requiredFields: ['clientRequestId', 'expectedRevision'] },
    );
  if (!isSessionUpdateBody(body)) return invalid('session config is invalid');
  const v2 = format === 'agent-wire-v2';
  const presentation = dependencies.presentation;
  if (!presentation?.configuration)
    return publicError(503, 'settings_unavailable', 'direct session config projection unavailable', true);
  if (Object.keys(body).length === 0) {
    // App observes installed settings and native commandRevision together. Do not
    // combine this attachment's old snapshot selection with a later revision query.
    const { defaultInstructionText, ...configuration } = await presentation.configuration(
      principal,
      connection.snapshot,
    );
    // Existing v2 clients reject unknown response keys, so this field is opt-in.
    const includeDefault = input.url.searchParams.get('include') === 'defaultInstructionText';
    return {
      status: 200,
      body:
        includeDefault && defaultInstructionText !== undefined
          ? { ...configuration, defaultInstructionText }
          : configuration,
      ...(v2 ? { headers: { 'x-term2-config-format': 'agent-wire-v2' } } : {}),
    };
  }
  if (v2 && !AGENT_WIRE_V2_RUNTIME_AVAILABLE)
    return publicError(
      503,
      'agent_wire_v2_unavailable',
      'agent-wire-v2 configure requires the shared v2 artifact and combined consumer migration',
      true,
      {
        reloadRequired: true,
        requiredFormat: 'agent-wire-v2',
        requiredDependencies: ['shared-wire-v2-artifact', 'browser-v2-migration'],
      },
    );
  if (!presentation.prepareConfiguration)
    return publicError(503, 'session_config_unavailable', 'session configuration preparation unavailable', true);
  let command: ReturnType<NonNullable<typeof presentation.prepareConfiguration>>;
  try {
    command = presentation.prepareConfiguration(principal, connection.snapshot, body);
  } catch (error) {
    // Validation failures are safe400s; ownership/authority failures retain their
    // existing host error mapping instead of being mislabeled as invalid input.
    if (error instanceof Error && (error.name === 'ZodError' || ('code' in error && error.code === 'invalid_command')))
      return invalid('session config is invalid');
    throw error;
  }
  if (
    command.type !== 'configure' ||
    command.commandId !== body.clientRequestId ||
    command.expectedRevision !== body.expectedRevision ||
    command.admission !== 'idle'
  )
    return unavailable('stable prepared configuration command');
  // The pinned success projection cannot represent native pending/replayed or
  // original accepted output. Direct opts into receipts; v2 wraps the same native
  // result in the explicit versioned envelope. Canonical remains closed.
  if (format !== 'direct' && format !== 'agent-wire-v2')
    return publicError(
      503,
      'session_config_unavailable',
      'canonical configuration mutation receipt contract unavailable',
      true,
    );
  if (
    body.toolToggles !== undefined &&
    (connection.snapshot.messages.length > 0 ||
      connection.snapshot.activeTurnId !== null ||
      (connection.snapshot.previousSegments?.length ?? 0) > 0)
  ) {
    return publicError(409, 'tool_toggles_locked', 'Tools can only be changed before a chat starts.');
  }
  const hasSessionOverrides = body.approvalMode !== undefined || body.toolToggles !== undefined;
  const result =
    hasSessionOverrides && presentation.withSessionOverrides
      ? await presentation.withSessionOverrides(
          principal,
          connection.snapshot,
          {
            ...(body.approvalMode !== undefined ? { approvalMode: body.approvalMode } : {}),
            ...(body.toolToggles !== undefined ? { toolToggles: body.toolToggles } : {}),
          },
          () => connection.send(command),
        )
      : body.approvalMode !== undefined && presentation.withApprovalMode
      ? await presentation.withApprovalMode(principal, connection.snapshot, body.approvalMode, () =>
          connection.send(command),
        )
      : await connection.send(command);
  if (format === 'agent-wire-v2') {
    // Native non-receipt results are still versioned results; pre-dispatch validation/
    // authorization failures use the normal safe HTTP error path.
    const projected = projectServerNativeCommand(result);
    return {
      status: projected.status,
      headers: { 'x-term2-config-format': 'agent-wire-v2' },
      body: encodeAgentConfigureResultV2(connection.sessionId, safeNativeCommandResult(result)),
    };
  }
  return projectServerNativeCommand(result);
}

/** Recognizes a selection patch missing admission identity; never supplies keys or accepts it for dispatch. */
function requiresSessionUpdateKeys(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  const keys = Object.keys(value);
  return (
    keys.every((key) =>
      [
        'clientRequestId',
        'expectedRevision',
        'admission',
        'modelSelection',
        'reasoningEffort',
        'mode',
        'approvalMode',
        'toolToggles',
      ].includes(key),
    ) &&
    keys.some((key) => ['modelSelection', 'reasoningEffort', 'mode', 'approvalMode', 'toolToggles'].includes(key)) &&
    (!Object.prototype.hasOwnProperty.call(value, 'clientRequestId') ||
      !Object.prototype.hasOwnProperty.call(value, 'expectedRevision'))
  );
}

function isSessionUpdateBody(body: unknown): body is SessionUpdateBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length === 0) return true; // Explicit read-only discovery.
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'clientRequestId',
          'expectedRevision',
          'admission',
          'modelSelection',
          'reasoningEffort',
          'mode',
          'approvalMode',
          'toolToggles',
        ].includes(key),
    ) ||
    typeof value.clientRequestId !== 'string' ||
    value.clientRequestId.length === 0 ||
    typeof value.expectedRevision !== 'string' ||
    value.expectedRevision.length === 0 ||
    (value.admission !== undefined && value.admission !== 'idle') ||
    (value.modelSelection === undefined &&
      value.reasoningEffort === undefined &&
      value.mode === undefined &&
      value.approvalMode === undefined &&
      value.toolToggles === undefined)
  )
    return false;
  if (value.modelSelection !== undefined) {
    const selection = value.modelSelection;
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return false;
    const pair = selection as Record<string, unknown>;
    if (
      Object.keys(pair).length !== 2 ||
      !['model', 'provider'].every(
        (key) => typeof pair[key] === 'string' && pair[key].length > 0 && pair[key].length <= 512,
      )
    )
      return false;
  }
  if (
    value.reasoningEffort !== undefined &&
    (typeof value.reasoningEffort !== 'string' ||
      !['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value.reasoningEffort))
  )
    return false;
  if (
    value.approvalMode !== undefined &&
    (typeof value.approvalMode !== 'string' || !['off', 'auto', 'unattended', 'always'].includes(value.approvalMode))
  )
    return false;
  if (value.toolToggles !== undefined) {
    if (!value.toolToggles || typeof value.toolToggles !== 'object' || Array.isArray(value.toolToggles)) return false;
    const entries = Object.entries(value.toolToggles as Record<string, unknown>);
    if (entries.length === 0) return false;
    const allowed = new Set<string>(SESSION_TOOL_TOGGLE_KEYS);
    if (entries.some(([key, enabled]) => !allowed.has(key) || typeof enabled !== 'boolean')) return false;
  }
  return (
    value.mode === undefined || (typeof value.mode === 'string' && ['standard', 'bare', 'lite'].includes(value.mode))
  );
}
function invalid(message: string): ServerResult {
  return publicError(400, 'validation_error', message);
}
