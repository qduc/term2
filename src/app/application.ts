/**
 * The direct application: one store, one in-process host and the runtime each
 * session needs. Every mode is a client of this host. Only `host.dispose()` ends
 * Sessions, so a client disconnecting never stops work another client can see.
 */
import { resolveActiveProfile } from '../config/profiles/active-profile.js';
import { defaultInstructionText } from '../session/prompts/prompt-constructor.js';
import { randomUUID } from 'node:crypto';
import { getProfileMetadata } from '../config/profiles/active-profile.js';
import { BARE_PROFILE_ID } from '../config/profiles/legacy-adapter.js';
import { isToolToggleKey, readToolToggles, type ToolToggleKey } from '../config/tool-toggles.js';
import { ModelSelectionSchema } from '../config/settings/model-selection.js';
import { isDroppedProfile } from './dropped-profiles.js';
import { getModelContextWindow } from '../model/providers/model-catalog/catalog.js';
import { SkillsService, type SkillInfo } from '../tools/skills/skills-service.js';
import { SettingsService, type DurableWriteResult } from './settings/settings-service.js';
import { createDirectInProcessHost } from '../host/in-process-direct.js';
import type { DirectHost, Principal } from '../host/in-process-direct-types.js';
import { DirectProtocolError } from '../protocol/errors.js';
import type { DirectCommandCapabilities } from '../protocol/capabilities.js';
import { forkDirectConversation } from '../session/fork.js';
import { createDirectSessionStore, type DirectLocalStore, type DirectRuntimeContext } from '../session/store.js';
import type { DurableGoal } from '../session/goals/goal.js';
import type { DirectBinding, DirectSession, DirectSessionState } from '../session/facade-types.js';
import { listDirectResumeSessions } from '../session/resume-list.js';
import { nativeIndexer } from './native-catalogue.js';
import type { ModelRef } from '../model/index.js';
import type { Workspace } from '../tools/index.js';
import { startDirectHooks, type DirectHookOptions, type DirectHookRuntime } from './application-hooks.js';
import {
  createDirectRuntimes,
  type DirectRuntimeOptions,
  type DirectRuntimes,
  type DirectSessionSettings,
} from './application-runtime.js';
import { LOCAL_PRINCIPAL, type DirectAuthority, type DirectAuthorityFactory } from './application-workspaces.js';
import type { DirectCommandConfiguration } from '../session/commands/command-types.js';
import type { DirectApprovalMode, DirectConfigurationIntent, DirectToolToggles } from './config-settings.js';
import { createDirectInputPreview } from './input-preview.js';
import { countAssistantContextTokens } from '../model/assistant-context-tokens.js';
import { createDirectMcpRefresh } from './application-mcp.js';
import type { DirectMcp } from './mcp/mcp.js';
import { unreadableLog } from '../session/log.js';
import type {
  AssistantInstructionsPreviewRequest,
  AssistantInstructionsPreviewResult,
} from '../shared/contracts/assistant-instructions.js';
import {
  type AssistantInstructions,
  assistantFeatureEnabled,
  INHERITED_ASSISTANT_INSTRUCTIONS,
} from '../shared/contracts/assistant-instructions.js';

export type DirectApplicationOptions = Omit<DirectRuntimeOptions, 'canRun'> & {
  readonly conversationsDir: string;
  /** Interactive local app only. Borrowed catalog; manager outlives app.close(). Pass `null` when unwired. */
  readonly mcpCatalog: Pick<DirectMcp, 'onCatalogChanged'> | null;
  readonly authority: DirectAuthority | DirectAuthorityFactory;
  /** Public hooks configuration. Pass `null` when this launcher does not wire hooks. */
  readonly hooks: DirectHookOptions | null;
  /** Passive host observer, for hosts that deliver events without running callbacks. */
  readonly forwardedHooks?: DirectHookRuntime;
  /** Live default for new sessions; serve reads global settings, other modes the launch selection. */
  readonly resolveDefaultModel?: () => ModelRef | Promise<ModelRef>;
  /** Enable Session-owned automatic background notice delivery for interactive launches. */
  readonly autoDrainBackgroundNotifications?: boolean | ((sessionId: string) => boolean);
  /** Optional lifecycle observer feeding a host-owned SessionIndex without reading logs. */
  readonly onSessionLifecycle?: import('../host/in-process-direct-types.js').DirectHostDeps['onSessionLifecycle'];
  /** Close idle sessions no client uses (`DirectHostDeps.closeUnattached`); the daemon's choice. */
  readonly closeUnattached?: import('../host/in-process-direct-types.js').DirectHostDeps['closeUnattached'];
};

