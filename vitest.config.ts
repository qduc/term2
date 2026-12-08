// Must stay first: hides the developer's home and secrets from the run.
import './tests/helpers/isolate-test-env.js';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.{test,spec}.{ts,tsx}', 'scripts/**/*.test.ts', 'docs/**/*.test.ts'],
    // During the evidence-driven development experiment the only committed
    // files in this tier are the static repository guards listed in
    // scripts/check-no-unit-tests.mjs; the unit suite was removed (tag
    // `unit-suite-baseline` keeps it). This config also runs the temporary,
    // uncommitted tests agents write while verifying a change.
    // See docs/experiments/evidence-driven-development/README.md.
    //
    // The other tiers own their commands: `pnpm test:e2e`
    // (vitest.e2e.config.ts), `pnpm test:integration`
    // (vitest.integration.config.ts), and `pnpm test:provider-black-box`
    // (vitest.provider-black-box.config.ts).
    exclude: ['**/node_modules/**', '**/*.e2e.*', '**/*.integration.*', 'scripts/provider-black-box/**'],
    environment: 'node',
    globals: false,
    globalSetup: ['./tests/helpers/vitest-cache-global-setup.ts'],
    setupFiles: ['./tests/helpers/vitest-network-guard.ts', './tests/helpers/vitest-cache-isolation.ts'],
    restoreMocks: true,
    testTimeout: 10_000,
    hookTimeout: 10_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
