// Must stay first: hides the developer's home and secrets from the run.
import './tests/helpers/isolate-test-env.js';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { defineConfig, type UserConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import guards from './vitest.config.js';
import integration from './vitest.integration.config.js';
import e2e from './vitest.e2e.config.js';
import provider from './vitest.provider-black-box.config.js';

const configs: Record<string, UserConfig> = { guards, integration, e2e, provider };
const plan: { tier: string; files: string[] }[] = JSON.parse(process.env.TERM2_CI_PLAN!);

// Project values override the root one, so set each queue's worker count explicitly.
const maxWorkers = Number(process.env.TERM2_CI_MAX_WORKERS);
if (!Number.isInteger(maxWorkers) || maxWorkers < 1) throw new Error('Expected a positive CI worker count');

// Use the same known file weights for balancing shards and ordering their workers.
// Let Vitest prioritize new files among themselves before the known queue.
const durations: Record<string, Record<string, number>> = JSON.parse(
  readFileSync(new URL('./scripts/ci-test-durations.json', import.meta.url), 'utf8'),
);
class LongestFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const duration = (file: TestSpecification) =>
      durations[file.project.name]?.[relative(this.ctx.config.root, file.moduleId).replaceAll('\\', '/')];
    return (await super.sort(files)).sort((a, b) => {
      const [x, y] = [duration(a), duration(b)];
      return x === undefined || y === undefined ? (x === undefined ? 0 : 1) - (y === undefined ? 0 : 1) : y - x;
    });
  }
}

// The bridge measures worst-case event-loop latency and the loopback provider
// deliberately uses a one-second idle window. Don't run either alongside builds,
// CLI workers or each other: scheduler starvation is indistinguishable from a stall.
const latencySensitive = new Set([
  'tests/delegation/external/term2-bridge.integration.test.ts',
  'tests/cli/network-recovery.integration.test.ts',
]);

// Retain each tier's setup, deadlines and file isolation.
// Override include explicitly: Vite's extends merge concatenates include arrays,
// which would run each complete tier instead of the assigned inventory.
export default defineConfig({
  test: {
    maxWorkers,
    sequence: { sequencer: LongestFirstSequencer },
    projects: plan.flatMap(({ tier, files }) => {
      const config = configs[tier];
      const regular = files.filter((file) => !latencySensitive.has(file));
      const timing = files.filter((file) => latencySensitive.has(file));
      return [
        { name: tier, include: regular, maxWorkers },
        {
          name: `${tier}-timing`,
          include: timing,
          maxWorkers: 1,
          sequence: { ...config.test?.sequence, groupOrder: 1 },
        },
      ]
        .filter(({ include }) => include.length > 0)
        .map((queue) => ({ ...config, test: { ...config.test, ...queue } }));
    }),
  },
});
