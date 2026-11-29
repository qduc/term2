import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { WireSnapshot } from '../../protocol/wire.js';
import { ackedCommandCount } from './commands.js';

let lastIdle: boolean | null = null;
let generation = 0;
let lastComposerValue: string | null = null;
let composerRevision = 0;
let approvalRevision = 0;
let confirmationRevision = 0;
let lastPublishedState = '';

/**
 * Publish opt-in native composer acknowledgments in the harness's idle/composer file format.
 *
 * A new idle generation is published on each render edge into idle, and also when `turnsSettled` (a count of
 * turns seen ending on the wire) advanced while the composer is idle now: a daemon turn can start and end in
 * one batched burst, so its busy state is never rendered and there is no edge to publish on. Both paths
 * require `active && !processing` in the rendered state, so idle is never published during a turn.
 */
export function useHarnessInput(
  active: boolean,
  processing: boolean,
  value: string,
  mounted = true,
  client: { readonly turnsSettled: number; readonly seq: number; readonly settled: boolean } = {
    turnsSettled: 0,
    seq: 0,
    settled: false,
  },
): void {
  const { turnsSettled } = client;
  const applied = { seq: client.seq, settled: client.settled, acked: ackedCommandCount() };
  const seenSettled = useRef(turnsSettled);
  useEffect(() => {
    const path = process.env['TERM2_HARNESS_IDLE_PATH'];
    if (!path) return;

    // Legacy's input box holds its value whenever it is drawn; a draft restored into a hidden composer
    // (a rewind before its frame) is published when the composer mounts and can take keys.
    if (mounted) {
      publishComposer(path, value);
    }

    const idle = active && !processing;
    const settledSinceLast = turnsSettled !== seenSettled.current;
    seenSettled.current = turnsSettled;
    const edge = idle !== lastIdle;
    lastIdle = idle;
    const bump = idle && (edge || settledSinceLast);
    if (bump) generation += 1;
    // Line 1 is the idle generation (what `readHarnessIdleGeneration` parses); line 2 is the applied seq, the settled flag
    // and the count of this client's own acknowledged commands. A change to either rewrites the file; only an idle edge advances the generation.
    const state = JSON.stringify(applied);
    if (!bump && state === lastPublishedState) return;
    lastPublishedState = state;
    writeAtomically(path, `${generation}\n${state ? `${state}\n` : ''}`);
  }, [active, processing, value, mounted, turnsSettled, applied.seq, applied.settled, applied.acked]);
}

/** Legacy ApprovalPrompt's opt-in signal: published after the prompt's input handler is in place. */
export function publishHarnessApprovalReady(callId: string): void {
  const path = process.env['TERM2_HARNESS_IDLE_PATH'];
  if (!path) return;
  approvalRevision += 1;
  writeAtomically(`${path}.approval`, `${JSON.stringify({ revision: approvalRevision, callId })}\n`);
}

/**
 * Opt-in signal after an automatic approval review has settled. The returned observer takes every
 * state the client folds (not what React renders: a daemon can deliver a review's start and the open it
 * ends with in one burst, so the reviewing prompt is never drawn) and publishes once for each request
 * that was under review in one state and is not in a later one.
 */
const underReview = new Set<string>();

/**
 * `underReview` is module state, not per component: the hook's `useMemo` state is lost on a remount,
 * and a review that was under way then never fired its signal. One TUI process holds one session.
 */
function createReviewSettledObserver(): (reviewing: readonly { readonly requestId: string }[] | undefined) => void {
  return (reviewing) => {
    const now = new Set((reviewing ?? []).map((item) => item.requestId));
    for (const requestId of underReview)
      if (!now.has(requestId)) {
        underReview.delete(requestId);
        const path = process.env['TERM2_HARNESS_IDLE_PATH'];
        if (path) writeAtomically(`${path}.approval-review`, `${JSON.stringify({ requestId })}\n`);
      }
    for (const requestId of now) underReview.add(requestId);
  };
}

/**
 * Opt-in signal for a held-send confirmation that reads its own keys: published after
 * that prompt's input handler is in place. Ink draws the prompt at commit but subscribes
 * `useInput` in a passive effect, so a key sent on sight of the prompt can be dropped.
 */
export function publishHarnessConfirmationReady(kind: string): void {
  const path = process.env['TERM2_HARNESS_IDLE_PATH'];
  if (!path) return;
  confirmationRevision += 1;
  writeAtomically(`${path}.confirmation`, `${JSON.stringify({ revision: confirmationRevision, kind })}\n`);
}

/**
 * Remove the previous process image's acknowledgement files before this one publishes anything. The counters
 * above are module state, so `/restart` (exec in the same PID and PTY) starts them at zero, while the files still
 * hold the old image's revisions until the new one first publishes. A harness reading in that window took a stale
 * generation as its `after` token and then waited for a number the new image would not reach for several idles.
 * Called once per process, before the first render.
 */
export function resetHarnessInputFiles(): void {
  const path = process.env['TERM2_HARNESS_IDLE_PATH'];
  if (!path) return;
  for (const file of [path, `${path}.composer`, `${path}.approval`, `${path}.approval-review`, `${path}.confirmation`])
    rmSync(file, { force: true });
}

function publishComposer(path: string, value: string): void {
  if (value === lastComposerValue) return;
  lastComposerValue = value;
  composerRevision += 1;
  writeAtomically(`${path}.composer`, `${JSON.stringify({ revision: composerRevision, value })}\n`);
}

function writeAtomically(path: string, payload: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, payload);
  renameSync(tmp, path);
}

/** `onSnapshot` extended to publish the review-settled signal from every folded state. */
export function useReviewSettledSignal(onSnapshot?: (state: WireSnapshot) => void): (state: WireSnapshot) => void {
  const observe = useMemo(() => createReviewSettledObserver(), []);
  return useCallback(
    (state: WireSnapshot) => {
      observe(state.reviewingApprovals);
      onSnapshot?.(state);
    },
    [observe, onSnapshot],
  );
}
