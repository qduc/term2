import type { SessionAccountStore } from '../model/providers/oauth-session-account.js';
/** Actual configure preparation. Session alone accepts/persists/installs a generation. */
import { getProfileMetadata } from '../config/profiles/active-profile.js';
import type { ModelRef } from '../model/index.js';
import { createProviderRegistry } from '../model/provider.js';
import type { DirectContextCapabilities, DirectContextPort } from '../session/capabilities.js';
import type { DirectAcceptedConfiguration } from '../session/commands/command-types.js';
import type { DirectConversationRuntime, DirectRuntimeContext } from '../session/store.js';
import { createToolSurface } from './tool-surface.js';
import { withSessionScope, type SessionScope } from './application-models.js';
import { createNestedAuthorizer } from './application-nested.js';
import { runPolicy } from './application-policy.js';
import type { DirectConfigMemoryBinding } from './config-memory.js';
import { borrowDirectConfigSurfaceOptions } from './config-remote.js';
import { directMainMemoryEnabled } from './memory.js';
import {
  createDirectConfigSettings,
  type DirectAppConfiguration,
  type DirectConfigurationIntent,
} from './config-settings.js';
import { readDirectInputPreviewConfiguration } from './input-preview.js';
import { createDirectVerificationOperations } from './verifier.js';
import { withGenerationGuard } from '../session/agent-runtime/generation-guard.js';
import type { AgentSurface, ProfileSelection, ToolSurfaceOptions } from './tool-contract.js';

export type DirectConfiguredGeneration = {
  readonly sessionAccount: (providerId: string) => string | null;
  /** Effective values from the real source-built agent, not the user's raw patch. */
  readonly configuration: DirectAcceptedConfiguration;
  /** Persist alongside effective values to restore default-effort semantics on reopen. */
  readonly intent: DirectConfigurationIntent;
  readonly profile: DirectConversationRuntime['profile'];
  readonly settings: ProfileSelection['settings'];
  readonly surface: AgentSurface;
  readonly deps: Omit<DirectConversationRuntime['deps'], 'context'>;
  readonly request: DirectConversationRuntime['request'];
  readonly capabilities: DirectContextCapabilities;
  /** Discard before acceptance, or retire AFTER every user of this graph drains. */
  dispose(): Promise<void>;
};
export type DirectConfigurationOptions = {
  readonly sessionAccountStore: SessionAccountStore;
  readonly context: DirectRuntimeContext;
  /** The current session's full settings, never application defaults. */
  readonly selection: ProfileSelection;
  readonly scope: SessionScope;
  readonly surfaceOptions: Omit<ToolSurfaceOptions, 'workspace'>;
  readonly configuration: DirectAppConfiguration;
  /** Already-created Session capabilities. Do not invoke the context factory again. */
  readonly capabilities: DirectContextCapabilities;
  readonly contextPort: DirectContextPort;
  readonly memoryBinding: DirectConfigMemoryBinding;
  /**
   * App/user authority, BEFORE assembly. Must refuse unauthorized billing/provider
   * transitions. No inferred authorization from model spelling or catalog presence.
   * Called even for the current selection, so policy revocation can fail closed.
   */
  readonly authorizeModel: (next: ModelRef, previous: ModelRef) => void | Promise<void>;
  /**
   * The custom providers now saved. A session read its settings when it opened; a provider saved since (in-process
   * the provider menu writes the session's copy too, over the daemon only the settings owner takes the write) is
   * one this configure may name, and the registry it builds reads custom providers from these settings.
   */
  readonly providers?: unknown;
};

/**
 * Prepare a complete real model/tool/policy generation without provider/tool
 * execution, facts, record publication, or a second context/hooks/memory lifetime.
 * Session must discard on stale revision/append failure; after one durable
 * configure+receipt append it synchronously swaps root deps/request/capabilities
 * and app record pointers. Retain old graphs while background users still run.
 */