/** Read from the session's own log and runtime, for clients that report it. */
export type DirectSessionDetails = {
  readonly createdAt: string;
  /** When the last accepted fact at the requested cut was written. */
  readonly updatedAt: string;
  /** Logs are never truncated, so a cursor can reach back to the first line. */
  readonly earliestSeq: number;
  readonly logPath: string;
  /** Who the session belongs to; fixed at its start. */
  readonly binding: DirectBinding | undefined;
  readonly profileId: string | null;
  readonly settings: DirectSessionSettings | null;
  /** The session's tools read a copy of `settings`, so a change needs a rebuild to reach them. */
  readonly rebuilt: boolean;
  contextWindow(model: ModelRef): number | null;
};

/** Non-secret configuration and its native mutation revision from one synchronous
 * live capture. This is not a historical snapshot or the global settings revision. */
export type DirectSessionConfiguration = {
  readonly sessionId: string;
  readonly commandRevision: string;
  readonly model: ModelRef;
  readonly reasoningEffort: DirectConfigurationIntent['reasoningEffort'];
  readonly profileId: string;
  readonly approvalMode: DirectApprovalMode;
  readonly toolToggles: Record<ToolToggleKey, boolean>;
  readonly assistantInstructions: AssistantInstructions;
  readonly defaultInstructionText?: string;
  /** The system prompt the next request starts from, without goal text or per-message notices. */
  readonly systemPrompt: string;
  readonly readOnlyShellUnavailable: boolean;
  readonly unavailableProfileTools: readonly ToolToggleKey[];
  /** The access the live session's tools run with; can be narrower than the current grant. */
  readonly workspaceAccess: Workspace['access'];
};

