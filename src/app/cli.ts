#!/usr/bin/env node
import '../config/env-setup.js';

import { stdin, stdout, stderr } from 'node:process';
import { homedir } from 'node:os';
import path from 'node:path';
import { getAllProviders, getProviderIds } from '../model/providers/index.js';
import { buildVersion } from '../shared/utils/output/build-version.js';
import { LoggingService } from '../session/logging/logging-service.js';
import { VALID_REASONING_EFFORTS, type ModelSettingsReasoningEffort } from '../model/models/reasoning-effort.js';
import { isDroppedProfile } from './dropped-profiles.js';
import { resolveProfile } from '../config/profiles/resolver.js';
import { BARE_PROFILE_ID, canonicalProfileId } from '../config/profiles/legacy-adapter.js';
import { SessionContextService } from '../model/traffic-context.js';
import { buildEnvOverrides } from '../config/settings/settings-env.js';
import {
  HOME_DIRECTORY_START_WARNING,
  shouldWarnOnHomeDirectoryStart,
} from '../shared/utils/home-directory-start-guard.js';
import type { AcpArgs } from './serve-args.js';
import type { ServeArgs } from '../host/gateway/serve-args.js';
import type { DirectLaunchBase } from './launch/launch-types.js';
import type { DirectRestartPlan } from './launch/launch-tui-restart.js';
import type { DirectCommandConfiguration } from '../session/commands/command-types.js';
import type { InteractivePickerRequest } from '../model/models/model-resolution.js';
import { HARNESS_IDLE_ENV } from '../shared/lib/harness-input-idle.js';
import { exitAfterDrain, settledExitCode } from '../shared/lib/exit-after-drain.js';
import { exitCodeForSignal, onStdioClosed } from '../shared/lib/exit-on-closed-pipe.js';
import { isControlSocketName } from '../clients/control-socket/control-socket.js';
import { createSettingsService, type SettingsService, type AppSettingsOptions } from './settings/settings.js';
import { runSandboxNetworkCommand } from './lib/cli-sandbox-network.js';
import { runLogin, runListModelsCommand } from './cli-account-commands.js';
import {
  listingText,
  listNativeConversations,
  readLiveSessionActivity,
  resolveNativeResume,
  ResumeRefusal,
} from './cli-conversations.js';
import {
  launchDirect,
  INTERACTIVE_TERMINAL_REQUIRED,
  loadDirectHeadless,
  type DirectHeadlessRequest,
  type DirectLaunchRequest,
} from './launch/launch.js';
import type { HeadlessIo } from '../clients/headless/index.js';
import {
  cliSettingsOverrides,
  raiseOffForAutoApprove,
  CONTROL_USAGE,
  DISCORD_HELP,
  helpText,
  parseCommandLine,
  UsageError,
  type Command,
  type Refusal,
  type SessionOptions,
} from './cli-args.js';
import {
  checkConversationsDirectory,
  resolveConversationsDirectory as conversationsDirectory,
} from './daemon/store-paths.js';
import { takeInProcessFlag } from './daemon/host-mode/daemon-mode.js';

const HOME_DIRECTORY_REFUSAL =
  'Headless startup refused from the home or root directory. Start in a project directory.';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function refused(refusal: Refusal): Error {
  return new Error(`${refusal.flag} is not available in the direct executable yet: ${refusal.reason}.`);
}

/**
 * When the home-directory guard applies, as in the current CLI: non-lite, not a
 * resume, not SSH, and (without a prompt, or with --auto-approve for a prompt).
 */
function homeGuardApplies(options: SessionOptions, hasPrompt: boolean): boolean {
  return !options.lite && options.resumeId === null && options.ssh === null && (!hasPrompt || options.autoApprove);
}

function chooseProfile(options: Pick<SessionOptions, 'profile' | 'lite'>, settings: SettingsService): string {
  const currentProfile = String(settings.get('app.activeProfileId'));
  let profileId: string;
  if (options.profile !== null) {
    const name = options.profile === 'full' ? 'standard' : options.profile;
    profileId = canonicalProfileId(name.includes(':') ? name : `builtin:${name}`);
    if (isDroppedProfile(profileId)) throw new Error(`Missing parent or Profile '${profileId}'`);
    resolveProfile(profileId);
  } else if (options.lite) {
    profileId = BARE_PROFILE_ID;
  } else {
    // Removed workflows in saved settings use the same Bare fallback as a fresh session.
    profileId = isDroppedProfile(currentProfile) ? BARE_PROFILE_ID : currentProfile;
  }

  settings.set('app.activeProfileId', profileId, { persist: false });
  return String(settings.get('app.activeProfileId'));
}

