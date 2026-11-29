import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  readHarnessComposerState,
  readHarnessApplied,
  readHarnessIdleGeneration,
  readHarnessSeq,
  type HarnessComposerState,
} from '../../src/shared/lib/harness-input-idle.js';

/**
 * Fail-fast evidence for the slow test tiers' waits.
 *
 * A wait with a generous timeout costs nothing when the test passes, but when the expected
 * output can no longer arrive it used to sit out its whole 30–60 s budget. Each wait here
 * still keeps its timeout for slow legitimate work; it only rejects early on evidence that
 * the outcome it waits for cannot come any more:
 *
 * - the process that would produce it exited;
 * - the process rendered a default fatal marker ({@link DEFAULT_FATAL_MARKERS}): text never
 *   part of a passing run;
 * - the process rendered text the caller named in `failOn`: an outcome that excludes the one
 *   awaited (a different result line, a refusal).
 *
 * The rejection names what matched and shows the output tail, so a fast failure is at least
 * as debuggable as the timeout it replaces.
 */

export type FailOn = string | RegExp;

export type FailFastOptions = {
  timeoutMs?: number;
  /** Text that rules out the awaited outcome. Scanned in output that arrived after the wait began. */
  failOn?: FailOn | readonly FailOn[];
  /** Visible-output offset from which `failOn` is scanned; defaults to the length when the wait began. */
  failOnSince?: number;
};

/**
 * Rendered text that no passing run in the e2e, integration or provider tiers contains.
 *
 * Each entry was observed in real failing output, and adding one needs the same proof: run
 * the in-process e2e and integration tiers (and the provider tier if its harness reads it) and
 * show the pass/fail set is unchanged. A marker that a test legitimately expects belongs in that
 * test's `failOn` inverse, not here.
 */
export type FatalMarker = {
  readonly pattern: RegExp;
  readonly why: string;
  /** Only for children this holds for; unconditional when absent. */
  readonly when?: (source: FailFastSource) => boolean;
};

export const DEFAULT_FATAL_MARKERS: readonly FatalMarker[] = [
  {
    // receiptNotice() in src/clients/tui/commands.ts. Observed under TERM2_DAEMON_MODE=1 in
    // compact-receipts, compact-summary-retries and help-reachability e2e and the provider
    // retry cases: "Command <id> uncertain: unavailable: ... Outcome may be unknown". An
    // uncertain receipt is the TUI saying it cannot tell what happened; no test asserts one.
    pattern: /Command [0-9a-f-]{8,} uncertain: /,
    why: 'a slash command finished with an uncertain receipt',
  },
  {
    // ProviderSelectionMenu / ModelSelectionMenu ("Not logged in on this host · Run `term2
    // --codex-login`") and codex-token-manager.ts ("Not logged in to Codex."). Observed under
    // TERM2_DAEMON_MODE=1 when the daemon did not receive CODEX_HOME: codex-quota.e2e and
    // thinking-status.e2e opened the provider menu instead of an idle composer, and the provider
    // tier's Codex cases reported the error. Only fatal when the test wrote a Codex login
    // (CODEX_HOME/auth.json) for this child: then no Codex turn can happen.
    pattern: /Not logged in on this host[ .·]+Run `term2 --codex-login`|Not logged in to Codex\./,
    why: 'the child did not see the Codex login the test wrote',
    when: (source) => Boolean(source.codexHome && existsSync(join(source.codexHome, 'auth.json'))),
  },
];

export type ProcessExit = { exitCode: number | null; signal?: string | null };

/** A live child whose output and exit the fail-fast checks can read. */
export type FailFastSource = {
  readonly label: string;
  /** TERM2_HARNESS_IDLE_PATH the child publishes, for path-based harness waits. */
  readonly idlePath?: string;
  /** CODEX_HOME the child was given, for the Codex-login marker. */
  readonly codexHome?: string;
  visibleOutput(): string;
  exit(): ProcessExit | null;
};

type TrackedSource = {
  source: FailFastSource;
  scannedTo: number;
  doom: { reason: string; at: number } | null;
};

