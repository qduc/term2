import * as oauthAccounts from '../model/providers/oauth-session-account.js';
/** Assembles one Session's runtime from the real tool surface. Runs no provider and no tool. */
import { LocalExecutionContext } from './tool-contract.js';
import { installationVersion } from '../model/providers/fetch/logging-middleware.js';
import { getProfileMetadata, resolveActiveProfile } from '../config/profiles/active-profile.js';
import { unavailableProfileToolToggles, type ToolToggleKey } from '../config/tool-toggles.js';
import { SettingsService } from './settings/settings-service.js';
import type { ModelRef, ModelRequest } from '../model/index.js';
import { createProviderRegistry } from '../model/provider.js';
import type { DirectBackgroundTasks } from '../session/background/background.js';
import {
  bindDirectCapabilities,
  type DirectContextCapabilities,
  type DirectContextFactory,
  type DirectContextPort,
} from '../session/capabilities.js';
import type { DirectBinding, DirectSession } from '../session/facade-types.js';
import type { DirectPreparedConfiguration } from '../session/configuration.js';
import type { DirectRolloverPreparer } from '../session/session-rotation.js';
import type { DirectVerificationOperations } from '../session/goals/goal-verification.js';
import { DEFAULT_BUDGETS } from '../session/completion-verification/contracts.js';
import type { DirectConversationRuntime, DirectRuntimeContext } from '../session/store.js';
import type { Workspace } from '../tools/index.js';
import { createToolSurface, probeSessionSandbox } from './tool-surface.js';
import { sessionApprovalReview, workspaceSnapshotPort } from './lib/approval-model.js';
import type { DirectHookRuntime } from './application-hooks.js';
import {
  withSessionScope,
  createSessionScope,
  withProviderNotices,
  createForegroundReasoningPublisher,
  type SessionScope,
} from './application-models.js';
import { createNestedAuthorizer } from './application-nested.js';
import { prepareSessionRollover } from './application-rollover.js';
import { rememberBeforeClear } from './assistant/handoff.js';
import { createDirectConfigMemoryBinding } from './config-memory.js';
import { borrowDirectConfigSurfaceOptions } from './config-remote.js';
import { prepareDirectConfiguration, type DirectConfiguredGeneration } from './config-runtime.js';
import {
  createDirectConfigSettings,
  recordDirectConfigSettings,
  type DirectAppConfiguration,
} from './config-settings.js';
import { getProfileLabel } from '../config/profiles/labels.js';
import { directMainMemoryEnabled, previewDirectSessionMemory } from './memory.js';
import { initialDirectContextState, planDirectInstructions } from '../session/context.js';
import { defaultInstructionText } from '../session/prompts/prompt-constructor.js';
import { contextMilestones, freehandReminders, runPolicy } from './application-policy.js';
import { createDirectVerificationOperations } from './verifier.js';
import { withGenerationGuard } from '../session/agent-runtime/generation-guard.js';
import { channelDesk, withChannels } from './assistant/channels.js';
import { createSessionSettings, inheritSessionSettings, type SettingRefusal } from './settings/settings.js';
import { createNativeSessionBrowser } from './native-session-browser.js';
import { nativeBrowserId } from './native-session-browser-store.js';
import { createLaunchConfigurationScope } from './launch/launch-configuration.js';
import type { AgentSurface, ProfileSelection, ToolSurfaceOptions } from './tool-contract.js';
import {
  assistantFeatureEnabled,
  INHERITED_ASSISTANT_INSTRUCTIONS,
  promptSelectionOf,
  statusLineEnabled,
} from '../shared/contracts/assistant-instructions.js';
import { createStatusLine } from '../session/prompts/status-line.js';

/**
 * Capabilities every launcher must explicitly choose when wiring a session surface.
 * Required (never optional) so a new runtime capability fails typecheck in every launcher
 * (TUI, serve, headless, ACP) until explicitly enabled or opted out.
 */
