/**
 * The data the ported legacy menus (clients/tui/menus/) read, served from the
 * same legacy services their source counterparts called. Session settings are
 * the attached session's live settings, never launch defaults.
 */
import {
  getAllSettingDescriptions,
  getSettingLabel,
  getSettingMetadata,
  isBooleanSetting,
  isDurationSetting,
  isKnownSettingKey,
  isNumberSetting,
  isSecretSetting,
  isStringSetting,
  isUsdMicrosSetting,
} from '../../config/settings/settings-ui-metadata.js';
import { SETTING_KEYS } from '../../config/settings/settings-schema.js';
import { SETTING_ENV_VARIABLES } from '../../config/settings/settings-env.js';
import { SETTINGS_CATEGORIES } from '../settings/settings-completion-config.js';
import {
  buildSettingsList,
  filterSettingsByCategory,
  filterSettingsByQuery,
  getSettingCategory,
} from '../settings/settings-completion-logic.js';
import {
  buildSettingValueSuggestions,
  fetchLiveSettingValueSuggestions,
  filterSettingValueSuggestionsByQuery,
  mergeSettingValueSuggestions,
} from '../value-suggestions.js';
import { parseSettingValueForKey } from '../settings/settings-command.js';
import { isDeepStrictEqual } from 'node:util';
import {
  SUBAGENT_POOL_SETTING_KEYS,
  getSubagentPoolEntryShape,
  getSubagentPoolRoleLabel,
} from '../../config/settings/subagent-pool-config.js';
import { getWorkspaceEntries, getWorkspaceEntriesMeta, refreshWorkspaceEntries } from '../file-service.js';
import { copyToClipboard } from '../../shared/utils/clipboard.js';
import { loginFromMenu } from '../daemon/daemon-tui-providers.js';
import type { LoggingService } from '../../session/logging/logging-service.js';

import type { ISettingsService } from '../../shared/service-interfaces.js';
import {
  PROVIDER_TYPES,
  getProviderLabel,
  isProviderBuiltIn,
  validateWizardName,
  validateWizardUrl,
  loadProviderItems,
  type CustomProviderDraft,
} from '../../model/providers/provider-service.js';
import { ProviderManagementSession } from '../../model/providers/provider-management-session.js';
import { exportProviderBundle, importProviderBundle } from '../../model/providers/transfer/provider-bundle.js';
import { resolveProviderId, resolveProviderName } from '../../config/settings/custom-provider-normalization.js';
import {
  isOAuthAccountProvider,
  listOAuthAccounts,
  oauthLoginCommand,
  removeOAuthAccount,
  setActiveOAuthAccount,
} from '../../model/providers/oauth-accounts.js';
import { PROVIDER_PRESETS } from '../../model/providers/provider-presets.js';
import { getAllProviders, getProvider, getProviderIds } from '../../model/providers/index.js';
import { filterModels } from '../../model/model-service.js';
import { getFavoriteModelInfos, toggleFavoriteModel } from '../../model/models/model-favorites.js';
import { ModelCatalogSession, orderedProviderIds } from '../../model/models/model-catalog-session.js';
import {
  commitNicknameEdit,
  getNicknameEntries,
  getNicknameLabels,
  getNicknameModelInfos,
  removeNicknameTarget,
} from '../../model/models/model-nicknames.js';
import { RUNTIME_MODIFIABLE_SETTINGS } from '../../config/settings/settings-schema.js';
import {
  getAvailableProviderIds,
  getProviderCredentialSettingKey,
  getProviderIdForCredentialSettingKey,
  hasProviderCredentials,
  isProviderDisabled,
  resolveProviderCredentials,
  setProviderDisabled,
} from '../../model/provider-credentials.js';
import type {
  MenuConversationEntry,
  MenuModelCatalog,
  MenuModelInfo,
  MenuPathEntry,
  MenuSettingsService,
  MenuWorkspaceEntriesMeta,
  TuiMenus,
  TuiModelSettings,
  TuiProviderMenu,
} from '../../clients/tui/integration.js';
import type { TuiBackend } from '../lib/tui-backend.js';

import { displaySessionId } from '../../protocol/session-id.js';

/** Legacy listRecentConversations' limit (source/app.tsx listSavedConversations). */
const RECENT_CONVERSATIONS = 10;

type MenuOptions = {
  readonly unconfiguredSessionId?: string;
  readonly backend: TuiBackend;
  readonly logger: LoggingService;
  /** The workspace the TUI was launched in: saved conversations and skills are listed for it. */
  readonly root: string;
  readonly currentSessionId: () => string;
};

