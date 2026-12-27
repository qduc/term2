/** Session HTTP operations use only the attached direct connection and typed protocol commands. */
import type { WireAdmission, WireCommand, WireGrant, WireInteraction } from '../protocol/wire.js';
import { subscriptionQuotaView } from '../protocol/state.js';
import type { ServerHostDependencies, ServerResult, ServerSessionRequest } from './server-contracts.js';
import type { PrivateRoute } from './server-routes.js';
import { commandFailure, publicError, unavailable } from './server-errors.js';
import type { ServerInteractions } from './server-interactions.js';
import { pendingInteractionEntry } from './server-sse.js';
import { parseWireCommand } from '../protocol/parse.js';
import { projectServerSession } from './server-projection.js';
import {
  configureSession,
  invokeServerCommand,
  projectServerNativeCommand,
  projectServerRewind,
} from './server-commands.js';
import { AGENT_WIRE_V2_RUNTIME_AVAILABLE } from './server-wire-v2.js';
import { imageInSnapshot } from './server-images.js';
import * as validate from './server-validation.js';
import { isConversationEditorRequest } from '../shared/contracts/conversation-editor.js';

/** Does not own Session lifetime; its caller closes every non-streaming attachment. */
export async function handleSessionRoute(
  route: PrivateRoute,
  input: ServerSessionRequest,
  dependencies: ServerHostDependencies,
  interactions: ServerInteractions,
): Promise<ServerResult> {
  const { connection, body, claims, principal } = input;
  switch (route.purpose) {
    case 'session_read': {
      if (input.url.searchParams.get('format') === 'agent-wire-v2') {
        const rawFormat = input.request.headers['x-term2-event-format'];
        if (rawFormat !== undefined && (typeof rawFormat !== 'string' || rawFormat !== 'agent-wire-v2'))
          return invalid('session hydration format header is invalid');
        if (!AGENT_WIRE_V2_RUNTIME_AVAILABLE)
          return publicError(
            503,
            'agent_wire_v2_unavailable',
            'agent-wire-v2 hydration requires the shared v2 artifact and combined consumer migration',
            true,
            {
              reloadRequired: true,
              requiredFormat: 'agent-wire-v2',
              requiredDependencies: ['shared-wire-v2-artifact', 'browser-v2-migration'],
            },
          );
        if (!dependencies.presentation) return unavailable('direct session metadata projection');
        if (connection.snapshot.seq === null)
          return publicError(503, 'hydration_unavailable', 'session has no accepted hydration cursor', true, {
            reloadRequired: true,
          });
        const metadata = await dependencies.presentation.metadata(principal, connection.snapshot);
        const pending = connection.snapshot.pendingInteractions[0];
        const budget = connection.snapshot.pendingBudgets?.[0];
        // Same snapshot cut as the raw public interaction records. The DTO is the
        // existing resolver contract, not a second attachment or a guessed revision.
        const interaction = pending
          ? pendingInteractionEntry(interactions, connection.snapshot.sessionId, { interaction: pending })
          : budget
          ? pendingInteractionEntry(interactions, connection.snapshot.sessionId, { budget })
          : null;
        // The snapshot is the current accepted projection through this seq, not a replay event.
        // Consumers must open the v2 SSE with after=seq and never re-apply this snapshot.
        return {
          status: 200,
          headers: {
            'x-term2-hydration-format': 'agent-wire-v2',
            'x-term2-hydration': 'current-accepted',
          },
          body: {
            schemaVersion: 2,
            kind: 'snapshot',
            sessionId: connection.snapshot.sessionId,
            seq: connection.snapshot.seq,
            snapshot: connection.snapshot,
            interaction,
            earliestReplayableSequence: metadata.earliestReplayableSequence,
          },
        };
      }
      return dependencies.presentation
        ? {
            status: 200,
            body: {
              session: await projectServerSession(
                connection.snapshot,
                principal,
                dependencies.presentation,
                interactions,
              ),
            },
          }
        : unavailable('direct session metadata projection');
    }
    case 'message_submit': {
      const direct = input.url.searchParams.get('format') === 'direct';
      const message = validate.directMessage(body, direct);
      if (!message) return invalid('message request is invalid');
      let submitText = message.text;
      if (message.skill) {
        if (!dependencies.presentation?.prepareSkillText) return unavailable('skill injection');
        const prepared = await dependencies.presentation.prepareSkillText(
          principal,
          connection.snapshot,
          message.skill,
          message.text,
        );
        if (prepared === null) return invalid('unknown skill');
        submitText = prepared;
      }
      const command = parseWireCommand({
        type: 'submit',
        requestId: message.clientRequestId,
        text: submitText,
        origin: { kind: 'api', id: claims.sub },
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(message.delivery !== undefined ? { delivery: message.delivery } : {}),
        ...(message.expectedSteerTurnId !== undefined ? { expectedSteerTurnId: message.expectedSteerTurnId } : {}),
      });
      const result = await connection.send(command);
      if (!result.ok) return commandFailure(result);
      if (result.kind !== 'admitted') return unavailable('message admission receipt');
      const admission = originalAdmission(result.admission);
      if (admission.kind === 'rejected') return rejectedAdmission(admission.reason);
      if (direct) return { status: 202, body: result };
      if (!admission.turnId)
        return publicError(
          503,
          'admission_receipt_unavailable',
          'message was durably admitted but Session did not supply its turn identity; retry only with the same clientRequestId',
          false,
          { accepted: true, sessionId: connection.sessionId, clientRequestId: message.clientRequestId, admission },
        );
      return {
        status: 202,
        body: {
          sessionId: connection.sessionId,
          clientRequestId: message.clientRequestId,
          turnId: admission.turnId,
          accepted: true,
          replayed: result.admission.kind === 'duplicate',
        },
      };
    }
    case 'interaction_resolve': {
      const direct = input.url.searchParams.get('format') === 'direct';
      if (!direct && !validate.isInteractionResolveRequest(body)) return invalid('interaction request is invalid');
      if (!direct && (body as { answer?: unknown }).answer === 'take_over_review') {
        const result = await connection.send({ type: 'take_over_review', requestId: route.interactionId! });
        if (!result.ok) return commandFailure(result);
        if (result.kind !== 'accepted') return unavailable('review takeover receipt');
        return {
          status: 202,
          body: {
            sessionId: connection.sessionId,
            turnId: connection.snapshot.activeTurnId ?? '',
            interactionId: route.interactionId!,
            accepted: true,
          },
        };
      }
      const interaction = connection.snapshot.pendingInteractions.find(
        (entry) => entry.requestId === route.interactionId,
      );
      if (!interaction) {
        const budget = connection.snapshot.pendingBudgets?.find((entry) => entry.requestId === route.interactionId);
        if (!budget) return publicError(409, 'stale_interaction', 'interaction is stale');
        return resolveBudget(input, budget, direct, interactions);
      }
      let command: WireCommand;
      if (direct) {
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'decision')
        )
          return invalid('interaction request is invalid');
        command = parseWireCommand({
          type: 'answer',
          requestId: interaction.requestId,
          decision: (body as { decision?: unknown }).decision,
          provenance: { source: 'user', automaticApproval: false },
        });
      } else {
        const resolution = interactions.resolve(
          connection.sessionId,
          interaction,
          body as import('./server-contracts.js').InteractionResolveBody,
        );
        if (resolution.kind === 'next')
          return { status: 200, body: { accepted: false, interaction: resolution.interaction } };
        command = {
          type: 'answer',
          requestId: interaction.requestId,
          decision: resolution.decision,
          provenance: { source: 'user', automaticApproval: false },
        };
      }
      if (
        command.type === 'answer' &&
        command.decision.kind === 'grant' &&
        !isOfferedApprovalGrant(interaction, command.decision.grant)
      )
        return invalid(direct ? 'interaction grant is not supported' : 'interaction decision is invalid');
      const result = await connection.send(command);
      if (!result.ok) return commandFailure(result);
      if (result.kind !== 'accepted') return unavailable('interaction receipt');
      interactions.forget(connection.sessionId, interaction.requestId);
      return {
        status: 202,
        body: {
          sessionId: connection.sessionId,
          turnId: interaction.turnId,
          interactionId: interaction.requestId,
          accepted: true,
        },
      };
    }
    case 'session_update':
      return configureSession(input, dependencies);
    case 'command_invoke': {
      if (!validate.isCommandBody(body)) return invalid('command request is invalid');
      return invokeServerCommand(input, body);
    }
    case 'abort': {
      if (!validate.isTurnBody(body)) return invalid('abort request is invalid');
      // The expected identity is checked by the Session capability under admission ownership.
      // Never read the foreground and then send an untargeted cancel: it may hit a successor.
      const result = await connection.send({
        type: 'cancel',
        target: { kind: 'foreground' },
        expectedTurnId: body.turnId,
        discardQueue: body.discardQueue ?? true,
        ...(body.returnSteers !== undefined ? { returnSteers: body.returnSteers } : {}),
      });
      if (!result.ok) return commandFailure(result);
      if (result.kind !== 'abort') return unavailable('turn abort receipt');
      if (result.result.kind === 'not_admitting')
        return publicError(409, 'session_not_admitting', 'session is interrupted', false, {
          abortStatus: 'not_admitting',
        });
      if (result.result.kind === 'no_op') {
        // Accepted terminal evidence is not proof of physical cleanup. Never infer
        // this discriminator from a possibly older/newer attachment snapshot.
        return result.result.status === 'terminal_accepted'
          ? {
              status: 200,
              body: {
                sessionId: connection.sessionId,
                turnId: result.result.turnId,
                accepted: false,
                alreadySettled: true,
                abortStatus: result.result.status,
              },
            }
          : publicError(409, 'session_not_admitting', 'turn cancellation was not admitted', false, {
              turnId: result.result.turnId,
              abortStatus: result.result.status,
            });
      }
      return {
        status: 202,
        body: {
          sessionId: connection.sessionId,
          turnId: result.result.turnId,
          accepted: true,
          ...(result.result.returnedSteers ? { returnedSteers: result.result.returnedSteers } : {}),
        },
      };
    }
    case 'session_rewind_targets': {
      const result = await connection.send({ type: 'list_rewind_targets' });
      if (!result.ok) return commandFailure(result);
      if (result.kind !== 'rewind_targets') return unavailable('rewind targets');
      return { status: 200, body: { targets: result.targets } };
    }
    case 'session_rewind': {
      if (!validate.isRewindBody(body)) return invalid('rewind request is invalid');
      const result = await connection.send({
        type: 'rewind',
        commandId: body.clientRequestId,
        targetId: body.targetId,
        admission: 'idle',
        ...(body.expectedRevision ? { expectedRevision: body.expectedRevision } : {}),
      });
      return projectServerRewind(result);
    }
    case 'session_conversation_editor': {
      if (!dependencies.presentation?.conversationEditor) return unavailable('conversation editing');
      if (!claims.workspaceId) return invalid('workspace binding is required');
      if (!isConversationEditorRequest(body)) return invalid('conversation editor request is invalid');
      const result = await dependencies.presentation.conversationEditor(
        principal,
        connection.snapshot,
        claims.workspaceId,
        body,
      );
      // The child was published on disk without opening a runtime. Refresh the
      // same catalogue used by session_list before the browser looks it up.
      if (result.kind === 'committed') await dependencies.sessionIndex?.seed();
      return { status: 200, body: result };
    }
    case 'session_edit_retry': {
      const edit = validate.editRetryBody(body);
      if (!edit) return invalid('edit retry request is invalid');
      // Reuse the direct decoder's strict image/base64 rules before any effect.
      const command = parseWireCommand({
        type: 'edit_retry',
        commandId: edit.clientRequestId,
        targetId: edit.targetId,
        admission: 'idle',
        ...(edit.expectedRevision !== undefined ? { expectedRevision: edit.expectedRevision } : {}),
        content: [{ type: 'text', text: edit.text }, ...(edit.attachments ?? [])],
      });
      return projectServerNativeCommand(await connection.send(command));
    }
    case 'session_queue': {
      if (!validate.isQueueBody(body)) return invalid('queue request is invalid');
      const command: WireCommand =
        body.action === 'edit'
          ? {
              type: 'queue_edit',
              messageId: body.messageId,
              text: body.text,
              ...(body.attachments ? { attachments: body.attachments } : {}),
            }
          : body.action === 'retract'
          ? { type: 'queue_retract', messageId: body.messageId }
          : body.action === 'resume'
          ? { type: 'queue_resume' }
          : { type: 'queue_discard' };
      const result = await connection.send({ ...command, expectedQueueRevision: body.expectedQueueRevision });
      if (!result.ok && result.code === 'too_late')
        return publicError(409, 'too_late', 'The queue changed. Review it before trying again.');
      if (!result.ok) return commandFailure(result);
      return { status: 200, body: { ok: true } };
    }
    case 'session_task_control': {
      if (!validate.isTaskControlBody(body)) return invalid('task control request is invalid');
      const command: WireCommand =
        body.action === 'drain_notifications'
          ? { type: 'drain_background_notifications', requestId: body.clientRequestId }
          : { type: 'task_control', taskId: body.taskId, action: body.action };
      const result = await connection.send(command);
      if (!result.ok) return commandFailure(result);
      return { status: 200, body: { ok: true, result } };
    }
    case 'session_files': {
      if (!dependencies.presentation?.listFiles) return unavailable('workspace file listing');
      return { status: 200, body: await dependencies.presentation.listFiles(principal, connection.snapshot) };
    }
    case 'session_file_read': {
      if (!dependencies.presentation?.readFile) return unavailable('workspace file reading');
      const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
      const filePath = obj && Object.keys(obj).length === 1 && typeof obj.path === 'string' ? obj.path : null;
      if (!filePath || filePath.length > 4096 || filePath.includes('\0')) return invalid('file path is invalid');
      return { status: 200, body: await dependencies.presentation.readFile(principal, connection.snapshot, filePath) };
    }
    case 'session_image': {
      const image = imageInSnapshot(connection.snapshot, route.imageRef!);
      return image
        ? { status: 200, body: { mediaType: image.mediaType, data: image.data } }
        : publicError(404, 'not_found', 'image not found');
    }
    case 'session_quota':
      return { status: 200, body: subscriptionQuotaView(connection.snapshot) };
    case 'session_history':
      return { status: 200, body: { previousSegments: connection.snapshot.previousSegments ?? [] } };
    case 'session_branch': {
      const branch = (connection.snapshot.branches ?? []).find((entry) => entry.taskId === route.taskId) ?? null;
      return { status: 200, body: { branch } };
    }
    case 'session_goal': {
      if (!dependencies.presentation?.setGoal) return unavailable('session goal');
      const action = validate.parseGoalBody(body);
      if (!action) return invalid('goal request is invalid');
      await dependencies.presentation.setGoal(principal, connection.snapshot, action);
      return { status: 200, body: { ok: true } };
    }
    default:
      return publicError(403, 'gateway_unavailable', 'gateway operation is unavailable');
  }
}
/** Budget decisions go through the non-tool answer capability with authenticated user provenance. */
async function resolveBudget(
  input: ServerSessionRequest,
  budget: import('../protocol/wire.js').WireBudgetRequest,
  direct: boolean,
  interactions: ServerInteractions,
): Promise<ServerResult> {
  const { body, connection } = input;
  let command: WireCommand;
  if (direct) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'decision'))
      return invalid('budget request is invalid');
    command = parseWireCommand({
      type: 'answer_budget',
      requestId: budget.requestId,
      decision: (body as { decision?: unknown }).decision,
      provenance: { source: 'user', automaticApproval: false },
    });
    if (
      command.type === 'answer_budget' &&
      command.decision.kind === 'extend' &&
      command.decision.grantedBy !== 'human'
    )
      return invalid('HTTP budget extensions require human authority');
  } else {
    command = {
      type: 'answer_budget',
      requestId: budget.requestId,
      decision: interactions.resolveBudget(budget, body as import('./server-contracts.js').InteractionResolveBody),
      provenance: { source: 'user', automaticApproval: false },
    };
  }
  const result = await connection.send(command);
  if (!result.ok) return commandFailure(result);
  if (result.kind !== 'accepted') return unavailable('budget answer receipt');
  return {
    status: 202,
    body: { sessionId: connection.sessionId, turnId: budget.turnId, interactionId: budget.requestId, accepted: true },
  };
}
/** Single HTTP-side offered-grant check shared by card and direct interaction resolution. */
function isOfferedApprovalGrant(interaction: WireInteraction, grant: WireGrant): boolean {
  return interaction.kind === 'approval' && interaction.supportedGrants.includes(grant);
}
function invalid(message: string): ServerResult {
  return publicError(400, 'validation_error', message);
}
function originalAdmission(admission: WireAdmission): Exclude<WireAdmission, { kind: 'duplicate' }> {
  return admission.kind === 'duplicate' ? admission.original : admission;
}
function rejectedAdmission(reason: string): ServerResult {
  if (reason === 'queue_full') return publicError(429, 'queue_full', 'message queue is full', true);
  if (reason === 'request_conflict')
    return publicError(409, 'idempotency_conflict', 'request conflicts with an existing admission');
  return publicError(409, 'session_not_admitting', 'session is not admitting messages');
}