export type DirectLauncherSurface = Omit<ToolSurfaceOptions, 'workspace' | 'interactive' | 'sessionBrowser' | 'mcp'> & {
  readonly interactive: boolean;
  /** Enables session_list/search/read tools, contextMilestones reminders, and model-initiated session_rollover. */
  readonly sessionBrowser: boolean;
  /** Per-session MCP tool source; pass `undefined` when this launcher does not wire MCP. */
  readonly mcp: ToolSurfaceOptions['mcp'] | undefined;
};

export type DirectSessionPolicy = Pick<
  DirectRuntimeOptions,
  'approvalAlwaysAsks' | 'requireSandbox' | 'persistSessionConfiguration' | 'authorizeModel'
> & { readonly refuseSetting?: SettingRefusal; readonly supervised?: boolean };

export type DirectRuntimeOptions = {
  readonly conversationsDir?: string;
  readonly selection: ProfileSelection;
  readonly profileExplicit?: boolean;
  readonly canRun: (workspace: DirectRuntimeContext['workspace']) => boolean;
  /**
   * For modes with a remote client. The tool gate reads `shell.autoApproveMode`
   * from settings, and `always` skips approval altogether, so a user's local
   * preference must not reach these sessions.
   */
  readonly approvalAlwaysAsks?: boolean;
  /** Require local shell isolation even when saved user settings disable it. */
  readonly requireSandbox?: boolean;
  /** False keeps native model/effort/profile/temperature changes out of global defaults. */
  readonly persistSessionConfiguration?: boolean;
  /** One host serving several modes: overrides these app-wide rules for one session, read once as it opens. */
  readonly sessionPolicy?: (sessionId: string, context: { binding?: DirectBinding }) => DirectSessionPolicy | undefined;
  /** Stamped on every session this application creates, and required of every one it opens. */
  readonly sessionBinding?: DirectBinding;
  /** Bound to one session, never to whichever session a client shows now. Its workspace comes from authority. */
  readonly surface: (
    sessionId: string,
    context?: { readonly workspace: Workspace; readonly binding?: DirectBinding; readonly requireSandbox?: boolean },
  ) => DirectLauncherSurface;
  /** Optional async per-session surface preparation (e.g. opening a per-session SSH connection). */
  readonly prepareSurface?: (
    sessionId: string,
    context: { readonly workspace: Workspace; readonly binding?: DirectBinding },
  ) => Promise<{
    readonly surface?: Partial<DirectLauncherSurface>;
    /** Bound to the catalog and epoch used while preparing this runtime. */
    readonly trackMcpCatalog?: (session: DirectSession) => void;
    readonly dispose?: () => Promise<void>;
  }>;
  /** Decides whether a session may move to another model. Without it, none may. */
  readonly authorizeModel?: (next: ModelRef, previous: ModelRef) => void | Promise<void>;
  /** After any resumed selection is restored, so this reports what actually runs. */
  readonly onSurface?: (surface: AgentSurface, profile: ReturnType<typeof getProfileMetadata>) => void;
};

/** What the app holds for one open session. */
export type DirectRuntimeRecord = {
  readonly sessionAccount: (providerId: string) => string | null;
  readonly surface: AgentSurface;
  readonly scope: SessionScope;
  /** The session's own settings, and the one place a change is written. */
  readonly settings: DirectSessionSettings;
  /** Accepted immutable selection, never the TUI's pending mutable settings. */
  readonly configurationSettings: ProfileSelection['settings'];
  /** The profile the session runs: its id, with the version and digest it was built from. */
  readonly profile: { readonly id: string; readonly version: string; readonly digest: string };
  readonly defaultInstructionText?: string;
  readonly assistantInstructionsPreview: string;
  readonly previewAssistantContext: () => Pick<ModelRequest, 'instructions' | 'tools'>;
  readonly readOnlyShellUnavailable: boolean;
  readonly unavailableProfileTools: readonly ToolToggleKey[];
  /** Its tools read a copy of `settings`, so a change needs a rebuild to reach them. */
  readonly rebuilt: boolean;
  /** Set once the Session has replayed, which is before any client can reach it. */
  readonly tasks: () => DirectBackgroundTasks | undefined;
  readonly trackMcpCatalog?: (session: DirectSession) => void;
};