export async function prepareDirectConfiguration(
  options: DirectConfigurationOptions,
): Promise<DirectConfiguredGeneration> {
  const { settings, intent } = createDirectConfigSettings(
    options.selection.settings,
    options.configuration,
    options.providers,
  );
  const model = intent.modelSelection;
  await options.authorizeModel(model, options.context.model);
  const selection: ProfileSelection = {
    ...options.selection,
    settings,
    sessionAccountStore: options.sessionAccountStore,
  };
  const context: DirectRuntimeContext = { ...options.context, model };
  const profile = getProfileMetadata(String(settings.get('app.activeProfileId')));
  const surface = createToolSurface(
    selection,
    borrowDirectConfigSurfaceOptions({
      ...options.surfaceOptions,
      affinity: { conversationKey: context.id, cacheKey: context.id },
      includeMemory: false,
      promptMemoryEnabled: context.workspace.target === 'local' && directMainMemoryEnabled(settings),
      workspace: context.workspace,
    }),
  );
  try {
    const providerModels = createProviderRegistry({ ...selection, sessionAccountStore: options.sessionAccountStore });
    const models = withGenerationGuard(
      withSessionScope(providerModels, options.scope, {
        conversationKey: context.id,
        cacheKey: context.id,
      }),
      selection,
    );
    // Resolve validates the actual application provider without dispatching a request.
    models.resolve(model);
    const memoryEnabled =
      context.workspace.target === 'local' && directMainMemoryEnabled(settings) && settings.get('memory.enabled');
    const rebound = {
      ...(memoryEnabled
        ? options.memoryBinding.bind(surface, settings, options.contextPort, options.capabilities)
        : options.capabilities),
      memoryEnabled,
      nativeToolSlots: surface.runtime.nativeToolSlots,
      promptRefresh: surface.runtime.promptRefresh,
      modelRollover: options.surfaceOptions.sessionBrowser === true && surface.runtime.nativeToolSlots.sessions,
    };
    // Remove prior model-bound verification rather than silently retaining it when disabled/remote.
    const { verification: _previousVerification, verificationEnabled: _previousEnabled, ...stable } = rebound;
    const verification =
      settings.get('agent.completionVerification') !== false && context.workspace.target === 'local'
        ? {
            operations: createDirectVerificationOperations({
              models,
              model: settings.get('verifier.model')
                ? { provider: model.provider, model: settings.get('verifier.model') }
                : model,
              workspace: context.workspace,
            }),
            ...(rebound.verification?.limits ? { limits: rebound.verification.limits } : {}),
          }
        : undefined;
    const {
      notice: _notice,
      profileName: _profileName,
      runtime,
      decideInteraction: _decide,
      reviewApproval: _review,
      approvalRoute: _route,
      unattended: _unattended,
      ...request
    } = surface;
    let disposed = false;
    return {
      configuration: {
        model,
        ...(surface.reasoning !== undefined ? { reasoning: surface.reasoning } : {}),
        ...(surface.temperature !== undefined ? { temperature: surface.temperature } : {}),
      },
      intent,
      profile: {
        id: profile.activeProfileId,
        version: profile.activeProfileVersion,
        digest: profile.activeProfileDigest,
      },
      settings,
      surface,
      sessionAccount: providerModels.sessionAccount,
      deps: {
        models,
        tools: runtime.tools,
        toolContext: runtime.toolContext,
        maxParallelToolCalls: runtime.maxParallelToolCalls,
        ...runPolicy(settings, context.id, model, providerModels.sessionAccount),
        authorizeNested: createNestedAuthorizer(runtime.resolveNestedAuthority),
      },
      request: {
        ...request,
        // Initial profile priming is not a reusable request notice. Accepted
        // transitions use the runtime planner/native one-shot field instead.
        previewMode: readDirectInputPreviewConfiguration(settings, model).mode,
      },
      capabilities: {
        ...stable,
        ...(verification ? { verification } : {}),
        verificationEnabled: () => settings.get('agent.completionVerification') !== false,
      },
      async dispose() {
        if (disposed) return;
        disposed = true;
        await runtime.dispose?.();
      },
    };
  } catch (error) {
    try {
      await surface.runtime.dispose?.();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Configure preparation and candidate disposal failed.');
    }
    throw error;
  }
}