export type DirectApplication = {
  readonly host: DirectHost;
  readonly principal: Principal;
  /** Caller authorizes logical ownership before requesting current selection. */
  sessionConfiguration(sessionId: string): Promise<DirectSessionConfiguration>;
  /** Canonical workspace of a direct session, for clients whose snapshot has none. */
  sessionRoot(principal: Principal, sessionId: string): Promise<string>;
  /** Sessions in one project, without parsing logs from any other project. */
  listWorkspaceSessions(root: string): ReturnType<DirectLocalStore['listWorkspace']>;
  /** Unfiltered stored session metadata for host-owned SessionIndex seeding. */
  listStoredSessions(): ReturnType<DirectLocalStore['list']>;
  /** Copies a session this mode may run into a new one, without opening the source. Returns the new id. */
  forkSession(sourceId: string): Promise<string>;
  /** Apply explicit local CLI selection through Session acceptance, without saving defaults. */
  applyLaunchConfiguration(
    sessionId: string,
    configuration: DirectCommandConfiguration,
    approvalMode?: DirectApprovalMode,
  ): Promise<void>;
  /** Carry an approval-mode selection through Session's atomic configure pipeline without pre-acceptance mutation. */
  withApprovalMode<Result>(
    sessionId: string,
    approvalMode: DirectApprovalMode,
    operation: () => Promise<Result>,
  ): Promise<Result>;
  /** Carry session-local overrides (approval mode and/or initial tool toggles) through Session's atomic configure pipeline. */
  withSessionOverrides<Result>(
    sessionId: string,
    overrides: { readonly approvalMode?: DirectApprovalMode; readonly toolToggles?: DirectToolToggles },
    operation: () => Promise<Result>,
  ): Promise<Result>;
  /** `undefined` clears it. Throws if another write got there first. */
  setGoal(
    sessionId: string,
    goal: DurableGoal | undefined,
    source: 'user' | 'launcher',
    expectedGeneration?: number,
  ): Promise<void>;
  /** The durable goal of a session, and whether one is set at all. */
  goal(sessionId: string): Promise<DurableGoal | undefined>;
  /** Pass a snapshot's `seq` to read that cut rather than the log's current end. */
  sessionDetails(sessionId: string, seq?: number | null): DirectSessionDetails;
  /** Catalog context window. Safe on the render path; it does not read the session log. */
  contextWindow(model: ModelRef): number | null;
  /** The live settings of a session without reading its log each time; for code that runs on every render. */
  liveSettings(sessionId: string): DirectSessionDetails['settings'];
  /**
   * The settings a live session's tools enforce now: the copy its last rebuild took, or its live settings
   * before any rebuild. A live-only change reaches a rebuilt session's tools at its next rebuild.
   */
  enforcedSettings(sessionId: string): { getDynamic(key: string): unknown } | null;
  /** Account actually used by this session's current root model registry. */
  sessionAccount(sessionId: string, providerId: string): string | null;
  /**
   * Save an applied interactive preference: the approval mode, sandbox, or a `/model` selection (legacy
   * model-command.ts saves it). Never startup or profile overrides.
   */
  saveApprovalPreference(
    sessionId: string,
    key: 'shell.autoApproveMode' | 'shell.showReview' | 'sandbox.enabled' | 'agent.modelSelection',
  ): DurableWriteResult;
  /** The skills under a local workspace root, read fresh so a new one shows up without a restart. */
  skills(root: string): readonly SkillInfo[];
  /** Starts a new session on `model`, or this one's, with `text` as its first turn. Returns its id. */
  handoff(sessionId: string, model: ModelRef | undefined, text: string): Promise<string>;
  close(): Promise<void>;
};