async function runWithSignals(request: DirectHeadlessRequest): Promise<{
  readonly kind: 'completed' | 'cancelled' | 'failed' | 'context_paused' | 'blocked' | 'budget_paused';
  readonly signal?: NodeJS.Signals;
}> {
  // Loaded before the handlers below are installed, so a signal always finds the handle.
  const runDirectHeadlessOnHost = await loadDirectHeadless();
  // The handle has no started bit. Latch observed activity so later inactivity
  // waits for its durable result.
  let turnHasStarted = false;
  let receivedSignal: NodeJS.Signals | undefined;
  let lateSignal = false;

  // After the durable terminal only the stdio drain precedes `process.exit`; a
  // signal then keeps the settled code, so a second signal cannot win.
  const onSignal = (signal: NodeJS.Signals): void => {
    const settled = settledExitCode();
    if (settled !== undefined) process.exit(settled);
    // The durable terminal has decided the result; the run only waits (bounded) for the session to settle the
    // turn and closes. A daemon run spends a round trip there. The first late signal lets that finish; a repeat,
    // or one after an earlier signal, exits now, still with the decided code: a signal never replaces it.
    const decided = handle.decided();
    if (decided !== undefined) {
      if (lateSignal || receivedSignal !== undefined)
        void exitAfterDrain(headlessExitCode({ ...decided, ...(receivedSignal ? { signal: receivedSignal } : {}) }));
      lateSignal = true;
      return;
    }
    if (receivedSignal !== undefined) {
      process.exit(exitCodeForSignal(signal));
    }
    receivedSignal = signal;
    const active = handle.turnActive();
    if (active) turnHasStarted = true;
    if (!active) {
      if (!turnHasStarted) process.exit(exitCodeForSignal(signal));
      return;
    }
    try {
      handle.cancel();
    } catch {
      // The run result is authoritative; signal handlers never write output.
    }
  };
  // Installed first: `run` writes the turn start synchronously, and a signal
  // handled here runs only after it returns, so that turn can still end durably.
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  onStdioClosed(() => onSignal('SIGPIPE'));

  const handle = runDirectHeadlessOnHost(request);
  turnHasStarted = handle.turnActive();
  const result = await handle.result;
  return { kind: result.kind, ...(receivedSignal === undefined ? {} : { signal: receivedSignal }) };
}

/**
 * Applies --model, --provider and --reasoning to the session settings, in the
 * current CLI's order and with its messages. Returns the error to print, or the resolved explicit selection intent.
 * `pickerEligible` is the current CLI's picker gate (TTY, no prompt, no --json,
 * no harness marker). Only the interactive path sets it; headless is always unattended.
 */
