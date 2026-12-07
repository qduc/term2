/**
 * The launch parameters the daemon TUI sends: at startup, for `/resume`, and when it reattaches after
 * its connection dropped. The daemon's launch gate (`launch-gate.ts`) holds each attach to them.
 */
import type { RemoteDirectHost } from '../../../host/daemon/remote-direct-host.js';
import { ClientApiRpcError } from '../../../host/daemon/daemon-errors.js';
import type { SessionLaunchParams } from '../../../protocol/client-api/client-api-schema.js';
import type { DirectConnection, DirectReplayConnection } from '../../../host/in-process-direct-types.js';
import { LOCAL_PRINCIPAL } from '../../application-workspaces.js';
import type { DirectLaunchRequest } from '../../launch/launch-types.js';
import { launchOverrides, launchPostureOverrides } from './launch-overrides.js';

export type InteractiveRequest = Extract<DirectLaunchRequest, { readonly kind: 'interactive' }>;

export function buildLaunchParams(request: InteractiveRequest, root: string): SessionLaunchParams {
  const { settings } = request.selection;
  const selection: SessionLaunchParams['selection'] =
    request.resumeId === undefined
      ? { kind: 'new' }
      : request.fork
      ? { kind: 'fork', sessionId: request.resumeId }
      : { kind: 'resume', sessionId: request.resumeId };
  return {
    cwd: root,
    selection,
    clientMode: 'interactive',
    ...launchOverrides(settings, request.resumeConfiguration),
    ...(request.profileExplicit
      ? { profileId: String(settings.get('app.activeProfileId')), profileExplicit: true }
      : {}),
    ...(request.goal
      ? {
          goal: {
            text: request.goal.outcome,
            ...(request.goal.successCriteria ? { successCriteria: request.goal.successCriteria } : {}),
          },
        }
      : {}),
  };
}

/** The launch gate refused: the session runs looser than asked and is in use, or is another workspace's. */
export function isLaunchRefusal(error: unknown): boolean {
  return error instanceof ClientApiRpcError && (error.code === 'busy' || error.code === 'forbidden');
}

/**
 * Re-admits a session this TUI had open through the same launch gate as `/resume`, before it reattaches
 * after its connection dropped. The approval mode and sandbox it last saw travel as explicit values, so
 * settings it carried (from `/clear`, say) survive a reopen, and a session another launch reopened
 * looser meanwhile is reopened as it was, or refused while that other client still uses it.
 */
async function readmitDaemonTuiSession(
  host: Pick<RemoteDirectHost, 'launchSession'>,
  root: string,
  sessionId: string,
  last: { getDynamic(key: string): unknown } | null,
): Promise<void> {
  const approvalMode = last?.getDynamic('shell.autoApproveMode');
  const sandboxEnabled = last?.getDynamic('sandbox.enabled');
  await host.launchSession({
    cwd: root,
    selection: { kind: 'resume', sessionId },
    clientMode: 'interactive',
    ...(typeof approvalMode === 'string' ? { approvalMode: approvalMode as SessionLaunchParams['approvalMode'] } : {}),
    ...(typeof sandboxEnabled === 'boolean' ? { sandboxEnabled } : {}),
  });
}

/** A `/resume` target's launch: only the posture flags, so the session keeps its own model, profile and goal. */
export function resumeLaunchParams(request: InteractiveRequest, root: string, sessionId: string): SessionLaunchParams {
  return {
    cwd: root,
    selection: { kind: 'resume', sessionId },
    clientMode: 'interactive',
    ...launchPostureOverrides(request.selection.settings),
  };
}

/**
 * Reattaches this TUI to a session after its stream or connection dropped: each attach is re-admitted
 * through the launch gate first (`readmitDaemonTuiSession`), then made from `fromSeq` when there is one,
 * else from a snapshot. Resolves null when the attaches failed for another reason (a dead transport, say:
 * the caller reconnects); a launch refusal is thrown, since attaching as a plain viewer would skip the gate.
 */
export async function reattachDaemonTuiSession(
  host: Pick<RemoteDirectHost, 'launchSession' | 'connect'>,
  root: string,
  sessionId: string,
  last: { getDynamic(key: string): unknown } | null,
  fromSeq: number | null,
  onFailure?: (error: unknown) => void,
): Promise<DirectConnection | DirectReplayConnection | null> {
  const attempts: (() => Promise<DirectConnection | DirectReplayConnection>)[] = [
    ...(fromSeq !== null ? [() => host.connect(LOCAL_PRINCIPAL, sessionId, fromSeq)] : []),
    () => host.connect(LOCAL_PRINCIPAL, sessionId),
  ];
  for (const attach of attempts) {
    try {
      await readmitDaemonTuiSession(host, root, sessionId, last);
      return await attach();
    } catch (error) {
      if (isLaunchRefusal(error)) throw error;
      onFailure?.(error);
      // A replay the daemon cannot serve falls back to a snapshot attach; anything else ends with null.
    }
  }
  return null;
}