export async function createDirectApplication(options: DirectApplicationOptions): Promise<DirectApplication> {
  const { selection, sessionBinding } = options;
  const hooks = options.hooks ? await startDirectHooks(options.hooks, selection) : options.forwardedHooks ?? null;
  const runtimes = createDirectRuntimes(
    {
      ...options,
      canRun: (workspace) => authority.canRun(workspace),
    },
    hooks,
  );
  const nativeStore = createDirectSessionStore({
    directory: options.conversationsDir,
    resolveWorkspace: (root, identity) => authority.resolveStored(root, identity),
    createRuntime: (context) => runtimes.create(context),
    // A built-in profile's version and digest change with its prompt, and the
    // runtime restores today's identity for the stored ID (application-runtime.ts).
    // Expect that identity, so a prompt change does not strand earlier sessions.
    restoreProfile: (stored) => {
      let current;
      try {
        current = getProfileMetadata(isDroppedProfile(stored.id) ? BARE_PROFILE_ID : stored.id);
      } catch {
        return stored;
      }
      return {
        id: current.activeProfileId,
        version: current.activeProfileVersion,
        digest: current.activeProfileDigest,
      };
    },
  });
  const refresh = options.mcpCatalog
    ? createDirectMcpRefresh(options.mcpCatalog, (message) => selection.logger.warn(message))
    : undefined;
  // Every app-owned opening, including clear/handoff successors, observes the
  // same manager epoch. A catalog change during async construction remains stale.
  const store: DirectLocalStore = {
    ...nativeStore,
    async create(...args) {
      const epoch = refresh?.epoch ?? 0;
      const session = await nativeStore.create(...args);
      refresh?.track(session, epoch);
      runtimes.get(session.id)?.trackMcpCatalog?.(session);
      return session;
    },
    async open(...args) {
      const epoch = refresh?.epoch ?? 0;
      const session = await nativeStore.open(...args);
      refresh?.track(session, epoch);
      runtimes.get(session.id)?.trackMcpCatalog?.(session);
      return session;
    },
  };
  const authority = typeof options.authority === 'function' ? options.authority(store) : options.authority;
  const create = authority.createSession ?? store.create;
  const sessions: DirectLocalStore = {
    ...store,
    create: (workspace, model, binding = sessionBinding, createOptions) =>
      create(workspace, model, binding, createOptions),
    open: (id, binding = sessionBinding) => store.open(id, binding),
  };
  const previewAssistantInstructions = async (
    workspace: Workspace,
    request: AssistantInstructionsPreviewRequest,
  ): Promise<AssistantInstructionsPreviewResult> => {
    const model = ModelSelectionSchema.parse(request.modelSelection);
    const entries = Object.entries(request.toolToggles ?? {});
    if (entries.some(([key, enabled]) => !isToolToggleKey(key) || typeof enabled !== 'boolean'))
      throw new Error('Assistant-instructions preview tool selection is invalid.');
    const profile = getProfileMetadata(String(selection.settings.get('app.activeProfileId')));
    const reasoningEffort = selection.settings.get('agent.reasoningEffort');
    const temperature = selection.settings.get('agent.temperature');
    const toolToggles = Object.fromEntries(entries) as DirectToolToggles;
    const id = `conv_${randomUUID()}`;
    const context: DirectRuntimeContext = {
      id,
      workspace,
      model,
      ...(sessionBinding ? { binding: sessionBinding } : {}),
      assistantInstructions: request.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS,
      configuration: {
        configuration: {
          model,
          ...(reasoningEffort === 'default' ? {} : { reasoning: reasoningEffort }),
          ...(typeof temperature === 'number' ? { temperature } : {}),
        },
        intent: {
          modelSelection: model,
          reasoningEffort,
          ...(typeof temperature === 'number' ? { temperature } : {}),
          ...(entries.length ? { toolToggles } : {}),
        },
        profile: {
          id: profile.activeProfileId,
          version: profile.activeProfileVersion,
          digest: profile.activeProfileDigest,
        },
      },
    };
    const runtime = await runtimes.create(context);
    try {
      const record = runtimes.get(id);
      if (!record) throw new Error('Assistant-instructions preview is unavailable.');
      const preview = record.previewAssistantContext();
      const defaultText = defaultInstructionText(resolveActiveProfile(selection.settings), model.model);
      return {
        instructions: preview.instructions,
        defaultText,
        tokenCount: await countAssistantContextTokens(model, preview),
        readOnlyShellUnavailable: record.readOnlyShellUnavailable,
        unavailableProfileTools: record.unavailableProfileTools,
      };
    } finally {
      await runtime.dispose?.();
    }
  };
  const host = createDirectInProcessHost({
    sessions,
    defaultModel: selection.settings.get('agent.modelSelection') as ModelRef,
    previewAssistantInstructions,
    ...(options.resolveDefaultModel ? { resolveDefaultModel: options.resolveDefaultModel } : {}),
    ...(options.autoDrainBackgroundNotifications
      ? { autoDrainBackgroundNotifications: options.autoDrainBackgroundNotifications }
      : {}),
    ...(options.onSessionLifecycle ? { onSessionLifecycle: options.onSessionLifecycle } : {}),
    ...(options.closeUnattached ? { closeUnattached: options.closeUnattached } : {}),
    authorize: (principal, access) => authority.authorize(principal, access),
    resolveWorkspace: (principal, grant) => authority.resolveGrant(principal, grant),
    capabilities: (session) => applicationCapabilities(store, runtimes, options.conversationsDir, session),
  });
  return {
    host,
    principal: LOCAL_PRINCIPAL,
    saveApprovalPreference(sessionId, key) {
      const settings = runtimes.get(sessionId)?.settings;
      if (!settings) throw new Error('This session has no live runtime.');
      // ProviderRegistryDeps permits read/write adapters without durable settlement.
      // Only the app's real file owner can attest that a preference was saved.
      if (!(selection.settings instanceof SettingsService)) return { status: 'not-persisted', reason: 'disabled' };
      return selection.settings.setDynamic(key, settings.getDynamic(key));
    },
    listWorkspaceSessions(root) {
      return listDirectResumeSessions(
        options.conversationsDir,
        nativeIndexer,
        root,
        nativeStore,
        (workspaceRoot, identity) => authority.resolveStored(workspaceRoot, identity),
      );
    },
    listStoredSessions: () => store.list(),
    async sessionRoot(principal, sessionId) {
      const { sessions } = await host.listSessions(principal);
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (!session) {
        // An unlisted log may exist but not read; name the file and reason, as an in-process open does.
        const unreadable = unreadableLog(options.conversationsDir, sessionId);
        if (unreadable) throw new DirectProtocolError('storage_failure', unreadable.reason);
        throw new DirectProtocolError('not_found', 'Unknown direct session.');
      }
      return session.workspace.root;
    },
    async forkSession(sourceId) {
      const { id } = await forkDirectConversation({
        directory: options.conversationsDir,
        sourceId,
        ...(sessionBinding ? { expectedBinding: sessionBinding } : {}),
        // Refused here, or the copy would exist and then fail to open.
        async resolveWorkspace(root, identity?: Workspace) {
          const workspace = await authority.resolveStored(root, identity);
          if (!authority.canRun(workspace)) throw new Error('fork source belongs to a different workspace');
          return workspace;
        },
      });
      return id;
    },
    async applyLaunchConfiguration(sessionId, configuration, approvalMode) {
      if (approvalMode === undefined && Object.keys(configuration).length === 0) return;
      await authority.authorize(LOCAL_PRINCIPAL, { kind: 'write', sessionId });
      const session = await sessions.open(sessionId);
      const current = stateOf(session).model;
      const record = runtimes.get(session.id);
      if (!record) throw new Error('Session configuration runtime is unavailable.');
      if (
        approvalMode !== undefined &&
        record
          .tasks()
          ?.list()
          .some((task) => !task.result)
      ) {
        throw new Error('Finish or cancel background work before changing approval mode.');
      }
      // Restart carries the current selection as CLI flags. Equal selection intent
      // is not a change: preserve both the log and the accepted effective request.
      // In particular, compare effort intent, not its model-resolved effective value.
      // A named profile is unchanged when it resolves to the identity the session runs now: the same id,
      // version and digest. A resume rebuilds an in-process session from the profile as it is today and
      // appends nothing; a live daemon session is not rebuilt, so a changed digest (an edited custom
      // profile) still goes through configure and is recorded.
      const profileUnchanged = (requested: string | undefined): boolean => {
        if (requested === undefined) return true;
        let named;
        try {
          named = getProfileMetadata(requested);
        } catch {
          return false;
        }
        return (
          named.activeProfileId === record.profile.id &&
          named.activeProfileVersion === record.profile.version &&
          named.activeProfileDigest === record.profile.digest
        );
      };
      if (
        (approvalMode === undefined || approvalMode === record.configurationSettings.get('shell.autoApproveMode')) &&
        profileUnchanged(configuration.profileId) &&
        configuration.temperature === undefined &&
        (configuration.model === undefined ||
          (configuration.model.provider === current.provider && configuration.model.model === current.model)) &&
        (configuration.reasoning === undefined ||
          configuration.reasoning === record.configurationSettings.get('agent.reasoningEffort'))
      )
        return;
      const result = await runtimes.launching(session.id, { ...configuration, approvalMode }, () =>
        session.command({
          commandId: randomUUID(),
          admission: 'idle',
          operation: {
            kind: 'configure',
            configuration: approvalMode === undefined ? configuration : { model: current, ...configuration },
          },
        }),
      );
      if (result.kind === 'finished' && result.receipt.outcome?.kind === 'configured') return;
      const outcome = result.kind === 'finished' ? result.receipt.outcome : undefined;
      throw new Error(
        outcome?.kind === 'rejected' ? outcome.message : 'Could not apply the requested resume configuration.',
      );
    },
    withApprovalMode(sessionId, approvalMode, operation) {
      return runtimes.withApprovalMode(sessionId, approvalMode, operation);
    },
    withSessionOverrides(sessionId, overrides, operation) {
      return runtimes.withSessionOverrides(sessionId, overrides, operation);
    },
    async setGoal(sessionId, goal, source, expectedGeneration) {
      const metadata = store.metadata(sessionId);
      if (!assistantFeatureEnabled(metadata.assistantInstructions, 'goals'))
        throw new DirectProtocolError(
          'unavailable',
          'Managed goals are turned off for this chat in its assistant instructions.',
        );
      writeGoal(await store.open(sessionId), goal, source, expectedGeneration);
    },
    goal: async (sessionId) => stateOf(await store.open(sessionId)).context.goal.goal,
    async sessionConfiguration(sessionId) {
      const session = await store.open(sessionId);
      const capture = session.capture(() => undefined);
      try {
        // No await between capture, revision and installed-settings reads: a
        // command cannot install a different selection inside this observation.
        const commandRevision = session.commandRevision();
        const record = runtimes.get(session.id);
        if (!record) throw new Error('Session configuration runtime is unavailable.');
        return {
          sessionId: session.id,
          commandRevision,
          model: capture.state.model,
          reasoningEffort: record.configurationSettings.get('agent.reasoningEffort'),
          profileId: record.profile.id,
          approvalMode: record.configurationSettings.get('shell.autoApproveMode'),
          toolToggles: readToolToggles(record.configurationSettings),
          assistantInstructions: store.metadata(session.id).assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS,
          defaultInstructionText: record.defaultInstructionText,
          systemPrompt: record.assistantInstructionsPreview,
          readOnlyShellUnavailable: record.readOnlyShellUnavailable,
          unavailableProfileTools: record.unavailableProfileTools,
          workspaceAccess: capture.state.workspace.access,
        };
      } finally {
        capture.unsubscribe();
      }
    },
    sessionAccount(sessionId, providerId) {
      return runtimes.get(sessionId)?.sessionAccount(providerId) ?? null;
    },
    liveSettings(sessionId) {
      return runtimes.get(sessionId)?.settings ?? null;
    },
    enforcedSettings(sessionId) {
      const record = runtimes.get(sessionId);
      if (!record) return null;
      return record.rebuilt ? record.configurationSettings : record.settings;
    },
    contextWindow(model) {
      return getModelContextWindow(model.provider, model.model) ?? null;
    },
    sessionDetails(sessionId, seq) {
      // The live session answers from memory; fields are read lazily so a caller that
      // wants only settings pays nothing.
      const record = runtimes.get(sessionId);
      const meta = () => store.metadata(sessionId, seq === undefined || seq === null ? undefined : seq);
      return {
        get createdAt() {
          return meta().createdAt;
        },
        get updatedAt() {
          return meta().updatedAt;
        },
        get earliestSeq() {
          return meta().earliestSeq;
        },
        get logPath() {
          return meta().logPath;
        },
        get binding() {
          return meta().binding;
        },
        profileId: record?.profile.id ?? null,
        settings: record?.settings ?? null,
        rebuilt: record?.rebuilt ?? false,
        contextWindow: ({ provider, model }) => getModelContextWindow(provider, model) ?? null,
      };
    },
    skills(root) {
      const skills = new SkillsService(options.selection.logger, root);
      skills.discoverSkills();
      return skills.getAvailableSkills();
    },
    async handoff(sessionId, model, text) {
      const session = await store.open(sessionId);
      const state = stateOf(session);
      if (state.activeTurnId !== null) throw new DirectProtocolError('rejected', 'Stop the running turn first.');
      const target = model ?? state.model;
      await runtimes.authorizeModel(target, state.model);
      const next = await successor(store, runtimes, options.conversationsDir, session, state, target);
      const admission = await next.submitWithDelivery({
        clientRequestId: randomUUID(),
        content: [{ type: 'text', text }],
        delivery: 'auto',
        origin: { kind: 'tui' },
      });
      // Printed so the text survives: nothing retries it.
      if (admission.kind === 'rejected') {
        throw new Error(`Session ${next.id} did not take the handoff: ${admission.reason}\n\n${text}`);
      }
      return next.id;
    },
    async close() {
      refresh?.close();
      try {
        await host.dispose();
      } finally {
        await hooks?.close();
      }
    },
  };
}

