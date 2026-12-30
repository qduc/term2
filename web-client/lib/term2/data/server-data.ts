/**
 * The chat page's server data in one place (docs/plans/web-client/web-shell-decomposition.md, section 4.6, and
 * web-shell-decomposition-part2.md, section 3): the settings projection, the model catalog, skills, the `@` file
 * listing, saved folders, the chat list, the open chat's rewind points, and the provider catalog, each a
 * `Resource` with the same loading, error and late-response rule. Settings writes go through one queue
 * (settings-writer.ts); a provider, credential or sign-in write re-reads what it made stale. The open chat's config is
 * not here: it stays in the shell machine under the tag rule. No React here.
 */
import { SettingsConflictError, Term2ApiError, term2Client } from '../../api/term2';
import { term2McpClient } from '../../api/term2-mcp';
import { createStore, type ReadableStore, type Store } from '../store';
import { compareChats } from '../chat-order';
import type {
  ModelSummary,
  ProviderPresetEntry,
  ProviderWriteInput,
  RewindTargetSummary,
  SessionListItem,
  SessionProjection,
  SettingsProjection,
  SkillSummary,
  SshHostAlias,
  WorkspaceAlias,
  WorkspaceFileEntry,
} from '../types';
import type { SessionFileContent } from '../file-links';
import type { McpLoginResult, McpServerList, McpServerWrite } from '../../../../src/shared/contracts/mcp-server-contracts';
import { createResource, type Resource } from './resource';
import type { FolderDetail } from './folder-info';
import { createSettingsWriter, type SettingsChange } from './settings-writer';
import {
  isAssistantInstructionsPreviewRequest,
  type AssistantInstructionsPreviewRequest,
  type AssistantInstructionsPreviewResult,
} from '../assistant-instructions';

export type ChatList = { readonly sessions: SessionListItem[]; readonly nextCursor: string | null };
export type FileScope = { readonly kind: 'session' | 'workspace'; readonly id: string };
export const fileScopeKey = (scope: FileScope) => `${scope.kind}:${scope.id}`;
export type ProviderCatalog = { readonly presets: ProviderPresetEntry[]; readonly types: string[] };
export function assistantInstructionsPreviewKey(
  workspaceId: string | null,
  request: AssistantInstructionsPreviewRequest | null,
  settingsRevision: string | null,
): string | null {
  if (!workspaceId || !request || !settingsRevision) return null;
  const toolToggles = request.toolToggles
    ? Object.fromEntries(Object.entries(request.toolToggles).sort(([left], [right]) => left.localeCompare(right)))
    : undefined;
  return JSON.stringify({
    workspaceId,
    settingsRevision,
    request: {
      modelSelection: request.modelSelection,
      ...(toolToggles ? { toolToggles } : {}),
      ...(request.assistantInstructions ? { assistantInstructions: request.assistantInstructions } : {}),
    },
  });
}
type Client = typeof term2Client;

/** A write that changed a provider, a key or a sign-in, and re-reads what it made stale before it resolves. */
export interface ProviderWrites {
  /** Re-reads settings, then the model list, when `ok`. */
  saveProvider(input: ProviderWriteInput): ReturnType<Client['writeProvider']>;
  deleteProvider(providerId: string): ReturnType<Client['deleteProvider']>;
  exportProviders(password: string): ReturnType<Client['exportProviders']>;
  importProviders(input: { bundle: string; password: string; overwrite?: boolean }): ReturnType<Client['importProviders']>;
  /** `reread`: what the write made stale. Default 'settings+models'. */
  setCredential(id: string, value: string, reread?: 'settings' | 'settings+models'): ReturnType<Client['setCredential']>;
  deleteCredential(id: string, reread?: 'settings' | 'settings+models'): ReturnType<Client['deleteCredential']>;
  /** Re-reads when the sign-in completed. */
  oauthLogin(provider: string, request?: Parameters<Client['oauthLogin']>[1]): ReturnType<Client['oauthLogin']>;
  oauthSelect(provider: string, accountId: string): ReturnType<Client['oauthSelect']>;
  oauthDelete(provider: string, accountId: string): ReturnType<Client['oauthDelete']>;
}