export type DirectRuntimes = {
  create(context: DirectRuntimeContext): Promise<DirectConversationRuntime>;
  launching: ReturnType<typeof createLaunchConfigurationScope>['run'];
  withApprovalMode: ReturnType<typeof createLaunchConfigurationScope>['withApprovalMode'];
  withSessionOverrides: ReturnType<typeof createLaunchConfigurationScope>['withSessionOverrides'];
  /** An open session's runtime, for app-owned policy and commands. */
  get(sessionId: string): DirectRuntimeRecord | undefined;
  /** A session created during `operation` starts with this session's profile and effort, not the launch defaults. */
  inheriting<Result>(sessionId: string, operation: () => Promise<Result>): Promise<Result>;
};

export type DirectSessionSettings = SettingsService;

/**
 * `verifier.model` names a model on the session's provider. Empty means the
 * session's own model, as today: the request is still fresh and transcript-free,
 * and it stays on the provider this session already bills to.
 */
function verificationOperations(
  { settings }: ProfileSelection,
  models: DirectConversationRuntime['deps']['models'],
  { model, workspace }: DirectRuntimeContext,
): DirectVerificationOperations | undefined {
  // The verifier reads local git state only. Without it the stop policy blocks visibly.
  if (settings.get('agent.completionVerification') === false || workspace.target !== 'local') return undefined;
  const configured = settings.get('verifier.model');
  return createDirectVerificationOperations({
    models,
    model: configured ? { provider: model.provider, model: configured } : model,
    workspace,
  });
}

/** Each tool graph has its own check-in tools, and all of them act on this one Session. */
function bindCheckIns(surface: AgentSurface, port: DirectContextPort): void {
  surface.runtime.bindTaskCheckIn((target, policy) => port.configureTaskCheckIn(target, policy));
  surface.runtime.bindGoal(port);
}

