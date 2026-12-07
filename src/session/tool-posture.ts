import type { PromptSelection } from '../shared/contracts/assistant-instructions.js';
import { ProfileResolutionError, resolveActiveProfile } from '../config/profiles/index.js';
import { resolveDisabledCapabilities } from '../config/tool-toggles.js';
import { shouldPreferPatchEditingModel } from '../model/tool-selection-policy.js';
import type { ILoggingService, ISettingsService } from '../shared/service-interfaces.js';
import type { ExecutionContext } from '../tools/execution-context.js';
import { buildPromptSpec, type PromptSpec } from './prompts/prompt-constructor.js';

export interface SessionToolPostureInput {
  readonly settingsService: ISettingsService;
  readonly loggingService: ILoggingService;
  readonly resolvedModel: string;
  readonly promptSelection?: PromptSelection;
  readonly executionContext?: ExecutionContext;
  readonly readOnly: boolean;
  readonly readSession: boolean;
  readonly shellWithheld: boolean;
  readonly asyncSubagentEnabled: boolean;
  readonly allowBackgroundShell: boolean;
  readonly hasBackgroundShellRegistry: boolean;
  readonly hasDiscordSend: boolean;
}

export interface SessionToolPosture {
  readonly profile: ReturnType<typeof resolveActiveProfile>;
  readonly bareMode: boolean;
  readonly effectiveCapabilities: ReadonlySet<string>;
  readonly hasCapability: (capability: string) => boolean;
  readonly searchViaShell: boolean;
  readonly codeContextEnabled: boolean;
  readonly usesPatchEditingSurface: boolean;
  readonly sandboxEnabled: boolean;
  readonly filesystemReadEnabled: boolean;
  readonly filesystemWriteEnabled: boolean;
  readonly backgroundTasksEnabled: boolean;
  readonly backgroundShellEnabled: boolean;
  readonly environmentEnabled: boolean;
  readonly projectInstructionsEnabled: boolean;
  readonly skillsCatalogEnabled: boolean;
  readonly memoryContextEnabled: boolean;
  readonly discordSendEnabled: boolean;
  readonly globAvailable: boolean;
  readonly promptSpec: PromptSpec;
}

/**
 * Single source of truth for a session's effective tool posture and matching prompt flags,
 * so the offered tool list and system prompt guidance cannot drift apart.
 */
export function resolveSessionToolPosture(input: SessionToolPostureInput): SessionToolPosture {
  const {
    settingsService,
    loggingService,
    resolvedModel,
    executionContext,
    readOnly,
    readSession,
    shellWithheld,
    asyncSubagentEnabled,
    allowBackgroundShell,
    hasBackgroundShellRegistry,
    hasDiscordSend,
  } = input;

  // Search exposure is uniform across models: only an explicit `on` withholds
  // the dedicated search tools and routes search through the shell.
  // A withheld shell cannot carry search, so the dedicated search tools stay.
  const searchViaShell = settingsService.get('app.searchViaShell') === 'on' && !shellWithheld;
  // Code-context tools operate on the local filesystem only; disable them for
  // remote (SSH) execution where the workspace lives on another host.
  const codeContextEnabled = !(executionContext?.isRemote() ?? false);
  const usesPatchEditingSurface = shouldPreferPatchEditingModel(resolvedModel);
  // A read session's shell always runs sandboxed (tools/system/shell.ts).
  const sandboxEnabled = readSession || settingsService.get('sandbox.enabled');

  let profile: ReturnType<typeof resolveActiveProfile>;
  try {
    profile = resolveActiveProfile(settingsService, {
      availableIntegrations: new Map([['builtin:integration/async-subagents', asyncSubagentEnabled]]),
    });
  } catch (error) {
    const unavailableAsyncSubagents =
      error instanceof ProfileResolutionError &&
      error.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'unavailable-integration' &&
          diagnostic.message.includes('builtin:integration/async-subagents'),
      );
    if (!unavailableAsyncSubagents) throw error;
    throw new Error(
      'orchestratorMode requires runSubagentAsync, getSubagentResult, getSubagentStatus, sendSubagentMessage, and cancelSubagentRun: cannot build orchestrator agent without asynchronous delegation.',
    );
  }

  const bareMode = profile.identity.id === 'builtin:bare';
  const capabilities = profile.tools.capabilities;
  // Per-group kill switches (tools.<group>.enabled): mask the resolved set so
  // every registration consults the effective capabilities, and a disabled
  // group's capability-gated prompt fragments drop with it.
  const disabledCapabilities = resolveDisabledCapabilities(settingsService);
  const effectiveCapabilities =
    disabledCapabilities.size === 0
      ? capabilities
      : new Set([...capabilities].filter((capability) => !disabledCapabilities.has(capability)));
  if (disabledCapabilities.size > 0) {
    loggingService.debug('Tool capability toggles applied', { disabled: [...disabledCapabilities].sort() });
  }

  const hasCapability = (capability: string): boolean => effectiveCapabilities.has(capability);
  const filesystemReadEnabled = hasCapability('filesystem-read-workspace') || hasCapability('filesystem-read-external');
  const filesystemWriteEnabled = !readOnly && hasCapability('filesystem-write');
  const backgroundTasksEnabled = hasCapability('background-tasks');
  const isContextSourceEnabled = (source: string): boolean =>
    profile.context.sources.some((item) => item.source === source && item.enabled);
  const environmentEnabled = isContextSourceEnabled('environment');
  const projectInstructionsEnabled = isContextSourceEnabled('project-instructions');
  const skillsCatalogEnabled = isContextSourceEnabled('skills-catalog');
  const memoryContextEnabled = isContextSourceEnabled('memory');
  const discordSendEnabled =
    hasDiscordSend &&
    !readOnly &&
    hasCapability('discord-send') &&
    !profile.enforcement.denials.has('discord-send') &&
    !profile.enforcement.denials.has('filesystem-mutation');
  const backgroundShellEnabled = Boolean(
    backgroundTasksEnabled && allowBackgroundShell && !shellWithheld && hasBackgroundShellRegistry,
  );
  const globAvailable = filesystemReadEnabled && !searchViaShell;

  const coreCapabilities = new Set([
    'shell',
    'filesystem-read-workspace',
    'filesystem-read-external',
    'filesystem-write',
  ]);
  const hasAdditionalTools = [...effectiveCapabilities].some((capability) => !coreCapabilities.has(capability));

  const promptSpec = buildPromptSpec({
    profile,
    model: resolvedModel,
    selection: input.promptSelection,
    sandboxEnabled,
    executionContext,
    runCodeEnabled: hasCapability('shell'),
    shellWithheld: hasCapability('shell') && shellWithheld,
    workspaceWritable: !readOnly,
    editorSurface: filesystemWriteEnabled ? (usesPatchEditingSurface ? 'patch' : 'editors') : 'none',
    fileReadEnabled: filesystemReadEnabled,
    backgroundShellEnabled,
    hasAdditionalTools,
  });

  return {
    profile,
    bareMode,
    effectiveCapabilities,
    hasCapability,
    searchViaShell,
    codeContextEnabled,
    usesPatchEditingSurface,
    sandboxEnabled,
    filesystemReadEnabled,
    filesystemWriteEnabled,
    backgroundTasksEnabled,
    backgroundShellEnabled,
    environmentEnabled,
    projectInstructionsEnabled,
    skillsCatalogEnabled,
    memoryContextEnabled,
    discordSendEnabled,
    globAvailable,
    promptSpec,
  };
}