/** Whether a settings write failed because the settings changed somewhere else (their projection is installed). */
export const isSettingsConflict = (error: unknown) => error instanceof SettingsConflictError;
/** The HTTP status of a failed request, when the server answered. */
export const errorStatus = (error: unknown): number | null => (error instanceof Term2ApiError ? error.status : null);

export type ModelCatalogResource = Omit<Resource<ModelSummary[]>, 'refresh'> & {
  /** Provider IDs whose last catalog load or refresh failed while cached models remained. */
  readonly failedProviders: Store<readonly string[]>;
  /** Refresh all providers, or only the named provider. */
  refresh(provider?: string): Promise<ModelSummary[]>;
};

export interface ServerData {
  readonly settings: Resource<SettingsProjection | null>;
  readonly models: ModelCatalogResource;
  readonly skills: Resource<SkillSummary[]>;
  readonly sshHosts: Resource<SshHostAlias[]>;
  readonly files: Resource<WorkspaceFileEntry[]>;
  readonly folders: Resource<WorkspaceAlias[]>;
  readonly mcp: Resource<McpServerList>;
  readonly writeMcp: (workspaceId: string, name: string, input: McpServerWrite) => Promise<McpServerList>;
  readonly deleteMcp: (workspaceId: string, name: string) => Promise<McpServerList>;
  readonly loginMcp: (workspaceId: string, name: string) => Promise<McpLoginResult>;
  readonly joinMcp: (workspaceId: string, name: string) => Promise<McpLoginResult>;
  readonly chats: Resource<ChatList>;
  /** What a folder pick returned in this page load. */
  readonly folderDetails: Store<Readonly<Record<string, FolderDetail>>>;
  addSshWorkspace(body: {
    target: string;
    port?: number;
    directory?: string;
    access: 'read' | 'read_write';
  }): Promise<WorkspaceAlias>;
  ensureFiles(scope: FileScope): void;
  readSessionFile(sessionId: string, filePath: string, signal?: AbortSignal): Promise<SessionFileContent>;
  loadMoreChats(): Promise<void>;
  /**
   * Per-folder session-list cursors, by workspaceId: a missing key means that folder's older pages were
   * never asked for, `null` means the folder is fully loaded, and a string is the server cursor for its
   * next older page. The chats themselves live in `chats`, merged in.
   */
  readonly folderCursors: ReadableStore<Readonly<Record<string, string | null>>>;
  /** Loads the next older server page of one folder's chats into `chats`. */
  loadMoreChatsForWorkspace(workspaceId: string): Promise<void>;
  applySnapshot(sessions: readonly SessionListItem[], nextCursor: string | null): void;
  upsertSession(session: SessionListItem): void;
  deleteSession(sessionId: string): Promise<void>;
  removeSession(sessionId: string): void;
  chatCreated(projection: SessionProjection): void;
  chatTitled(sessionId: string, firstLine: string): void;
  /** Key: chat id. Never `ensure`d: a turn or a rewind changes the list. */
  readonly rewindTargets: Resource<RewindTargetSummary[]>;
  readonly providerCatalog: Resource<ProviderCatalog>;
  readonly assistantInstructionsPreview: Resource<AssistantInstructionsPreviewResult | null>;
  fetchAssistantInstructionsPreview(
    key: string | null,
    signal?: AbortSignal,
  ): Promise<AssistantInstructionsPreviewResult>;
  /**
   * Queued: one at a time, each against the revision held when its turn comes. Installs the returned projection, or
   * after a conflict the server's (and rejects). Throws when settings are not loaded.
   */
  writeSettings(changes: SettingsChange[]): Promise<SettingsProjection>;
  /** Settings, then the model list. Resolves to the settings read, or null when it failed. Never rejects. */
  providersChanged(): Promise<SettingsProjection | null>;
  readonly providers: ProviderWrites;
}

const NO_MODELS: ModelSummary[] = [];
const NO_SKILLS: SkillSummary[] = [];
const NO_FILES: WorkspaceFileEntry[] = [];
const NO_FOLDERS: WorkspaceAlias[] = [];
const NO_MCP: McpServerList = { servers: [], notes: [], userConfigPath: '' };
const NO_CHATS: ChatList = { sessions: [], nextCursor: null };