export function createDirectRuntimes(
  options: DirectRuntimeOptions,
  hookRuntime: DirectHookRuntime | null,
): DirectRuntimes {
  const launchConfiguration = createLaunchConfigurationScope(options.authorizeModel);
  const records = new Map<string, DirectRuntimeRecord>();
  const accountRefreshes = new oauthAccounts.OAuthAccountRefreshCoordinator();
  const { logger, sessionContext } = options.selection;

  return {
    launching: launchConfiguration.run,
    withApprovalMode: launchConfiguration.withApprovalMode,
    withSessionOverrides: launchConfiguration.withSessionOverrides,
    async create(context) {
      // Metadata records a path, so the store resolves a foreign root narrower
      // rather than refusing it. Running it would act outside this mode's admission.
      if (context.metadata && !options.canRun(context.workspace)) {
        throw new Error('resume conversation belongs to a different workspace');
      }
      // The store checks a binding that was asked for. A plain local run asks for none, so this catches it.
      if (context.binding?.client === 'ssh' && context.binding.id !== options.sessionBinding?.id) {
        throw new Error('resume conversation belongs to a different SSH workspace');
      }
      const policy = { ...options, ...options.sessionPolicy?.(context.id, { binding: context.binding }) };
      const settings = createSessionSettings(policy, context);
      const assistantDesk =
        process.env.TERM2_ASSISTANT_DESK === context.workspace.root && context.workspace.target === 'local';
      if (assistantDesk) {
        // Compact the working context in place. Milestone reminders otherwise
        // ask the agent to move the conversation into a new session.
        settings.set('agent.sessionRollover.enabled', false, { persist: false });
        settings.set('agent.contextCompaction.enabled', true, { persist: false });
        settings.set('agent.contextCompaction.mode', 'auto', { persist: false });
      }
      // Before anything is registered for this session: the probe is the only wait here.
      const sandboxAvailable = await probeSessionSandbox(context.workspace, settings.get('sandbox.enabled') !== false);
      const assistantInstructions =
        context.assistantInstructions ?? context.metadata?.assistantInstructions ?? INHERITED_ASSISTANT_INSTRUCTIONS;
      const rolloverEnabled = assistantFeatureEnabled(assistantInstructions, 'rollover');
      const sessionAccountStore = oauthAccounts.createSessionAccountStore(accountRefreshes);
      const reasoning = createForegroundReasoningPublisher(context.id);
      const selection = withProviderNotices(
        { settings, logger, sessionContext, sessionAccountStore, onReasoningStarted: reasoning.onReasoningStarted },
        () => installed.bound?.port,
      );
      const providerModels = createProviderRegistry(selection);
      const trimConfig = {
        maxCharacters: settings.get('tools.maxOutputChars'),
        maxLines: settings.get('shell.maxOutputLines'),
      };
      const stopTrimUpdates = settings.onChange((key) => {
        if (key === 'tools.maxOutputChars') trimConfig.maxCharacters = settings.get('tools.maxOutputChars');
        if (key === 'shell.maxOutputLines') trimConfig.maxLines = settings.get('shell.maxOutputLines');
      });
      const prepared = await options.prepareSurface?.(context.id, {
        workspace: context.workspace,
        binding: context.binding,
      });
      const suppliedSurfaceOptions = {
        ...options.surface(context.id, {
          workspace: context.workspace,
          binding: context.binding,
          requireSandbox: policy.requireSandbox,
        }),
        ...prepared?.surface,
        trimConfig: () => trimConfig,
        sandboxAvailable,
        // Every surface built for this chat, here and on each reconfiguration, keeps its choices.
        promptSelection: promptSelectionOf(assistantInstructions),
      };
      const surfaceOptions = {
        ...suppliedSurfaceOptions,
        ...(!suppliedSurfaceOptions.remote
          ? { localExecutionContext: new LocalExecutionContext(context.workspace.root) }
          : {}),
        // Legacy gives only an interactive local client a session browser (cli.tsx).
        ...(suppliedSurfaceOptions.sessionBrowser === true &&
        options.conversationsDir &&
        context.workspace.target === 'local'
          ? {
              sessionBrowserSource: createNativeSessionBrowser(
                options.conversationsDir,
                context.workspace,
                context.binding,
                // The live part: after a rollover it is the newest log, as the briefing names its predecessor.
                () => installed.bound?.port.backingSessionId ?? context.id,
              ),
            }
          : {}),
      };
      const promptMemoryEnabled = context.workspace.target === 'local' && directMainMemoryEnabled(settings);
      // The Session owns memory, so the surface must not offer it a second time. It
      // borrows SSH because the connection outlives this tool graph and this session.
      // The prompt may still describe that real native capability without source tools.
      const surface = createToolSurface(
        selection,
        borrowDirectConfigSurfaceOptions({
          ...surfaceOptions,
          affinity: { conversationKey: context.id, cacheKey: context.id },
          includeMemory: false,
          promptMemoryEnabled,
          workspace: context.workspace,
        }),
      );
      const scope = createSessionScope(sessionContext, context.id, new Date().toISOString());
      const profile = getProfileMetadata(String(settings.get('app.activeProfileId')));
      const { activeProfileId: id, activeProfileVersion: version, activeProfileDigest: digest } = profile;
      const identity = { id, version, digest };
      const {
        notice,
        profileName: _profileName,
        runtime,
        decideInteraction: _decide,
        reviewApproval: _review,
        approvalRoute: _route,
        unattended: _unattended,
        ...request
      } = surface;
      let tasks: DirectBackgroundTasks | undefined;
      const initialSettings = createDirectConfigSettings(settings, {}).settings;
      const memoryBinding = createDirectConfigMemoryBinding({
        workspace: context.workspace,
        onWarning: (message) => logger.warn(message),
      });
      const publish = (
        published: AgentSurface,
        profile: DirectRuntimeRecord['profile'],
        rebuilt: boolean,
        configurationSettings: ProfileSelection['settings'],
        generation?: Pick<DirectConfiguredGeneration, 'capabilities' | 'sessionAccount'>,
      ): void => {
        const previewState = initialDirectContextState();
        const previewMemory = generation
          ? generation.capabilities.memoryEnabled
            ? generation.capabilities.memory
            : undefined
          : previewDirectSessionMemory(
              {
                settings: configurationSettings,
                workspace: context.workspace,
                subject: { kind: 'main' },
                offeredTools: published.tools,
                adaptTool: published.runtime.adaptTool,
                onWarning: (message) => logger.warn(message),
              },
              previewState.memory,
            );
        const rolloverAvailable =
          rolloverEnabled && surfaceOptions.sessionBrowser === true && published.runtime.nativeToolSlots.sessions;
        const activeProfile = resolveActiveProfile(configurationSettings);
        records.set(context.id, {
          readOnlyShellUnavailable: context.workspace.access === 'read' && sandboxAvailable !== true,
          unavailableProfileTools: unavailableProfileToolToggles(activeProfile.tools.capabilities),
          ...((assistantInstructions.kind === 'inherited' || assistantInstructions.text === undefined) && {
            defaultInstructionText: defaultInstructionText(
              activeProfile,
              configurationSettings.get('agent.modelSelection').model,
            ),
          }),
          previewAssistantContext: () =>
            bindDirectCapabilities({
              sessionId: context.id,
              read: () => previewState,
              facts: () => [],
              commit: () => false,
              validTurn: () => false,
              canRollover: () => rolloverAvailable,
              capabilities: {
                assistantInstructions,
                memory: previewMemory,
                nativeToolSlots: published.runtime.nativeToolSlots,
                promptRefresh: published.runtime.promptRefresh,
              },
            }).previewRequest({
              model: context.model,
              instructions: published.instructions,
              input: [],
              tools: published.tools,
            }),
          surface: published,
          scope,
          settings,
          configurationSettings,
          sessionAccount: generation?.sessionAccount ?? providerModels.sessionAccount,
          profile: { id: profile.id, version: profile.version, digest: profile.digest },
          assistantInstructionsPreview: planDirectInstructions(
            published.instructions,
            previewState,
            previewMemory,
            assistantInstructions,
          ).instructions,
          rebuilt,
          tasks: () => tasks,
          ...(prepared?.trackMcpCatalog ? { trackMcpCatalog: prepared.trackMcpCatalog } : {}),
        });
      };
      publish(surface, identity, false, initialSettings);
      options.onSurface?.(surface, profile);
      const models = withGenerationGuard(
        withSessionScope(providerModels, scope, {
          conversationKey: context.id,
          cacheKey: context.id,
        }),
        selection,
      );
      const verification = verificationOperations(selection, models, context);
      const interactive = surfaceOptions.interactive === true;
      // Background work may still hold an older graph, and these hold only local
      // listeners and policies, so each stays until the session shuts down.
      const statusLine = createStatusLine();
      const generations: (() => void | Promise<void>)[] = [() => runtime.dispose?.()];
      let installed: {
        readonly context: DirectRuntimeContext;
        // TUI selection settings may already name a requested but unaccepted profile.
        readonly settings: ProfileSelection['settings'];
        readonly bound?: { readonly port: DirectContextPort; readonly capabilities: DirectContextCapabilities };
      } = { context, settings: initialSettings };
      const rollover: DirectRolloverPreparer = async (request, signal, snapshot) => {
        const { bound } = installed;
        if (!bound) throw new Error('This session has not finished starting.');
        if (assistantDesk && !request) {
          try {
            if (context.workspace.access !== 'read_write') throw new Error('Read-only workspace');
            await rememberBeforeClear(
              context.workspace.root,
              installed.context.model,
              installed.settings,
              snapshot.models,
              snapshot.history,
              signal,
            );
          } catch {
            // A provider or parser exception may contain private conversation text.
            return {
              kind: 'rejected',
              code: 'failed',
              message: 'Could not save assistant memory. Check the model and desk/HANDOFF.json before retrying.',
            };
          }
        }
        return prepareSessionRollover({
          // The bare id the session browser reads it by, as legacy names its sessions.
          previousSessionId: nativeBrowserId(bound.port.backingSessionId),
          request,
          signal,
          taskInventory: () =>
            bound.port.tasks.list().map(({ kind, taskId, status }) => ({ kind, id: taskId, status })),
          prepare: () => configure({}),
        });
      };
      const configure = async (configuration: DirectAppConfiguration): Promise<DirectPreparedConfiguration> => {
        const isLaunch = launchConfiguration.active(context.id);
        const approvalMode = launchConfiguration.approvalMode(context.id);
        const savedTools =
          (installed.context.configuration?.intent.toolToggles as DirectAppConfiguration['toolToggles']) ??
          context.initialToolToggles;
        const toolEdits = launchConfiguration.toolToggles(context.id);
        // Editing a switch in setup must not drop the other overrides accepted at creation.
        const toolToggles =
          context.initialToolToggles && toolEdits ? { ...savedTools, ...toolEdits } : toolEdits ?? savedTools;
        const { bound } = installed;
        if (!bound) throw new Error('This session has not finished starting.');
        if (approvalMode !== undefined) policy.refuseSetting?.('shell.autoApproveMode', approvalMode);
        if (approvalMode !== undefined && tasks?.list().some((task) => !task.result)) {
          throw new Error('Finish or cancel background work before changing approval mode.');
        }
        const generation = await prepareDirectConfiguration({
          context: installed.context,
          selection,
          scope,
          sessionAccountStore,
          surfaceOptions,
          configuration: { ...configuration, approvalMode, ...(toolToggles ? { toolToggles } : {}) },
          providers: options.selection.settings.getDynamic('providers'),
          capabilities: bound.capabilities,
          contextPort: bound.port,
          memoryBinding,
          authorizeModel: (next, previous) =>
            launchConfiguration.authorize(context.id, next, previous, policy.authorizeModel),
        });
        try {
          bindCheckIns(generation.surface, bound.port);
        } catch (error) {
          await generation.dispose();
          throw error;
        }
        const { intent, profile: nextProfile, capabilities, dispose } = generation;
        const saved = installed.context.configuration?.configuration;
        const sameModel =
          saved &&
          saved.model.provider === generation.configuration.model.provider &&
          saved.model.model === generation.configuration.model.model;
        // A graph-only refresh must retain the accepted request, even when model
        // discovery is cold or the saved temperature was deliberately absent.
        const preserve = sameModel && configuration.profileId === undefined;
        const effective = {
          ...generation.configuration,
          ...(preserve && configuration.reasoning === undefined ? { reasoning: saved.reasoning } : {}),
          ...(preserve && configuration.temperature === undefined ? { temperature: saved.temperature } : {}),
        };
        const request = { ...generation.request, reasoning: effective.reasoning, temperature: effective.temperature };
        return {
          configuration: effective,
          intent,
          profile: nextProfile,
          request,
          capabilities,
          dispose,
          // The Session replaces its whole dependency set, so its own commands must survive.
          deps: { ...generation.deps, rollover, configure },
          // The Session's atomic step: it poisons itself if this throws, so this only moves
          // pointers. Anything that can throw or reach a listener runs just after, and
          // before the command's result can reach anyone.
          install() {
            installed = {
              context: {
                ...installed.context,
                model: effective.model,
                configuration: { configuration: effective, intent, profile: nextProfile },
              },
              settings: generation.settings,
              bound: { port: bound.port, capabilities },
            };
            generations.push(dispose);
            publish(generation.surface, nextProfile, true, generation.settings, generation);
            queueMicrotask(() => {
              try {
                recordDirectConfigSettings(settings, intent, nextProfile.id, {
                  persist: !isLaunch && policy.persistSessionConfiguration !== false,
                  approvalMode,
                  ...(toolToggles ? { toolToggles } : {}),
                });
                options.onSurface?.(generation.surface, getProfileMetadata(nextProfile.id));
              } catch (error) {
                logger.warn(`Could not record the new configuration: ${String(error)}`);
              }
            });
          },
        };
      };
      const contextFactory: DirectContextFactory = (port) => {
        tasks = port.tasks;
        bindCheckIns(surface, port);
        const hooks = hookRuntime?.session(context, settings);
        const sessionMemory = memoryBinding.bind(surface, settings, port);
        // The source prompt holds a marker; planDirectInstructions substitutes the
        // one real guidance/global context here instead of appending a duplicate.
        const rolloverAvailable =
          rolloverEnabled && surfaceOptions.sessionBrowser === true && surface.runtime.nativeToolSlots.sessions;
        const milestones = rolloverEnabled ? contextMilestones(settings, () => port.backingSessionId) : undefined;
        const capabilities: DirectContextCapabilities = {
          ...sessionMemory,
          assistantInstructions,
          ...(hooks ? { hooks } : {}),
          ...(verification
            ? {
                verification: {
                  operations: verification,
                  // Read at the completion boundary for a new task; the native
                  // started fact owns this value once that task has an attempt.
                  limits: {
                    get maxRepairs() {
                      return settings.get('agent.verificationMaxRepairs');
                    },
                    maxGateAttempts: DEFAULT_BUDGETS.maxGateAttempts,
                    maxVerifications: DEFAULT_BUDGETS.maxVerifications,
                  },
                },
              }
            : {}),
          verificationEnabled: () => settings.get('agent.completionVerification') !== false,
          backgroundCheckIns: () => ({
            enabled: settings.get('agent.backgroundCheckIn.enabled'),
            intervalMs: settings.get('agent.backgroundCheckIn.intervalMs'),
          }),
          // Only a client with a person behind it can answer these.
          unattended: !interactive,
          nativeToolSlots: surface.runtime.nativeToolSlots,
          promptRefresh: surface.runtime.promptRefresh,
          modelRollover: rolloverAvailable,
          ...(statusLineEnabled(assistantInstructions)
            ? {
                statusLine: true,
                contextMilestones: freehandReminders(statusLine, rolloverAvailable ? milestones : undefined),
              }
            : milestones
            ? { contextMilestones: milestones }
            : {}),
          warn: (message, fields) => logger.warn(message, fields),
        };
        installed = { ...installed, bound: { port, capabilities } };
        return capabilities;
      };
      return {
        deps: {
          models: assistantDesk && channelDesk(context.workspace.root) ? withChannels(models) : models,
          tools: runtime.tools,
          toolContext: runtime.toolContext,
          maxParallelToolCalls: runtime.maxParallelToolCalls,
          ...runPolicy(settings, context.id, context.model, providerModels.sessionAccount),
          context: contextFactory,
          authorizeNested: createNestedAuthorizer(runtime.resolveNestedAuthority),
          rollover,
          configure,
          approvalReview: sessionApprovalReview(() => records.get(context.id)),
          workspaceSnapshot: workspaceSnapshotPort(context.workspace),
        },
        request: {
          ...request,
          // Discovery can be cold on resume. The accepted effective request is
          // authoritative; keep the saved intent in settings for later changes.
          ...(context.configuration
            ? {
                reasoning: context.configuration.configuration.reasoning,
                temperature: context.configuration.configuration.temperature,
              }
            : {}),
          ...(notice ? { notice } : {}),
          modeLabel: getProfileLabel(String(settings.get('app.activeProfileId'))),
        },
        profile: identity,
        appVersion: installationVersion,
        onAttach: reasoning.onAttach,
        async dispose() {
          reasoning.clear();
          records.delete(context.id);
          stopTrimUpdates();
          const tasks = [...generations.map(async (dispose) => dispose())];
          if (prepared?.dispose) tasks.push(prepared.dispose());
          const results = await Promise.allSettled(tasks);
          const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
          if (failures.length) throw new AggregateError(failures, 'A tool graph could not be released.');
        },
      };
    },
    get: (sessionId) => records.get(sessionId),
    inheriting(sessionId, operation) {
      return inheritSessionSettings(records.get(sessionId)?.settings, operation);
    },
  };
}
