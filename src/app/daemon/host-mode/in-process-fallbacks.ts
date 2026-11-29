/**
 * Launch facts that keep a TUI or headless run in-process although daemon mode is on.
 */
import type { LoggingService } from '../../../session/logging/logging-service.js';
import { discoverHookFiles } from '../../../session/hooks/hook-discovery.js';
import type { ProfileSelection } from '../../tool-contract.js';
import { daemonModeEnabled, daemonUnavailableReason } from './daemon-mode.js';

export class DaemonHooksUnavailable extends Error {}

/** An older daemon may stay active during a client upgrade. Do not silently drop configured hooks. */
export async function requireDaemonHookSupport(
  capabilities: readonly string[],
  cwd: string,
  { settings }: ProfileSelection,
): Promise<void> {
  if (capabilities.includes('public_hooks')) return;
  const result = await discoverHookFiles({
    cwd,
    userEnabled: settings.getDynamic('hooks.user.enabled') !== false,
    projectEnabled: settings.getDynamic('hooks.project.enabled') !== false,
    trustedProjectRoots: (settings.getDynamic('hooks.trustedProjectRoots') as string[] | undefined) ?? [],
  });
  if (result.files.length || result.diagnostics.some((diagnostic) => diagnostic.code === 'discovery_failed')) {
    throw new DaemonHooksUnavailable('the running term2 daemon does not support public hooks');
  }
}

/**
 * True to use the daemon: daemon mode is on and the launch is not over SSH (the daemon has no SSH
 * execution target). Report why it stays in-process if no daemon socket is possible.
 */
export function daemonAllowedFor(
  launch: {
    readonly conversationsDir: string;
    readonly ssh?: unknown;
    readonly selection: { readonly logger: Pick<LoggingService, 'info'> };
  },
  /** Tells the user why this run is in-process, as `term2 serve` and `term2 acp` do on stderr. */
  report?: (line: string) => void,
): boolean {
  if (!daemonModeEnabled() || launch.ssh) return false;
  const { conversationsDir, selection } = launch;
  const reason = daemonUnavailableReason({ conversationsDir });
  if (reason !== null) {
    selection.logger.info(`Running in-process: ${reason}`);
    report?.(`term2: running in-process: ${reason}`);
  }
  return reason === null;
}
