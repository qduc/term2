// Must stay first: hides the developer's home and secrets from the run.
import './tests/helpers/isolate-test-env.js';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['scripts/provider-black-box/**/*.test.ts', 'scripts/provider-black-box/**/*.blackbox.ts'],
    environment: 'node',
    globalSetup: ['./scripts/provider-black-box/global-setup.ts'],
    setupFiles: ['./tests/helpers/cli-compile-cache-setup.ts', './tests/helpers/workspace-process-sweep.ts'],
    // Stateful PTY scenarios launch built CLI process trees. GitHub-hosted
    // runners otherwise schedule enough files together to starve an idle CLI
    // before its fake-provider request reaches the harness. Keep local runs
    // unconstrained, but bound CI contention instead of extending deadlines.
    maxWorkers: process.env.CI ? 2 : undefined,
    // A scenario drives several PTY turns through the shipped CLI; on shared
    // CI runners a single multi-turn lifecycle can outgrow vitest's default
    // ceiling long before any individual harness wait does.
    testTimeout: 90_000,
    hookTimeout: 30_000,
  },
});