function createDaemonModelCatalog(backend: TuiBackend, sessionId: string): MenuModelCatalog {
  const cache = new Map<string, MenuModelInfo[]>();
  const forceRefresh = new Set<string>();
  return {
    getCached: (provider) => cache.get(provider),
    async load(provider) {
      const refresh = forceRefresh.delete(provider);
      const cached = cache.get(provider);
      if (cached && !refresh) return { kind: 'cached', models: cached };
      const group = await backend.modelCatalog(sessionId, provider, { ...(refresh ? { refresh: true } : {}) });
      // A failed provider catalog must reach the picker as a failure ("Some providers failed: …"), not an empty list.
      if (group.error) throw new Error(group.error);
      const models = [...group.models];
      cache.set(provider, models);
      return { kind: 'loaded', models };
    },
    begin: () => undefined,
    refresh: (provider) => {
      forceRefresh.add(provider);
    },
    invalidate: (provider) => {
      cache.delete(provider);
      forceRefresh.add(provider);
    },
    clear: () => {
      cache.clear();
      forceRefresh.clear();
    },
  };
}

/**
 * Legacy hands the provider manager its one global SettingsService. Here writes go to the persistent service (as
 * legacy's did) and the active model is read from the attached session, which owns its own selection. A rename of
 * the active provider saves the renamed selection for the next session; this session keeps its own until /model.
 */
function providerSettings(persistent: ISettingsService, live: ISettingsService | null): ISettingsService {
  return {
    ...persistent,
    get: ((key: string) =>
      key === 'agent.modelSelection' && live ? live.get(key) : persistent.get(key as never)) as ISettingsService['get'],
    getDynamic: (key) => persistent.getDynamic(key),
    set: (key, value, options) => persistent.set(key, value, options),
    setDynamic: (key, value, options) => persistent.setDynamic(key, value, options),
    setPersistent: (key, value) => persistent.setPersistent(key, value),
    // Legacy has one settings service: a saved provider or key is at once what the session's
    // model picker and credential checks read (the session's copy never writes the file).
    setPersistentDynamic: (key, value) => {
      const result = persistent.setPersistentDynamic(key, value);
      live?.setPersistentDynamic(key, value);
      return result;
    },
  };
}

function createProviderMenu(
  persistent: ISettingsService,
  live: (sessionId: string) => ISettingsService | null,
  sessionAccount: TuiBackend['sessionAccount'],
) {
  const settings = (sessionId: string) => providerSettings(persistent, live(sessionId));
  const menu: TuiProviderMenu = {
    types: PROVIDER_TYPES,
    presets: () =>
      PROVIDER_PRESETS.filter((preset) => !preset.builtinProviderId || getProvider(preset.builtinProviderId)),
    list: (sessionId) => new ProviderManagementSession(settings(sessionId)).list(),
    save: (sessionId, draft, original) =>
      new ProviderManagementSession(settings(sessionId)).save(draft as CustomProviderDraft, original),
    delete: (sessionId, id) => new ProviderManagementSession(settings(sessionId)).delete(id),
    validateName: (sessionId, value, editing, original) =>
      validateWizardName(value, settings(sessionId), editing, original),
    validateUrl: validateWizardUrl,
    isBuiltIn: isProviderBuiltIn,
    label: getProviderLabel,
    getDynamic: (sessionId, key) => settings(sessionId).getDynamic(key),
    resolveProviderId,
    resolveProviderName,
    credentialSettingKey: getProviderCredentialSettingKey,
    hasCredentials: (sessionId, id) => hasProviderCredentials(settings(sessionId), id),
    isDisabled: (sessionId, id) => isProviderDisabled(settings(sessionId), id),
    setDisabled: (sessionId, id, disabled) => setProviderDisabled(settings(sessionId), id, disabled),
    isOAuthAccountProvider,
    listAccounts: (sessionId, id) =>
      isOAuthAccountProvider(id) ? listOAuthAccounts(id, sessionAccount(sessionId, id)) : [],
    loginCommand: (id) => (isOAuthAccountProvider(id) ? oauthLoginCommand(id) : ''),
    login: (_sessionId, id, options) => loginFromMenu(id, options),
    removeAccount: (id, account) => isOAuthAccountProvider(id) && removeOAuthAccount(id, account),
    setActiveAccount: (id, account) => isOAuthAccountProvider(id) && setActiveOAuthAccount(id, account),
    sessionAccount,
    exportBundle: (sessionId, password) => exportProviderBundle(settings(sessionId), password),
    importBundle: (sessionId, bundle, password, overwrite) =>
      importProviderBundle(settings(sessionId), bundle, password, { overwrite }),
  };
  return menu;
}