const MARKER_OVERLAP = 400;
const tracked = new Map<FailFastSource, TrackedSource>();
const byIdlePath = new Map<string, FailFastSource[]>();

/** Track a child for path-based waits and default-marker scanning. Returns the untrack function. */
export function registerFailFastSource(source: FailFastSource): () => void {
  tracked.set(source, { source, scannedTo: 0, doom: null });
  if (source.idlePath) {
    const list = byIdlePath.get(source.idlePath) ?? [];
    list.push(source);
    byIdlePath.set(source.idlePath, list);
  }
  return () => {
    tracked.delete(source);
    if (!source.idlePath) return;
    const list = byIdlePath.get(source.idlePath)?.filter((entry) => entry !== source) ?? [];
    if (list.length === 0) byIdlePath.delete(source.idlePath);
    else byIdlePath.set(source.idlePath, list);
  };
}

/** Forget every tracked child: run after each test so finished sessions' output can be collected. */
export function forgetFailFastSources(): void {
  tracked.clear();
  byIdlePath.clear();
}

/** Scan output that arrived since the last call for a default fatal marker; sticky once found. */
function defaultMarkerDoom(source: FailFastSource): string | null {
  let state = tracked.get(source);
  if (!state) {
    state = { source, scannedTo: 0, doom: null };
    tracked.set(source, state);
  }
  if (state.doom) return state.doom.reason;
  if (process.env.TERM2_FAIL_FAST === '0') return null;
  const visible = source.visibleOutput();
  if (visible.length === state.scannedTo) return null;
  const from = Math.max(0, state.scannedTo - MARKER_OVERLAP);
  const fresh = visible.slice(from);
  state.scannedTo = visible.length;
  for (const marker of DEFAULT_FATAL_MARKERS) {
    if (marker.when && !marker.when(source)) continue;
    const match = marker.pattern.exec(fresh);
    if (match) {
      state.doom = {
        reason: `${marker.why}: matched ${JSON.stringify(lineAround(fresh, match.index))}`,
        at: Date.now(),
      };
      return state.doom.reason;
    }
  }
  return null;
}

function normaliseFailOn(failOn: FailFastOptions['failOn']): readonly FailOn[] {
  if (failOn === undefined) return [];
  return Array.isArray(failOn) ? failOn : [failOn as FailOn];
}

/** `failOn` match in output after `since`, or null. */
function failOnMatch(visible: string, since: number, failOn: readonly FailOn[]): string | null {
  if (failOn.length === 0 || process.env.TERM2_FAIL_FAST === '0') return null;
  const fresh = visible.slice(since);
  for (const pattern of failOn) {
    const index = typeof pattern === 'string' ? fresh.indexOf(pattern) : fresh.search(pattern);
    if (index >= 0) return `failOn ${String(pattern)} matched ${JSON.stringify(lineAround(fresh, index))}`;
  }
  return null;
}

/**
 * Evidence that a wait on `source` cannot succeed any more, or null.
 *
 * Callers check their own success condition first and once more after this returns evidence
 * of exit, because a child can write its last output (or harness file) and exit between two
 * polls.
 */
export function failFastEvidence(
  source: FailFastSource,
  options: { since: number; failOn: readonly FailOn[] },
): { kind: 'exit' | 'marker' | 'failOn'; reason: string } | null {
  const visible = source.visibleOutput();
  const named = failOnMatch(visible, options.since, options.failOn);
  if (named) return { kind: 'failOn', reason: named };
  const doom = defaultMarkerDoom(source);
  if (doom) return { kind: 'marker', reason: doom };
  const exit = source.exit();
  if (exit)
    return { kind: 'exit', reason: `the process exited (code=${exit.exitCode} signal=${exit.signal ?? 'none'})` };
  return null;
}

export function waitOptions(options: number | FailFastOptions | undefined, defaultTimeoutMs: number) {
  const resolved = typeof options === 'number' ? { timeoutMs: options } : options ?? {};
  return {
    timeoutMs: resolved.timeoutMs ?? defaultTimeoutMs,
    failOn: normaliseFailOn(resolved.failOn),
    failOnSince: resolved.failOnSince,
  };
}