function sortCanonical(sessions: readonly SessionListItem[]): SessionListItem[] {
  return [...sessions].sort(compareChats);
}

export function createServerData(options: { modelControlEnabled: boolean }): ServerData {
  const client = term2Client;
  const settings = createResource<SettingsProjection | null>({
    initial: null,
    fetch: () => client.readSettings(),
    describeError: (error) =>
      error instanceof Term2ApiError && error.status === 503
        ? 'Local settings are not available in this deployment.'
        : error instanceof Error && error.message
          ? error.message
          : 'Settings could not be loaded.',
  });
  const failedModelProviders = createStore<readonly string[]>([]);
  const catalog = createResource<ModelSummary[]>({
    initial: NO_MODELS,
    fetch: async () => {
      const response = await client.listModels();
      failedModelProviders.set(response.failedProviders ?? []);
      return response.models;
    },
  });
  let modelRefresh: Promise<ModelSummary[]> | undefined;
  const refreshCatalog = (provider?: string) =>
    (modelRefresh ??= catalog.refreshWith(
      async () => {
        const response = await client.listModels({
          refresh: true,
          ...(provider === undefined ? {} : { provider }),
        });
        failedModelProviders.set(response.failedProviders ?? []);
        return response.models;
      },
    ).finally(() => (modelRefresh = undefined)));
  // With model control off there is no model catalog to ask for.
  const models: ModelCatalogResource = options.modelControlEnabled
    ? {
        ...catalog,
        failedProviders: failedModelProviders,
        // Settings can mount before the refresh reaches the gateway. Don't let
        // that ordinary read supersede an explicit refresh already in progress.
        load: (key) => (modelRefresh ? modelRefresh.catch(() => null) : catalog.load(key)),
        refresh: (provider) => refreshCatalog(provider),
      }
    : {
        ...catalog,
        failedProviders: failedModelProviders,
        load: async () => null,
        refresh: async () => NO_MODELS,
        ensure: () => undefined,
      };
  const skills = createResource<SkillSummary[]>({
    initial: NO_SKILLS,
    fetch: async (key) => (await client.listSkills(key || undefined)).skills,
  });
  const sshHosts = createResource<SshHostAlias[]>({
    initial: [],
    fetch: async () => (await client.listSshHosts()).hosts,
  });
  const files = createResource<WorkspaceFileEntry[]>({
    initial: NO_FILES,
    fetch: async (key) => {
      const [kind, ...rest] = (key ?? '').split(':');
      const id = rest.join(':');
      const listing = kind === 'session' ? await client.listSessionFiles(id) : await client.listWorkspaceFiles(id);
      return listing.entries;
    },
  });
  const folders = createResource<WorkspaceAlias[]>({
    initial: NO_FOLDERS,
    fetch: async () => (await client.listWorkspaces(20)).workspaces,
  });
  const mcp = createResource<McpServerList>({
    initial: NO_MCP,
    fetch: async (key) => (key ? term2McpClient.list(key) : NO_MCP),
  });
  const chats = createResource<ChatList>({
    initial: NO_CHATS,
    fetch: async () => {
      const page = await client.listSessions(20);
      return { sessions: page.sessions, nextCursor: page.nextCursor };
    },
  });
  const folderCursors = createStore<Readonly<Record<string, string | null>>>({});
  const folderLoads = new Map<string, Promise<void>>();
  const folderDetails = createStore<Readonly<Record<string, FolderDetail>>>({});
  const rewindTargets = createResource<RewindTargetSummary[]>({
    initial: [],
    fetch: async (key) => (await client.listRewindTargets(key!)).targets,
  });
  const providerCatalog = createResource<ProviderCatalog>({
    initial: { presets: [], types: [] },
    fetch: () => client.listProviderPresets(),
  });
  async function fetchAssistantInstructionsPreview(key: string | null, signal?: AbortSignal) {
    if (!key) throw new Error('Choose a workspace and model to preview assistant instructions.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      throw new Error('Assistant-instructions preview inputs are invalid.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Assistant-instructions preview inputs are invalid.');
    const input = parsed as Record<string, unknown>;
    if (typeof input.workspaceId !== 'string' || !isAssistantInstructionsPreviewRequest(input.request))
      throw new Error('Assistant-instructions preview inputs are invalid.');
    return client.previewAssistantInstructions(input.workspaceId, input.request, signal);
  }
  const assistantInstructionsPreview = createResource<AssistantInstructionsPreviewResult | null>({
    initial: null,
    fetch: fetchAssistantInstructionsPreview,
  });
  const writeSettings = createSettingsWriter({
    settings,
    write: (input) => client.writeSettings(input),
    conflictProjection: (error) => (error instanceof SettingsConflictError ? error.projection : null),
  });
  // Settings, then the model list: the order a provider row awaits before its notice. `refresh`, not `load`:
  // nothing shows settings as loading meanwhile.
  const providersChanged = async () => {
    const latest = await settings.refresh().catch(() => null);
    // A provider write needs a new list, not a request started before the write.
    await modelRefresh?.catch(() => null);
    await models.load();
    return latest;
  };
  const reread = async (what: 'settings' | 'settings+models') => {
    if (what === 'settings') await settings.refresh().catch(() => null);
    else await providersChanged();
  };

  /**
   * Loads the next older page of one folder's chats. The global list (stream snapshot, then global pages)
   * knows no per-folder cursor, so the first ask for a folder primes one: it requests exactly the newest
   * chats of that folder that are already loaded, which positions the server-issued scoped cursor right
   * after them. Following pages are that folder's own, fetched until one adds a new chat (priming past
   * 100 loaded chats, or ordering shifts, can return already-loaded chats first) or the folder ends.
   */
  async function loadMoreChatsForWorkspace(workspaceId: string): Promise<void> {
    const inFlight = folderLoads.get(workspaceId);
    if (inFlight) return inFlight;
    const run = (async () => {
      const mergePage = (incoming: readonly SessionListItem[]): number => {
        const known = new Set(chats.get().data.sessions.map((session) => session.id));
        const fresh = incoming.filter((session) => !known.has(session.id));
        if (fresh.length > 0) {
          chats.update((current) => ({
            sessions: sortCanonical([
              ...current.sessions,
              ...fresh.filter((session) => !current.sessions.some((existing) => existing.id === session.id)),
            ]),
            nextCursor: current.nextCursor,
          }));
        }
        return fresh.length;
      };
      const storeCursor = (cursor: string | null) =>
        folderCursors.set((prev) => ({ ...prev, [workspaceId]: cursor }));

      let cursor = folderCursors.get()[workspaceId];
      if (cursor === null) return;
      if (cursor === undefined) {
        const loaded = chats.get().data.sessions.filter((session) => session.workspaceId === workspaceId).length;
        const prime = await client.listSessions(loaded === 0 ? 20 : Math.min(100, loaded), null, workspaceId);
        mergePage(prime.sessions);
        cursor = prime.nextCursor;
        storeCursor(cursor);
        if (!cursor || loaded === 0) return;
      }
      while (cursor) {
        const page = await client.listSessions(20, cursor, workspaceId);
        const added = mergePage(page.sessions);
        cursor = page.nextCursor;
        storeCursor(cursor);
        if (added > 0 || !cursor) return;
      }
    })();
    folderLoads.set(workspaceId, run);
    try {
      await run;
    } finally {
      if (folderLoads.get(workspaceId) === run) folderLoads.delete(workspaceId);
    }
  }

  return {
    settings,
    models,
    skills,
    sshHosts,
    files,
    folders,
    mcp,
    writeMcp: (workspaceId, name, input) => term2McpClient.write(workspaceId, name, input),
    deleteMcp: (workspaceId, name) => term2McpClient.remove(workspaceId, name),
    loginMcp: (workspaceId, name) => term2McpClient.login(workspaceId, name),
    joinMcp: (workspaceId, name) => term2McpClient.join(workspaceId, name),
    chats,
    folderDetails,
    async addSshWorkspace(body) {
      const workspace = await client.addSshWorkspace(body);
      await folders.refresh().catch(() => null);
      return workspace;
    },
    ensureFiles: (scope) => files.ensure(fileScopeKey(scope)),
    readSessionFile: (sessionId, filePath, signal) => client.readSessionFile(sessionId, filePath, signal),
    async loadMoreChats() {
      const cursor = chats.get().data.nextCursor;
      if (!cursor) return;
      const page = await client.listSessions(20, cursor);
      chats.update((current) => ({
        sessions: sortCanonical([
          ...current.sessions,
          ...page.sessions.filter((item) => !current.sessions.some((existing) => existing.id === item.id)),
        ]),
        nextCursor: page.nextCursor,
      }));
    },
    folderCursors,
    loadMoreChatsForWorkspace,
    applySnapshot(sessions, nextCursor) {
      chats.replace({ sessions: sortCanonical(sessions), nextCursor });
      // The snapshot replaces what is loaded, so per-folder cursors primed against the old list no
      // longer describe it; the next ask for a folder primes a fresh one.
      folderCursors.set((prev) => (Object.keys(prev).length > 0 ? {} : prev));
    },
    upsertSession(session) {
      chats.update((current) => ({
        sessions: sortCanonical([session, ...current.sessions.filter((item) => item.id !== session.id)]),
        nextCursor: current.nextCursor,
      }));
    },
    async deleteSession(sessionId) {
      await client.deleteSession(sessionId);
    },
    removeSession(sessionId) {
      chats.update((current) => ({
        sessions: current.sessions.filter((item) => item.id !== sessionId),
        nextCursor: current.nextCursor,
      }));
    },
    chatCreated(projection) {
      chats.update((current) => ({
        ...current,
        sessions: sortCanonical([
          {
            id: projection.id,
            workspaceId: projection.workspaceId,
            status: projection.status,
            createdAt: projection.createdAt,
            updatedAt: projection.updatedAt,
            latestSequence: projection.latestSequence,
            ...(projection.title ? { title: projection.title } : {}),
            ...(projection.model ? { model: projection.model } : {}),
          },
          ...current.sessions.filter((item) => item.id !== projection.id),
        ]),
      }));
    },
    chatTitled(sessionId, firstLine) {
      chats.update((current) => ({
        ...current,
        sessions: sortCanonical(
          current.sessions.map((item) =>
            item.id === sessionId && !item.title
              ? { ...item, title: firstLine, updatedAt: new Date().toISOString() }
              : item,
          ),
        ),
      }));
    },
    rewindTargets,
    providerCatalog,
    assistantInstructionsPreview,
    fetchAssistantInstructionsPreview,
    writeSettings,
    providersChanged,
    providers: {
      async saveProvider(input) {
        const result = await client.writeProvider(input);
        if (result.ok) await providersChanged();
        return result;
      },
      async deleteProvider(providerId) {
        const result = await client.deleteProvider(providerId);
        if (result.ok) await providersChanged();
        return result;
      },
      exportProviders(password) {
        return client.exportProviders(password);
      },
      async importProviders(input) {
        const result = await client.importProviders(input);
        if (result.ok && (result.imported.length > 0 || result.overwritten.length > 0)) {
          await providersChanged();
        }
        return result;
      },
      async setCredential(id, value, what = 'settings+models') {
        const result = await client.setCredential(id, value);
        await reread(what);
        return result;
      },
      async deleteCredential(id, what = 'settings+models') {
        const result = await client.deleteCredential(id);
        await reread(what);
        return result;
      },
      async oauthLogin(provider, request) {
        const result = await client.oauthLogin(provider, request);
        if (result.status === 'completed') await providersChanged();
        return result;
      },
      async oauthSelect(provider, accountId) {
        const result = await client.oauthSelect(provider, accountId);
        if (result.ok) await providersChanged();
        return result;
      },
      async oauthDelete(provider, accountId) {
        const result = await client.oauthDelete(provider, accountId);
        if (result.ok) await providersChanged();
        return result;
      },
    },
  };
}