async function applyModelOverrides(
  options: SessionOptions,
  settings: SettingsService,
  logger: LoggingService,
  pickerEligible: boolean,
): Promise<string | DirectCommandConfiguration> {
  let overrides: DirectCommandConfiguration = {};
  const desk = process.env.TERM2_ASSISTANT_DESK;
  if (desk && options.model === null) {
    const { assistantModel } = await import('./assistant/model-choice.js');
    const model = assistantModel(desk);
    if (model) settings.set('agent.modelSelection', model, { persist: false });
  }
  const reasoning = options.reasoning?.trim() || undefined;
  if (reasoning !== undefined && !(VALID_REASONING_EFFORTS as readonly string[]).includes(reasoning)) {
    return `Error: Unknown reasoning effort "${reasoning}". Valid efforts: ${VALID_REASONING_EFFORTS.join(', ')}.`;
  }
  const validReasoning = reasoning as ModelSettingsReasoningEffort | undefined;
  if (validReasoning !== undefined) {
    settings.set('agent.reasoningEffort', validReasoning, { persist: false });
    overrides = { reasoning: validReasoning };
  }

  // Providers are checked after settings load, so runtime providers from settings.json are known.
  const provider = options.provider?.trim() || undefined;
  if (provider !== undefined && !getProviderIds().includes(provider)) {
    return [
      `Error: Unknown provider "${provider}".`,
      'Available providers:',
      ...getAllProviders().map((entry) => `  - ${entry.id}  (${entry.label})`),
      '',
      'You can configure custom providers in your settings.json file.',
    ].join('\n');
  }
  if (provider !== undefined && options.model === null) {
    return 'Error: --provider requires --model; provider-only selection is not supported.';
  }

  const picker = pickerEligible ? await import('./picker/model-picker-host.js') : undefined;

  // A bare -m opens the picker itself (old cli.tsx); Escape keeps the configured model.
  if (options.model === '') {
    if (picker === undefined) return overrides;
    const picked = await picker.runModelPickerHost({ settingsService: settings, loggingService: logger });
    if (picked.status !== 'cancelled') {
      overrides = { ...overrides, model: { model: picked.selection.modelId, provider: picked.selection.provider } };
      settings.set(
        'agent.modelSelection',
        { model: picked.selection.modelId, provider: picked.selection.provider },
        { persist: false },
      );
    }
    return overrides;
  }

  const modelFlag = options.model?.trim();
  if (!modelFlag) return overrides;
  const { resolveModelFlag } = await import('../model/models/model-resolution.js');
  // The picker replaces the readline fallback and the hard no_match error, as the current CLI does.
  const interactivePicker =
    picker === undefined
      ? undefined
      : async (request: InteractivePickerRequest) => {
          const picked = await picker.runModelPickerHost({
            settingsService: settings,
            loggingService: logger,
            initialQuery: request.initialQuery,
            initialProvider: request.initialProvider,
            lockProvider: request.lockProvider,
            bannerLines: request.bannerLines,
          });
          return picked.status === 'selected' ? picked.selection : null;
        };
  const resolution = await resolveModelFlag({
    modelFlag,
    providerFlag: provider,
    settingsService: settings,
    loggingService: logger,
    interactivePicker,
    unattended: !pickerEligible,
  });
  if (resolution.status === 'no_match') return resolution.error;
  // Escape returns to the configured default when the picker was offered; otherwise the run stops.
  if (resolution.status === 'cancelled') return pickerEligible ? overrides : 'Cancelled.';
  for (const warning of resolution.warnings ?? []) stderr.write(`${warning}\n`);
  overrides = { ...overrides, model: { model: resolution.modelId, provider: resolution.provider } };
  // --model is a per-session override: persist:false keeps the saved defaults intact.
  settings.set(
    'agent.modelSelection',
    { model: resolution.modelId, provider: resolution.provider },
    { persist: false },
  );
  if (resolution.reasoningEffort && validReasoning === undefined) {
    settings.set('agent.reasoningEffort', resolution.reasoningEffort, { persist: false });
    overrides = { ...overrides, reasoning: resolution.reasoningEffort };
  }
  return overrides;
}

async function runHeadless(prompt: string, options: SessionOptions): Promise<number> {
  const cwd = path.resolve(process.cwd());
  const home = path.resolve(homedir());
  if (shouldWarnOnHomeDirectoryStart({ cwd, homeDir: home, isNonLiteStart: homeGuardApplies(options, true) })) {
    stderr.write(`${HOME_DIRECTORY_REFUSAL}\n`);
    return 1;
  }

  const directory = conversationsDirectory();
  await checkConversationsDirectory(directory);

  const sessionContext = new SessionContextService();
  const settings = createSettingsService({
    env: buildEnvOverrides(),
    cli: cliSettingsOverrides(options) as AppSettingsOptions['cli'],
    disableFilePersistence: true,
    loggingServiceOptions: { sessionContextService: sessionContext },
  });
  raiseOffForAutoApprove(options, settings);
  const logger = settings.getLoggingService();
  const modelOverrides = await applyModelOverrides(options, settings, logger, false);
  if (typeof modelOverrides === 'string') {
    return exitAfterDrain(1, () => {
      stderr.write(`${modelOverrides}\n`);
    });
  }
  // Resolve compatibility flags before creating or restoring the session.
  chooseProfile(options, settings);

  const io: HeadlessIo = { stdout, stderr };
  const result = await runWithSignals({
    prompt,
    conversationsDir: directory,
    selection: { settings, logger, sessionContext },
    io,
    autoApprove: options.autoApprove,
    ...(options.resumeId === null ? {} : { resumeId: options.resumeId }),
    ...(options.fork ? { fork: true } : {}),
    ...(options.goal === null ? {} : { goal: options.goal }),
    profileExplicit: options.profile !== null || options.lite,
    resumeConfiguration: modelOverrides,
    output: options.output.json ? 'json' : 'plain',
    showReasoning: options.output.showReasoning,
    quiet: options.output.quiet,
    lite: options.lite,
    ...(options.ssh === null ? {} : { ssh: options.ssh }),
  });
  return headlessExitCode(result);
}

