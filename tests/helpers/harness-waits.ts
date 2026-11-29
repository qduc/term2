/**
 * The harness input-idle channel for tests: everything `src/shared/lib/harness-input-idle.ts`
 * exports, with its waits replaced by fail-fast versions (`fail-fast.ts`). Import from here
 * in the slow tiers so a wait on a child that exited or rendered a fatal marker stops at once
 * instead of sitting out its timeout.
 */
export * from '../../src/shared/lib/harness-input-idle.js';
export {
  sendLine,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
  waitForHarnessSeq,
  waitForHarnessSettled,
} from './fail-fast.js';