/** The legacy model services bound to one session's live settings. */
function modelSettings(live: ISettingsService, sessionId: string, options: MenuOptions): TuiModelSettings {
  const { backend } = options;
  const save = (key: 'agent.favoriteModels' | 'agent.modelNicknames') =>
    backend.persistentSettings.setPersistentDynamic(key, live.get(key));
  const isDaemon = backend.mode === 'daemon';
  const hasCreds = (id: string) =>
    isDaemon ? backend.providerStatus?.(sessionId, id)?.hasCredentials ?? false : hasProviderCredentials(live, id);
  const isDisabled = (id: string) =>
    isDaemon ? backend.providerStatus?.(sessionId, id)?.isDisabled ?? false : isProviderDisabled(live, id);
  return {
    get: (key) => live.get(key as never),
    getDynamic: (key) => live.getDynamic(key),
    isRuntimeModifiable: (key) => RUNTIME_MODIFIABLE_SETTINGS.has(key),
    onChange: live.onChange ? (listener) => live.onChange!(listener) : undefined,
    providerIds: () =>
      isDaemon && backend.providerIds ? backend.providerIds(sessionId).map((p) => p.id) : getProviderIds(),
    // Daemon mode: credentials live on the daemon host, so `live` (this process's projection-backed settings)
    // cannot resolve an inline `apiKey` or env key; use the daemon's own status like `availableProviderIds` does.
    orderedProviderIds: (ids) =>
      isDaemon ? ids.filter((id) => hasCreds(id) && !isDisabled(id)) : orderedProviderIds(live, ids),
    providers: () => (isDaemon && backend.providerIds ? backend.providerIds(sessionId) : getAllProviders()),
    providerLabel: (id) => (isDaemon ? backend.providerLabel?.(id) : undefined) ?? getProvider(id)?.label,
    availableProviderIds: (ids) =>
      isDaemon ? ids.filter((id) => hasCreds(id) && !isDisabled(id)) : getAvailableProviderIds(live, ids),
    hasProviderCredentials: hasCreds,
    unavailableReason: (id) => {
      if (!isDaemon) return resolveProviderCredentials(live, id).unavailableReason;
      if (hasCreds(id)) return undefined;
      if (id === 'codex') return 'missing-codex-login';
      if (id === 'grok') return 'missing-grok-login';
      return 'missing-credentials';
    },
    credentialSettingKey: getProviderCredentialSettingKey,
    providerIdForCredentialSettingKey: getProviderIdForCredentialSettingKey,
    createCatalog: () =>
      isDaemon
        ? createDaemonModelCatalog(backend, sessionId)
        : new ModelCatalogSession({ settingsService: live, loggingService: options.logger }),
    favoriteModelInfos: () => getFavoriteModelInfos(live),
    toggleFavorite(provider, modelId) {
      const favorited = toggleFavoriteModel(live, provider, modelId);
      save('agent.favoriteModels');
      return favorited;
    },
    nicknameEntries: () => getNicknameEntries(live),
    nicknameLabels: () => getNicknameLabels(live),
    nicknameModelInfos: () => getNicknameModelInfos(live),
    commitNickname(draft, providerIds) {
      const result = commitNicknameEdit(live, draft, providerIds);
      if (result.saved) save('agent.modelNicknames');
      return result;
    },
    removeNickname(target) {
      const removed = removeNicknameTarget(live, target);
      if (removed) save('agent.modelNicknames');
      return removed;
    },
    filterModels,
    providerItems: () =>
      isDaemon && backend.providerMenu ? backend.providerMenu.list(sessionId) : loadProviderItems(live),
  };
}