function headlessExitCode(result: { readonly kind: string; readonly signal?: NodeJS.Signals }): number {
  if (result.kind === 'completed') return 0;
  // A resumable context pause exits 2, as the current CLI does; the recovery text was already printed.
  if (result.kind === 'context_paused') return 2;
  // A blocked turn (goal check unresolved, completion verification blocked) exits 2 with the notice already printed.
  // Retain exit-code compatibility if an older daemon reports a pending budget check-in.
  if (result.kind === 'blocked' || result.kind === 'budget_paused') return 2;
  if (result.kind === 'cancelled') return result.signal ? exitCodeForSignal(result.signal) : 1;
  return 1;
}

/**
 * Resolves --control-socket: a bare flag uses the pid; a rejected name is
 * reported and the TUI starts without a socket, as the current CLI does.
 */
function resolveControlSocket(options: SessionOptions): { name: string; discordInput: boolean } | undefined {
  if (options.controlSocket === null) return undefined;
  const name = options.controlSocket.name ?? String(process.pid);
  if (!isControlSocketName(name)) {
    stderr.write(`Control socket name rejected: ${name}\n`);
    return undefined;
  }
  return { name, discordInput: options.discordInput };
}

async function runInteractive(
  options: SessionOptions,
  prompt: string | null,
  sendWindowsRestart?: (plan: DirectRestartPlan) => Promise<void>,
): Promise<number> {
  const directory = conversationsDirectory();
  await checkConversationsDirectory(directory);

  const sessionContext = new SessionContextService();
  const settings = createSettingsService({
    ...(process.env.TERM2_ASSISTANT_DESK ? { startupWrites: false } : {}),
    env: buildEnvOverrides(),
    cli: cliSettingsOverrides(options) as AppSettingsOptions['cli'],
    loggingServiceOptions: { sessionContextService: sessionContext },
  });
  const logger = settings.getLoggingService();
  // The picker gate of src/model/models/model-picker-host.tsx: TTY on both ends, no --json, no harness marker.
  const pickerEligible = Boolean(stdin.isTTY && stdout.isTTY) && !options.output.json && !process.env[HARNESS_IDLE_ENV];
  const modelOverrides = await applyModelOverrides(options, settings, logger, pickerEligible);
  if (typeof modelOverrides === 'string') {
    return exitAfterDrain(1, () => {
      stderr.write(`${modelOverrides}\n`);
    });
  }
  chooseProfile(options, settings);

  // The launcher runs the home-directory confirmation for this mode (`lite` selects it).
  const controlSocket = resolveControlSocket(options);
  let replacement: DirectRestartPlan | undefined;
  const request: DirectLaunchRequest = {
    kind: 'interactive',
    conversationsDir: directory,
    selection: { settings, logger, sessionContext },
    profileExplicit: options.profile !== null || options.lite,
    resumeConfiguration: modelOverrides,
    lite: options.lite,
    ...(prompt === null ? {} : { initialPrompt: prompt }),
    ...(options.resumeId === null ? {} : { resumeId: options.resumeId }),
    ...(controlSocket === undefined ? {} : { controlSocket }),
    ...(options.ssh === null ? {} : { ssh: options.ssh }),
    ...(options.fork ? { fork: true } : {}),
    ...(options.goal === null ? {} : { goal: options.goal }),
    ...(sendWindowsRestart ? { stageWindowsRestart: (plan) => (replacement = plan) } : {}),
  };
  const code = await launchDirect(request);
  if (code === 0 && replacement) await sendWindowsRestart?.(replacement);
  return code;
}

/** The conversations directory and a non-persisting settings selection, shared by the launcher modes that take no CLI overrides. */
async function launcherBase(): Promise<Pick<DirectLaunchBase, 'conversationsDir' | 'selection'>> {
  const directory = conversationsDirectory();
  await checkConversationsDirectory(directory);

  const sessionContext = new SessionContextService();
  const settings = createSettingsService({
    env: buildEnvOverrides(),
    disableFilePersistence: true,
    loggingServiceOptions: { sessionContextService: sessionContext },
  });
  const logger = settings.getLoggingService();
  return { conversationsDir: directory, selection: { settings, logger, sessionContext } };
}

async function runAcp(args: AcpArgs): Promise<number> {
  // The launcher resolves --provider, --model and --effort itself, so no overrides are applied here.
  return launchDirect({ kind: 'acp', ...(await launcherBase()), args });
}

async function runServe(args: ServeArgs): Promise<number> {
  // The serve launcher runs until SIGINT/SIGTERM and owns those signals; this does not install handlers.
  return launchDirect({ kind: 'serve', ...(await launcherBase()), args });
}

