/**
 * The launch choices a local daemon client sends with `session.launch` (D014): what its own command line
 * or launch environment set. An in-process host reads these from the settings its process loaded
 * (CLI > environment > settings.json). The daemon's settings come from the daemon's own start, so a value
 * a client does not send is the daemon's saved one, and a client that dropped its `--approval-mode` or
 * `SANDBOX_ENABLED` would run with a posture it never asked for.
 *
 * A setting counts as a launch choice when its source is `cli` or `env`. `--auto-approve` raising a
 * saved `off` to `auto` (`raiseOffForAutoApprove`) is a `persist: false` set, which reads as `cli`.
 * The daemon's launch gate (`launch-gate.ts`) applies the posture fields and refuses a launch that would
 * loosen a session another client holds.
 */
import type { SessionLaunchParams } from '../../../protocol/client-api/client-api-schema.js';
import type { DirectCommandConfiguration } from '../../../session/commands/command-types.js';
import type { ISettingsService } from '../../../shared/service-interfaces.js';

export type LaunchOverrides = Pick<
  SessionLaunchParams,
  'model' | 'reasoning' | 'approvalMode' | 'showReview' | 'sandboxEnabled' | 'supervised'
>;

function isLaunchChoice(settings: Pick<ISettingsService, 'getSource'>, key: string): boolean {
  const source = settings.getSource?.(key);
  return source === 'cli' || source === 'env';
}

/** The posture fields alone: what a `/resume` or a reattach carries, so a session keeps its own model and goal. */
export function launchPostureOverrides(
  settings: Pick<ISettingsService, 'get' | 'getSource'>,
): Pick<LaunchOverrides, 'approvalMode' | 'showReview' | 'sandboxEnabled' | 'supervised'> {
  const approvalMode = isLaunchChoice(settings, 'shell.autoApproveMode')
    ? settings.get('shell.autoApproveMode')
    : undefined;
  const showReview = isLaunchChoice(settings, 'shell.showReview') ? settings.get('shell.showReview') : undefined;
  const sandboxEnabled = isLaunchChoice(settings, 'sandbox.enabled') ? settings.get('sandbox.enabled') : undefined;
  return {
    ...(approvalMode ? { approvalMode } : {}),
    ...(showReview !== undefined ? { showReview } : {}),
    ...(sandboxEnabled !== undefined ? { sandboxEnabled } : {}),
    ...(process.env.TERM2_SUPERVISED === '1' ? { supervised: true as const } : {}),
  };
}

/** Model, effort and posture a launch carries; an explicit resume configuration wins for model and effort. */
export function launchOverrides(
  settings: Pick<ISettingsService, 'get' | 'getSource'>,
  resumeConfiguration: DirectCommandConfiguration | undefined,
): LaunchOverrides {
  const model =
    resumeConfiguration?.model ??
    (isLaunchChoice(settings, 'agent.modelSelection') ? settings.get('agent.modelSelection') : undefined);
  const reasoning =
    resumeConfiguration?.reasoning ??
    (isLaunchChoice(settings, 'agent.reasoningEffort') ? settings.get('agent.reasoningEffort') : undefined);
  return {
    ...(model ? { model: { provider: model.provider, model: model.model } } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...launchPostureOverrides(settings),
  };
}