export function createDirectTuiMenus(options: MenuOptions): TuiMenus {
  const { backend, logger, root, currentSessionId } = options;
  const persistentSettings = backend.persistentSettings;
  const bySession = new Map<string, { live: ISettingsService; settings: TuiModelSettings }>();
  const services = new Map<string, MenuSettingsService>();
  let daemonPathsMeta: MenuWorkspaceEntriesMeta = {
    lastLoadedAt: null,
    totalEntries: 0,
    truncated: false,
    truncatedByTotalLimit: false,
    limit: 2_000,
  };
  let daemonPathsCache: MenuPathEntry[] | null = null;
  const loadDaemonPaths = async (force: boolean): Promise<MenuPathEntry[]> => {
    if (!force && daemonPathsCache) return daemonPathsCache;
    const loaded = await backend.workspaceFiles!(currentSessionId());
    daemonPathsCache = [...loaded.entries];
    daemonPathsMeta = loaded.meta;
    return daemonPathsCache;
  };
  return {
    requiresModelSelection: (sessionId) => sessionId === options.unconfiguredSessionId,
    copy: copyToClipboard,
    skills: { list: () => [...backend.skills(root, currentSessionId())] },
    resume: {
      // Legacy takes the 10 most recent session files, the one in use included (newest when it has not
      // been saved yet, as legacy writes it at launch), then hides it; the hook drops zero-message entries.
      async list(sessionId) {
        const { sessions } = await backend.listWorkspaceSessions(root);
        // Sessions still being worked on come first, however long ago they last changed.
        const ranked = [...sessions].sort(
          (a, b) =>
            Number(Boolean(b.activity)) - Number(Boolean(a.activity)) ||
            (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
        );
        const recent = ranked.some((session) => session.id === sessionId)
          ? ranked.slice(0, RECENT_CONVERSATIONS)
          : ranked.slice(0, RECENT_CONVERSATIONS - 1);
        return recent
          .filter((session) => session.id !== sessionId)
          .map(
            (session): MenuConversationEntry => ({
              id: displaySessionId(session.id),
              updatedAt: session.updatedAt ?? '',
              ...(session.title ? { firstUserMessage: session.title } : {}),
              ...(session.messageCount !== undefined ? { messageCount: session.messageCount } : {}),
              model: session.model.model,
              provider: session.model.provider,
              ...(session.activity ? { activity: session.activity } : {}),
            }),
          );
      },
    },
    settings: {
      lib: {
        SETTING_KEYS,
        SETTING_ENV_VARIABLES,
        SETTINGS_CATEGORIES,
        SETTING_DESCRIPTIONS: getAllSettingDescriptions(),
        buildSettingsList,
        filterSettingsByQuery,
        filterSettingsByCategory,
        getSettingCategory,
        getSettingMetadata,
        getSettingLabel,
        isSecretSetting,
        isStringSetting,
        isNumberSetting,
        isBooleanSetting,
        isDurationSetting,
        isUsdMicrosSetting,
        buildSettingValueSuggestions,
        fetchLiveSettingValueSuggestions: (key) => fetchLiveSettingValueSuggestions(key),
        mergeSettingValueSuggestions,
        filterSettingValueSuggestionsByQuery,
        parseSettingValueForKey,
      },
      // Legacy hooks take one SettingsService; this is the attached session's live one (no disk read).
      service(sessionId) {
        const cached = services.get(sessionId);
        if (cached) return cached;
        const settings = backend.liveSettings(sessionId) as ISettingsService & Partial<MenuSettingsService>;
        if (!settings) throw new Error('The attached session has no live settings.');
        const service: MenuSettingsService = {
          getDynamic: (key) => settings.getDynamic(key),
          getDefault: (key) => settings.getDefault!(key),
          // A session keeps its start facts (model, effort, profile) and every in-session change as unsaved
          // values, which legacy's service would report as 'cli'. Only a real launch flag is a command-line
          // flag; otherwise report the saved source where the value is the saved one, else 'config', as
          // legacy reported a change its menu had just saved.
          getSource: (key) => {
            const source = settings.getSource?.(key) ?? 'default';
            if (source !== 'cli') return source;
            const saved = persistentSettings.getSource?.(key) ?? 'default';
            if (saved === 'cli') return 'cli';
            return isDeepStrictEqual(settings.getDynamic(key), persistentSettings.getDynamic(key)) ? saved : 'config';
          },
          getStartupOverride: (key) => settings.getStartupOverride?.(key),
          isRuntimeModifiable: (key) => settings.isRuntimeModifiable?.(key) ?? RUNTIME_MODIFIABLE_SETTINGS.has(key),
          onChange: (listener) => settings.onChange?.((key) => listener(key)) ?? (() => undefined),
        };
        services.set(sessionId, service);
        return service;
      },
    },
    providers:
      backend.providerMenu ??
      createProviderMenu(
        persistentSettings,
        (sessionId) => backend.liveSettings(sessionId) ?? null,
        (sessionId, providerId) => backend.sessionAccount(sessionId, providerId),
      ),
    models: {
      settings(sessionId) {
        const live = backend.liveSettings(sessionId);
        if (!live) throw new Error('The attached session has no live settings.');
        const cached = bySession.get(sessionId);
        if (cached?.live === live) return cached.settings;
        const settings = modelSettings(live, sessionId, options);
        bySession.set(sessionId, { live, settings });
        return settings;
      },
    },
    logger: {
      warn: (message, details) => logger.warn(message, details),
      error: (message, details) => logger.error(message, details),
    },
    paths: backend.workspaceFiles
      ? {
          entries: () => loadDaemonPaths(false),
          refresh: () => loadDaemonPaths(true),
          meta: () => daemonPathsMeta,
        }
      : {
          entries: getWorkspaceEntries,
          refresh: refreshWorkspaceEntries,
          meta: getWorkspaceEntriesMeta,
        },
    schema: {
      isKnownSettingKey,
      label: getSettingLabel,
      isSecret: isSecretSetting,
      subagentPool: (key) =>
        SUBAGENT_POOL_SETTING_KEYS.has(key)
          ? { roleLabel: getSubagentPoolRoleLabel(key), entryShape: getSubagentPoolEntryShape(key) }
          : undefined,
    },
  };
}