async function main(args: readonly string[]): Promise<number> {
  const { argv, inProcess } = takeInProcessFlag(args);
  // Through the environment, so a TUI `/restart` replacement and every launcher see it (D017).
  if (inProcess) process.env['TERM2_IN_PROCESS'] = '1';
  const command: Command = parseCommandLine(argv);
  switch (command.kind) {
    case 'assistant':
      return (await import('./assistant/command.js')).runAssistant(command.argv, main);
    case 'personal-server': {
      const entry = new URL('../../personal-server.mjs', import.meta.url);
      const server = await import(entry.href);
      await server.run(command.argv);
      return Number(process.exitCode ?? 0);
    }
    case 'help':
      stdout.write(helpText());
      return 0;
    case 'version':
      stdout.write(`${buildVersion}\n`);
      return 0;
    case 'sandbox-network':
      return runSandboxNetworkCommand(command.argv);
    case 'doctor':
      return (await import('./lib/cli-doctor.js')).runDoctorCommand(command.argv);
    case 'discord-help':
      stdout.write(DISCORD_HELP);
      return 0;
    case 'login':
      return runLogin(command.provider);
    case 'list-models':
      return runListModelsCommand(command.search, command.refresh);
    case 'list-conversations': {
      const live = await readLiveSessionActivity();
      stdout.write(`${listingText(await listNativeConversations(conversationsDirectory(), command.options, live))}\n`);
      return 0;
    }
    case 'interactive': {
      if (command.refused) throw refused(command.refused);
      const windowsTui =
        process.platform === 'win32' && stdin.isTTY && stdout.isTTY
          ? await import('./launch/windows-tui-supervisor.js')
          : undefined;
      const supervisedWorker = windowsTui?.isWindowsTuiWorker() === true;
      const entry = process.argv[1];
      if (windowsTui && !supervisedWorker && windowsTui.canSuperviseWindowsTui(entry)) {
        return windowsTui.superviseWindowsTui(entry, args);
      }
      const options = await resolveNativeResume(conversationsDirectory(), command.options);
      if (!(stdin.isTTY && stdout.isTTY)) {
        // A non-lite start from the home directory is refused with the warning first, as the current CLI does.
        if (
          shouldWarnOnHomeDirectoryStart({
            cwd: path.resolve(process.cwd()),
            homeDir: path.resolve(homedir()),
            isNonLiteStart: homeGuardApplies(options, false),
          })
        ) {
          stderr.write(`${HOME_DIRECTORY_START_WARNING.trimEnd()}\nCancelled.\n`);
          return 1;
        }
        // A resume opens its session before reporting the terminal refusal.
        if (options.goal === null && options.resumeId === null) {
          // Validate hidden compatibility flags even when a terminal is unavailable.
          const settings = createSettingsService({ env: buildEnvOverrides(), disableFilePersistence: true });
          chooseProfile(options, settings);
          stderr.write(`${INTERACTIVE_TERMINAL_REQUIRED}\n`);
          return 1;
        }
        // Preserve an admitted user goal through the native launcher before terminal refusal.
      }
      return runInteractive(options, command.prompt, supervisedWorker ? windowsTui!.sendWindowsRestart : undefined);
    }
    case 'headless':
      if (command.refused) throw refused(command.refused);
      return runHeadless(command.prompt, await resolveNativeResume(conversationsDirectory(), command.options));
    case 'serve':
      return runServe(command.args);
    case 'acp':
      return runAcp(command.args);
    case 'daemon':
      return (await import('./daemon/launch-daemon.js')).launchDirectDaemon(command.args);
    case 'control':
      if (!command.valid) {
        stderr.write(CONTROL_USAGE);
        return 1;
      }
      return launchDirect({ kind: 'control', argv: command.argv });
    case 'discord':
      // The bridge reports SIGINT/SIGTERM through process.exitCode, which the current CLI keeps as the exit status.
      await launchDirect({ kind: 'discord', argv: command.argv });
      return Number(process.exitCode ?? 0);
  }
}

// Exit explicitly, after stdio drains (a pipe loses queued writes on exit). Draining the event
// loop naturally would hand signals back to their default action, so a late signal could win.
void main(process.argv.slice(2)).then(
  (code) => exitAfterDrain(code),
  (error: unknown) => {
    return exitAfterDrain(error instanceof UsageError ? error.exitCode : 1, () => {
      stderr.write(error instanceof ResumeRefusal ? `${error.message}\n` : `error ${errorMessage(error)}\n`);
    });
  },
);