/** Bounded tail of a child's visible output for wait failure messages. */
export function tailOf(text: string, max = 1_200): string {
  const stripped = stripVTControlCharacters(text).trimEnd();
  return stripped.length > max ? `…${stripped.slice(-max)}` : stripped;
}

/** Build and log a fail-fast rejection: what was awaited, why it cannot come, and the tail. */
export function failFastError(
  what: string,
  evidence: { kind: string; reason: string },
  source: FailFastSource,
  startedAt: number,
): Error {
  const waitedMs = Date.now() - startedAt;
  recordFailFast({ what, kind: evidence.kind, reason: evidence.reason, waitedMs, label: source.label });
  return new Error(
    `Fail-fast: stopped waiting for ${what} after ${waitedMs}ms: ${evidence.reason}.\n` +
      `${source.label} visible output (tail):\n${tailOf(source.visibleOutput())}`,
  );
}

/** Append one JSON line per fail-fast rejection to TERM2_FAIL_FAST_LOG, for timing evidence. */
function recordFailFast(entry: Record<string, unknown>): void {
  const path = process.env.TERM2_FAIL_FAST_LOG;
  if (!path) return;
  // Vitest's expect state, read without importing vitest: standalone fixture processes import
  // these helpers too.
  const matchers = (globalThis as Record<symbol, { state?: { currentTestName?: string } } | undefined>)[
    Symbol.for('$$jest-matchers-object')
  ];
  const test = matchers?.state?.currentTestName;
  try {
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), test, ...entry })}\n`);
  } catch {
    // Evidence logging must never change a test's outcome.
  }
}

function lineAround(text: string, index: number): string {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text
    .slice(start, end < 0 ? undefined : end)
    .trim()
    .slice(0, 240);
}

function sourceForIdlePath(path: string): FailFastSource | undefined {
  const list = byIdlePath.get(path);
  return list?.[list.length - 1];
}

async function pollHarness<T>(
  path: string,
  what: string,
  read: () => T | null,
  options: { timeoutMs: number; failOn: readonly FailOn[] },
  timeoutMessage: () => string,
): Promise<T> {
  const startedAt = Date.now();
  const source = sourceForIdlePath(path);
  const since = source?.visibleOutput().length ?? 0;
  while (Date.now() - startedAt < options.timeoutMs) {
    const value = read();
    if (value !== null) return value;
    if (source) {
      const evidence = failFastEvidence(source, { since, failOn: options.failOn });
      if (evidence) {
        // The child can publish and exit between the read above and the exit check.
        const late = read();
        if (late !== null) return late;
        throw failFastError(what, evidence, source, startedAt);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `${timeoutMessage()}${source ? `\n${source.label} visible output (tail):\n${tailOf(source.visibleOutput())}` : ''}`,
  );
}

/**
 * `waitForHarnessIdleGeneration` from `src/shared/lib/harness-input-idle.ts`, failing fast when
 * the child that publishes `path` exits or renders fatal output. A path no tracked child
 * publishes behaves exactly like the original.
 */
export async function waitForHarnessIdleGeneration(
  path: string,
  options: { after?: number; timeoutMs?: number; failOn?: FailOn | readonly FailOn[] } = {},
): Promise<number> {
  const after = options.after ?? 0;
  const resolved = waitOptions(options, 15_000);
  return pollHarness(
    path,
    `harness idle generation > ${after} at ${path}`,
    () => {
      const current = readHarnessIdleGeneration(path);
      return current > after ? current : null;
    },
    resolved,
    () =>
      `Timed out waiting for harness idle generation > ${after} at ${path} after ${
        resolved.timeoutMs
      }ms; got ${readHarnessIdleGeneration(path)}.`,
  );
}

/**
 * Type one line into the TUI, submit it, and return once its effects are over: the TUI counted it as handled,
 * which it does only when the composer owns input again and the session is quiet (no turn, no queued work, no
 * undelivered background notice). Returns the idle generation published with it. Not for a line whose effects
 * wait on the person (an approval prompt, a menu it opens) or that replaces the process (`/restart`).
 */
export async function sendLine(
  session: { write(data: string): unknown },
  path: string,
  text: string,
  options: { timeoutMs?: number; failOn?: FailOn | readonly FailOn[] } = {},
): Promise<number> {
  const resolved = waitOptions(options, 30_000);
  const handled = readHarnessApplied(path)?.handled ?? 0;
  const revision = readHarnessComposerState(path)?.revision ?? 0;
  await session.write(text);
  await waitForHarnessComposerValue(path, text, { ...options, afterRevision: revision });
  await session.write('\r');
  return pollHarness(
    path,
    `harness handled > ${handled} at ${path}`,
    () => ((readHarnessApplied(path)?.handled ?? 0) > handled ? readHarnessIdleGeneration(path) : null),
    resolved,
    () =>
      `Timed out waiting for the TUI to finish ${JSON.stringify(text)} (handled > ${handled}) at ${path} after ${
        resolved.timeoutMs
      }ms; got ${JSON.stringify(readHarnessApplied(path))}.`,
  );
}

/** `waitForHarnessSeq` with the same fail-fast evidence as {@link waitForHarnessIdleGeneration}. */
export async function waitForHarnessSeq(
  path: string,
  n: number,
  options: { timeoutMs?: number; failOn?: FailOn | readonly FailOn[] } = {},
): Promise<number> {
  const resolved = waitOptions(options, 15_000);
  return pollHarness(
    path,
    `harness applied seq >= ${n} at ${path}`,
    () => {
      const seq = readHarnessSeq(path);
      return seq >= n ? seq : null;
    },
    resolved,
    () =>
      `Timed out waiting for harness seq >= ${n} at ${path} after ${resolved.timeoutMs}ms; got ${readHarnessSeq(
        path,
      )}.`,
  );
}

/** `waitForHarnessSettled` with the same fail-fast evidence as {@link waitForHarnessIdleGeneration}. */
export async function waitForHarnessSettled(
  path: string,
  options: { atLeastSeq?: number; timeoutMs?: number; failOn?: FailOn | readonly FailOn[] } = {},
): Promise<number> {
  const floor = options.atLeastSeq ?? 0;
  const resolved = waitOptions(options, 15_000);
  return pollHarness(
    path,
    `harness settled at seq >= ${floor} at ${path}`,
    () => {
      const applied = readHarnessApplied(path);
      return applied?.settled && applied.seq >= floor ? applied.seq : null;
    },
    resolved,
    () =>
      `Timed out waiting for harness settled at seq >= ${floor} at ${path} after ${
        resolved.timeoutMs
      }ms; got ${JSON.stringify(readHarnessApplied(path))}.`,
  );
}

/** `waitForHarnessComposerValue` with the same fail-fast evidence as {@link waitForHarnessIdleGeneration}. */
export async function waitForHarnessComposerValue(
  path: string,
  value: string,
  options: { afterRevision?: number; timeoutMs?: number; failOn?: FailOn | readonly FailOn[] } = {},
): Promise<HarnessComposerState> {
  const afterRevision = options.afterRevision ?? 0;
  const resolved = waitOptions(options, 15_000);
  return pollHarness(
    path,
    `composer value ${JSON.stringify(value)} after revision ${afterRevision} at ${path}.composer`,
    () => {
      const current = readHarnessComposerState(path);
      return current && current.revision > afterRevision && current.value === value ? current : null;
    },
    resolved,
    () =>
      `Timed out waiting for composer value acknowledgement after revision ${afterRevision} at ${path}.composer after ${
        resolved.timeoutMs
      }ms; got ${JSON.stringify(readHarnessComposerState(path))}.`,
  );
}

/**
 * `failOn` for a result line whose wording is known but whose value differs: matches `prefix`
 * followed by anything but `expected`, e.g. `otherResult('Set model to ', 'mock-beta (mockprov)')`
 * fails a wait for "Set model to mock-beta (mockprov)" at once when the TUI confirms another
 * model instead. Only use it where one action prints one such line.
 */
export function otherResult(prefix: string, expected: string): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escape(prefix)}(?!${escape(expected)})\\S`);
}
