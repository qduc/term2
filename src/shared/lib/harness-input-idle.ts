import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { InputOwner } from './input-owner.js';

/** Opt-in path. Unset outside isolated harness children. */
export const HARNESS_IDLE_ENV = 'TERM2_HARNESS_IDLE_PATH';

type PublishedPhase = 'idle' | 'busy';

let lastPhase: PublishedPhase | null = null;
let generation = 0;
let lastComposerValue: string | null = null;
let composerRevision = 0;
let approvalRevision = 0;

export type HarnessInputState = {
  readonly owner: InputOwner['kind'];
  readonly processing: boolean;
  readonly inputValue?: string;
};

export type HarnessComposerState = {
  readonly revision: number;
  readonly value: string;
};

/** Publish only on a transition into composer-owned idle. File holds the generation. */
export function publishHarnessInputState(state: HarnessInputState): void {
  const path = process.env[HARNESS_IDLE_ENV];
  if (!path) return;

  if (state.inputValue !== undefined && state.inputValue !== lastComposerValue) {
    lastComposerValue = state.inputValue;
    composerRevision += 1;
    writeAtomically(
      composerStatePath(path),
      `${JSON.stringify({ revision: composerRevision, value: state.inputValue })}\n`,
    );
  }

  const idle = state.owner === 'input' && !state.processing;
  const next: PublishedPhase = idle ? 'idle' : 'busy';
  if (next === lastPhase) return;
  lastPhase = next;
  if (!idle) return;

  generation += 1;
  writeAtomically(path, `${generation}\n`);
}

export function readHarnessComposerState(path: string): HarnessComposerState | null {
  const statePath = composerStatePath(path);
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<HarnessComposerState>;
    if (!Number.isInteger(parsed.revision) || (parsed.revision ?? 0) < 1 || typeof parsed.value !== 'string') {
      return null;
    }
    return { revision: parsed.revision!, value: parsed.value };
  } catch {
    return null;
  }
}

export function readHarnessIdleGeneration(path: string): number {
  if (!existsSync(path)) return 0;
  const parsed = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * What the TUI published about the session state it has applied: the last accepted seq and whether the session
 * was idle with its queue settled there. Line 2 of the idle file; line 1 stays the idle generation.
 */
export type HarnessAppliedState = {
  readonly queueRevision?: number;
  readonly rolloverId?: string;
  readonly rolloverOutcome?: string;
  readonly seq: number;
  readonly settled: boolean;
  readonly acked: number;
  /** Submitted lines whose effects were over (composer idle, session quiet) when an idle generation was published. */
  readonly handled: number;
};

export function readHarnessApplied(path: string): HarnessAppliedState | null {
  try {
    const line = readFileSync(path, 'utf8').split('\n')[1];
    if (!line) return null;
    const parsed = JSON.parse(line) as Partial<HarnessAppliedState>;
    return Number.isInteger(parsed.seq) && typeof parsed.settled === 'boolean'
      ? {
          seq: parsed.seq!,
          settled: parsed.settled,
          acked: Number.isInteger(parsed.acked) ? parsed.acked! : 0,
          handled: Number.isInteger(parsed.handled) ? parsed.handled! : 0,
          ...(Number.isInteger(parsed.queueRevision) ? { queueRevision: parsed.queueRevision } : {}),
          ...(typeof parsed.rolloverId === 'string' ? { rolloverId: parsed.rolloverId } : {}),
          ...(typeof parsed.rolloverOutcome === 'string' ? { rolloverOutcome: parsed.rolloverOutcome } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/** Last applied seq the child published; 0 before it publishes one. */
export function readHarnessSeq(path: string): number {
  return readHarnessApplied(path)?.seq ?? 0;
}

export async function waitForHarnessIdleGeneration(
  path: string,
  options: { after?: number; timeoutMs?: number } = {},
): Promise<number> {
  const after = options.after ?? 0;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const current = readHarnessIdleGeneration(path);
    if (current > after) return current;
    await delay(20);
  }
  throw new Error(
    `Timed out waiting for harness idle generation > ${after} at ${path} after ${timeoutMs}ms; got ${readHarnessIdleGeneration(
      path,
    )}.`,
  );
}

/** How many of its own commands the TUI has seen acknowledged (accepted batch applied); 0 before it publishes. */
export function readHarnessAcked(path: string): number {
  return readHarnessApplied(path)?.acked ?? 0;
}

export async function waitForHarnessComposerValue(
  path: string,
  value: string,
  options: { afterRevision?: number; timeoutMs?: number } = {},
): Promise<HarnessComposerState> {
  const afterRevision = options.afterRevision ?? 0;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const current = readHarnessComposerState(path);
    if (current && current.revision > afterRevision && current.value === value) return current;
    await delay(20);
  }
  const current = readHarnessComposerState(path);
  throw new Error(
    `Timed out waiting for composer value acknowledgement after revision ${afterRevision} at ${composerStatePath(
      path,
    )} after ${timeoutMs}ms; got revision ${current?.revision ?? 0}.`,
  );
}

export function resetHarnessInputIdleForTests(): void {
  lastPhase = null;
  generation = 0;
  lastComposerValue = null;
  composerRevision = 0;
  approvalRevision = 0;
}

function composerStatePath(idlePath: string): string {
  return `${idlePath}.composer`;
}

function writeAtomically(path: string, payload: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, payload);
  renameSync(tmp, path);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Test-only: published after the approval prompt's input subscription effect. */
export function publishHarnessApprovalReady(callId: string): void {
  const path = process.env[HARNESS_IDLE_ENV];
  if (!path) return;
  approvalRevision += 1;
  writeAtomically(`${path}.approval`, `${JSON.stringify({ revision: approvalRevision, callId })}\n`);
}

export function readHarnessApprovalReady(path: string): { revision: number; callId: string } | null {
  try {
    const state = JSON.parse(readFileSync(`${path}.approval`, 'utf8'));
    return Number.isInteger(state.revision) && state.revision > 0 && typeof state.callId === 'string' ? state : null;
  } catch {
    return null;
  }
}