function stateOf(session: DirectSession): DirectSessionState {
  const { state, unsubscribe } = session.capture(() => undefined);
  unsubscribe();
  return state;
}

function writeGoal(
  session: DirectSession,
  goal: DurableGoal | undefined,
  source: 'user' | 'launcher',
  expectedGeneration?: number,
): void {
  const generation = expectedGeneration ?? stateOf(session).context.goal.generation;
  if (!session.setGoal(generation, goal, source)) {
    throw new DirectProtocolError('request_conflict', 'The goal changed while updating it.');
  }
}

/** A new session that keeps this one's workspace, owner, settings and goal. Its log is left alone. */
async function successor(
  store: DirectLocalStore,
  runtimes: DirectRuntimes,
  directory: string,
  session: DirectSession,
  state: DirectSessionState,
  model: ModelRef,
): Promise<DirectSession> {
  const metadata = store.metadata(session.id);
  const next = await runtimes.inheriting(session.id, () =>
    store.create(state.workspace, model, metadata.binding, {
      ...(metadata.assistantInstructions ? { assistantInstructions: metadata.assistantInstructions } : {}),
    }),
  );
  // Tool switches live in configuration facts, so the new log needs its own or a reopen turns the tools back on.
  const toolToggles = state.configuration?.intent.toolToggles as DirectToolToggles | undefined;
  if (toolToggles) {
    const result = await runtimes.withSessionOverrides(next.id, { toolToggles }, () =>
      next.command({
        commandId: randomUUID(),
        admission: 'idle',
        operation: { kind: 'configure', configuration: { model } },
      }),
    );
    if (result.kind !== 'finished' || result.receipt.outcome?.kind !== 'configured')
      throw new Error("Could not carry this chat's tool selection into the new session.");
  }
  const { goal } = state.context.goal;
  if (goal) writeGoal(next, goal, 'launcher');
  return next;
}

