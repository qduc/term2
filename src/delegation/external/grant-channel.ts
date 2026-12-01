/**
 * Live network grants for one contained run (docs/plans/subagents/acp-external-agents.md §4.3 "Network grants"):
 * each grant rewrites the run's whole policy on srt's control channel, so one entry srt refuses would make it drop
 * that line and every later one that repeats it, while Term2 told the agent access was granted.
 *
 * So a grant is checked first with srt's own schema (`SandboxRuntimeConfigSchema`, the check its control-fd reader
 * applies to each line) and refused here if the recomposed policy would fail it; and a grant counts only once srt has
 * applied it: under `-d` it logs `[SandboxDebug] Config updated from control fd: …` for a line it took and
 * `Invalid config on control fd <n>: ignored, …` for one it dropped. Grants are written one at a time, so each answer
 * belongs to the line before it. The agent's stderr shares the stream, so it could forge either answer; a forged
 * answer only misleads the agent about its own access, since the policy itself is what srt holds.
 *
 * Guard (guard-design): srt answers within milliseconds of reading a line; a grant with no answer within
 * ACK_TIMEOUT_MS is reported as not applied (the run is likely gone), and it leaves the list of applied grants as it
 * was, so the next line written drops it again.
 *
 * srt's package is loaded when a run opens its channel, not at import: every CLI launch reaches this module, and
 * loading the package there cost each launch ~90 ms (`--version` 0.23 s -> 0.17 s). Bench row R11 checks it.
 */
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { controlLine } from './containment.js';

const APPLIED = '[SandboxDebug] Config updated from control fd';
const REJECTED = /^Invalid config on control fd \d+: ignored/;
const ACK_TIMEOUT_MS = 5_000;

export type GrantChannel = {
  /** Whether srt's schema accepts `pattern` beside the grants applied so far. */
  accepts(pattern: string): boolean;
  /** Resolves true once srt has applied the grant; false if refused here, dropped by srt or unanswered. */
  grant(patterns: readonly string[]): Promise<boolean>;
  /** One line of the run's stderr, where srt answers. */
  observe(line: string): void;
  /** Settles a pending grant as not applied. */
  close(): void;
};

export async function createGrantChannel(options: {
  /** Entries already in the launch policy. */
  readonly granted: readonly string[];
  /** The run's whole policy with `granted` as its granted domains. */
  readonly policy: (granted: readonly string[]) => SandboxRuntimeConfig;
  readonly write: (line: string) => void;
}): Promise<GrantChannel> {
  const { SandboxRuntimeConfigSchema } = await import('@anthropic-ai/sandbox-runtime');
  let granted = [...options.granted];
  let queue: Promise<unknown> = Promise.resolve();
  let answer: ((applied: boolean) => void) | undefined;
  const valid = (entries: readonly string[]) => SandboxRuntimeConfigSchema.safeParse(options.policy(entries)).success;
  const apply = async (patterns: readonly string[]): Promise<boolean> => {
    const added = patterns.filter((pattern) => !granted.includes(pattern));
    if (!added.length) return true;
    const candidate = [...granted, ...added];
    if (!valid(candidate)) return false;
    const applied = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => answer?.(false), ACK_TIMEOUT_MS);
      answer = (value) => {
        clearTimeout(timer);
        answer = undefined;
        resolve(value);
      };
      try {
        options.write(controlLine(options.policy(candidate)));
      } catch {
        answer(false);
      }
    });
    if (applied) granted = candidate;
    return applied;
  };
  return {
    accepts: (pattern) => granted.includes(pattern) || valid([...granted, pattern]),
    grant(patterns) {
      const result = queue.then(() => apply(patterns));
      queue = result.catch(() => undefined);
      return result;
    },
    observe(line) {
      if (line.startsWith(APPLIED)) answer?.(true);
      else if (REJECTED.test(line)) answer?.(false);
    },
    close: () => answer?.(false),
  };
}
