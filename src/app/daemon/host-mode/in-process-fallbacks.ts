/**
 * Launch facts that keep a TUI or headless run in-process although daemon mode is on (D017),
 * because the daemon would not do for it what an in-process host does today:
 *
 * - Public hooks: the daemon composes no hook runtime (`hooks: null`), so a user or trusted
 *   project hook would silently stop firing.
 * - Terminal program status (OSC 7501, for example under `hc`): only the launching process owns
 *   the terminal it reports to.
 *
 * Both are checked read-only, with the same settings and discovery an in-process host uses.
 */
import fs from 'node:fs';
import { discoverHookFiles } from '../../../session/hooks/hook-discovery.js';
import type { LoggingService } from '../../../session/logging/logging-service.js';
import type { ISettingsService } from '../../../shared/service-interfaces.js';
import { daemonModeEnabled, daemonUnavailableReason } from './daemon-mode.js';

async function hooksNeedInProcess(settings: ISettingsService, cwd: string): Promise<string | null> {
  try {
    const discovered = await discoverHookFiles({
      cwd,
      userEnabled: settings.get('hooks.user.enabled') !== false,
      projectEnabled: settings.get('hooks.project.enabled') !== false,
      trustedProjectRoots: (settings.get('hooks.trustedProjectRoots') as string[] | undefined) ?? [],
    });
    if (discovered.files.length > 0) return 'the term2 daemon does not run public hooks yet';
    // Discovery reports I/O trouble as diagnostics with no files, not as a throw: unknown is not "none".
    const failed = discovered.diagnostics.find((diagnostic) => diagnostic.code === 'discovery_failed');
    return failed
      ? `could not check for hooks (${failed.message}${failed.source?.path ? `: ${failed.source.path}` : ''})`
      : null;
  } catch (error) {
    // Fail closed: if hooks cannot be checked, the daemon (which runs none) must not be assumed fine.
    return `could not check for hooks (${error instanceof Error ? error.message : String(error)})`;
  }
}

async function programStatusNeedsInProcess(programStatus: Promise<boolean>): Promise<string | null> {
  return (await programStatus.catch(() => false))
    ? 'this terminal takes program status reports, which only an in-process host can send it'
    : null;
}

/**
 * True to use the daemon: daemon mode is on and the launch is not over SSH (the daemon has no SSH
 * execution target). False after logging (and reporting through `report`) why it stays in-process otherwise (no daemon socket is
 * possible, hooks are configured, or the terminal takes program status).
 */
export async function daemonAllowedFor(
  launch: {
    readonly conversationsDir: string;
    readonly ssh?: unknown;
    readonly selection: { readonly settings: ISettingsService; readonly logger: Pick<LoggingService, 'info'> };
  },
  programStatus: Promise<boolean>,
  /** Tells the user why this run is in-process, as `term2 serve` and `term2 acp` do on stderr. */
  report?: (line: string) => void,
): Promise<boolean> {
  if (!daemonModeEnabled() || launch.ssh) return false;
  const { conversationsDir, selection } = launch;
  const reason =
    daemonUnavailableReason({ conversationsDir }) ??
    (await hooksNeedInProcess(selection.settings, fs.realpathSync(process.cwd()))) ??
    (await programStatusNeedsInProcess(programStatus));
  if (reason !== null) {
    selection.logger.info(`Running in-process: ${reason}`);
    report?.(`term2: running in-process: ${reason}`);
  }
  return reason === null;
}
