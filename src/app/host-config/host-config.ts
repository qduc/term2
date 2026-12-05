/**
 * Direct host/config composition for HTTP, TUI, ACP and the app-owned server.
 *
 * Workspace grants, settings, credentials and OAuth are global. They never
 * create a Session or write a conversation fact. The app owns the one DirectHost
 * and its store; this module does not start another. Session ownership is the
 * direct-log binding `{ client: ownerUserId, id: workspaceId }`.
 * `autoApprove` and unsandboxed tools stay off. Transport secrets stay in the server verifier.
 */
export {
  DirectHostConfigError,
  directHostConfigFailure,
  isDirectHostConfigError,
  requirePrincipal,
} from './host-config-error.js';
export type {
  DirectHostConfigErrorCode,
  DirectHostConfigFailure,
  DirectHostConfigSurface,
} from './host-config-error.js';
export { DirectWorkspaceAuthority, serverWorkspaceAdministration } from './host-config-workspace.js';
export type {
  CandidateBrowse,
  CandidateSelection,
  CandidateValidation,
  DirectWorkspaceGrantInput,
  WorkspaceAlias,
  WorkspaceAuthorityResult,
  WorkspaceAccess,
  WorkspaceGrantChange,
} from './host-config-workspace.js';
export { DirectGlobalConfiguration } from './host-config-settings.js';
export type { SettingsProjection } from './host-config-settings.js';
import { createSettingsService } from '../settings/settings.js';
import { loadSettingsFromFile } from '../../config/settings/file/settings-persistence.js';
import { SettingsSchema } from '../../config/settings/settings-schema.js';
import { resolveSettingsDirectory } from '../../config/settings/settings-path.js';
import { createDirectAccountPorts } from '../cli-account-commands.js';
import type { DirectSettingsBackend } from './host-config-settings.js';

/** Compose global ports around one settings owner; never opens a Session or conversation log. */
export function createDirectProductPorts(
  options: {
    settingsDir?: string;
    env?: NonNullable<Parameters<typeof createSettingsService>[0]>['env'];
    loggingServiceOptions?: NonNullable<Parameters<typeof createSettingsService>[0]>['loggingServiceOptions'];
    /** False for the daemon: loading settings never writes settings.json (`SettingsService`, D014). */
    startupWrites?: boolean;
  } = {},
): {
  readonly service: ReturnType<typeof createSettingsService>;
  readonly settings: DirectSettingsBackend;
} & ReturnType<typeof createDirectAccountPorts> {
  const service = createSettingsService({
    ...(options.settingsDir ? { settingsDir: options.settingsDir } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.loggingServiceOptions ? { loggingServiceOptions: options.loggingServiceOptions } : {}),
    ...(options.startupWrites === false ? { startupWrites: false } : {}),
    disableFilePersistence: false,
  });
  return {
    service,
    settings: {
      get: (key) => service.getDynamic(key),
      getSource: (key) => service.getSource(key),
      setPersistent: (key, value) => service.setPersistentDynamic(key, value),
      setPersistentTransaction: (changes) => service.setPersistentDynamicTransaction(changes),
      reset: (key) => service.reset(key),
      // Another process (the TUI) may have changed the file since this service loaded it.
      getStored: (key) => {
        const loaded = loadSettingsFromFile({
          settingsDir: options.settingsDir ?? resolveSettingsDirectory(),
          schema: SettingsSchema,
          disableLogging: true,
        });
        if (loaded.hadErrors || loaded.versionRefusal) return undefined;
        return key
          .split('.')
          .reduce<unknown>(
            (value, part) =>
              value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined,
            loaded.validated,
          );
      },
    },
    ...createDirectAccountPorts(service),
  };
}
export { bindDirectSessionAccess, directServeToolPosture } from './host-config-access.js';
export type { DirectBoundSessionStore } from './host-config-access.js';
