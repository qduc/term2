// Screenshot capture for the web UI token system (docs/plans/web-client/web-ui-token-system.md,
// section 4.7). Extends the browser flows' config but matches `*.capture.ts`, so the CI
// `*.flow.ts` lane never runs it; run it by hand after a build:
//
//   pnpm build && node scripts/build-web.mjs && \
//     npx playwright test --config tests/web-client/browser/ui-snapshots.config.ts --trace off
//
// Output: $TERM2_UI_SNAPSHOTS_OUT, default `.handoff/web-ui-system/shots/<git short sha>/`,
// as `NN-name-light.png` / `NN-name-dark.png` at 1280x900. Screenshots are evidence a person
// compares by eye (before/after in each migration PR); nothing asserts on pixels.
import baseConfig from './playwright.config.js';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  ...baseConfig,
  testMatch: '*.capture.ts',
  // One pass drives one app through every scene in order; parallelism would interleave scenes.
  fullyParallel: false,
  workers: 1,
  timeout: 300_000,
});
