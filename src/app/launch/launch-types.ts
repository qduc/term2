/** What `cli.ts` hands the direct application after parsing. No Session or engine authority crosses here. */
import type { DirectCommandConfiguration } from '../../session/commands/command-types.js';
import type { AcpArgs } from '../serve-args.js';
import type { ServeArgs } from '../../host/gateway/serve-args.js';
import type { DurableGoal } from '../../session/goals/goal.js';
import type { HeadlessIo } from '../../clients/headless/index.js';
import type { ProfileSelection } from '../tool-contract.js';
import type { DirectRestartPlan } from './launch-tui-restart.js';

/**
 * Built by `cli.ts`: logger, session context and settings with the chosen
 * profile, model and reasoning already applied with `{ persist: false }`. These
 * settings are read as the defaults for new sessions and are never handed to a
 * running session, because each session gets its own settings.
 */
export type DirectLaunchBase = {
  readonly conversationsDir: string;
  readonly selection: ProfileSelection;
  /** True only for an explicit profile flag, which overrides a resumed profile. */
  readonly profileExplicit?: boolean;
  /** Resolved explicit CLI model/effort only; applied durably after resume/fork, never saved globally. */
  readonly resumeConfiguration?: DirectCommandConfiguration;
};

/** Null port means none was given, so SSH config decides. An explicit 22 still wins over it. */
export type DirectSshRequest = {
  readonly target: string;
  readonly remoteDir: string | null;
  readonly port: number | null;
};

/** A headless run. Output modes live here because only the host client reads them. */
export type DirectHeadlessRequest = {
  readonly prompt: string;
  readonly conversationsDir: string;
  readonly selection: ProfileSelection;
  readonly io: HeadlessIo;
  readonly autoApprove?: boolean;
  /** Exact direct `conv_<uuid>`; absent starts a new session. */
  readonly resumeId?: string;
  /** True only for an explicit --profile/--lite, which overrides the resumed profile. */
  readonly profileExplicit?: boolean;
  /** Resolved explicit CLI model/effort only; applied durably after resume/fork, never saved globally. */
  readonly resumeConfiguration?: DirectCommandConfiguration;
  readonly output?: 'plain' | 'json';
  /** Reasoning deltas go to stderr, never stdout. */
  readonly showReasoning?: boolean;
  /** Drops non-error event lines from stderr. */
  readonly quiet?: boolean;
  readonly ssh?: DirectSshRequest;
  /** Lets `ssh` omit `remoteDir`. */
  readonly lite?: boolean;
  /** With `resumeId`: continue on a new copy and leave that session as it is. */
  readonly fork?: boolean;
  /** Written to the session before the prompt runs. */
  readonly goal?: DurableGoal;
};

/** `context_paused`, `blocked` and `budget_paused` are the stops that exit 2. */
export type DirectHeadlessResult = {
  readonly kind: 'completed' | 'cancelled' | 'failed' | 'context_paused' | 'blocked' | 'budget_paused';
};
export type DirectHeadlessHandle = {
  readonly result: Promise<DirectHeadlessResult>;
  /** The result once the run's durable terminal decided it, while the run still settles and closes; else undefined. */
  decided(): DirectHeadlessResult | undefined;
  turnActive(): boolean;
  cancel(): void;
};

export type DirectControlSocketRequest = {
  /** Already checked with `isControlSocketName`; defaults to the pid in `cli.ts`. */
  readonly name: string;
  readonly discordInput: boolean;
};

export type DirectLaunchRequest =
  | (DirectLaunchBase & {
      readonly kind: 'interactive';
      readonly initialPrompt?: string;
      /** Exact direct `conv_<uuid>`; absent starts a new session. */
      readonly resumeId?: string;
      /** Selects the home-directory confirmation, as the current CLI does. */
      readonly lite: boolean;
      readonly controlSocket?: DirectControlSocketRequest;
      readonly ssh?: DirectSshRequest;
      /** With `resumeId`: continue on a new copy and leave that session as it is. */
      readonly fork?: boolean;
      /** Written to the session before the UI opens. */
      readonly goal?: DurableGoal;
      /** Captures a Windows handoff only after the old application's teardown and writer check. */
      readonly stageWindowsRestart?: (plan: DirectRestartPlan) => void;
    })
  | (DirectLaunchBase & { readonly kind: 'acp'; readonly args: AcpArgs })
  | (DirectLaunchBase & { readonly kind: 'serve'; readonly args: ServeArgs })
  | { readonly kind: 'control'; readonly argv: readonly string[] }
  | { readonly kind: 'discord'; readonly argv: readonly string[] };