/**
 * `reset` is a new session in the same workspace, not a change to this one: the
 * old log stays intact and other clients stay attached to it. It keeps the old
 * session's owner and its goal, which `/clear` always retained. Waiting for the
 * current turn is the caller's job, as it is for the old `/clear`.
 */
function applicationCapabilities(
  store: DirectLocalStore,
  runtimes: DirectRuntimes,
  directory: string,
  session: DirectSession,
): DirectCommandCapabilities {
  return {
    // Guards are rebuilt from the Session's own snapshot on every call.
    preview: createDirectInputPreview({ snapshot: (request) => session.snapshotInputPreview(request) }).preview,
    async reset() {
      const state = stateOf(session);
      if (state.activeTurnId !== null) throw new DirectProtocolError('rejected', 'Stop the running turn first.');
      return { sessionId: (await successor(store, runtimes, directory, session, state, state.model)).id };
    },
    async controlTask(taskId, action) {
      const tasks = runtimes.get(session.id)?.tasks();
      if (!tasks) throw new DirectProtocolError('unavailable', 'This session has no live runtime.');
      if (action === 'cancel') return tasks.requestStop(taskId);
      if (action === 'background') return tasks.moveToBackground(taskId);
      throw new DirectProtocolError('unavailable', `Task ${action} is not available in the direct executable yet.`);
    },
  };
}
