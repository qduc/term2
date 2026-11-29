#!/usr/bin/env node
// Rebuilds scripts/ci-test-durations.json (per-file seconds that balance CI shards) from Vitest
// JSON reports, and prints the old and new predicted shard totals.
//
//   # 1. run each tier once, unsharded, keeping Vitest's JSON report
//   node scripts/run-ci-lane.mjs integration --durations-out=/tmp/integration.json
//   node scripts/run-ci-lane.mjs e2e --durations-out=/tmp/e2e.json
//   node scripts/run-ci-lane.mjs provider-black-box --durations-out=/tmp/provider.json
//   # 2. merge them (tier keys are the vitest project names used by run-ci-lane)
//   node scripts/update-ci-durations.mjs integration=/tmp/integration.json e2e=/tmp/e2e.json provider=/tmp/provider.json
//
// A tier not named keeps its entries; named tiers are replaced, so files that no longer exist drop
// out. Shard counts match .github/workflows/ci.yml. Weights are file wall time; only relative
// weights matter, and they must be CI's, not a local machine's. A local report is not a fair proxy
// once a lane is near the budget: sandboxed shell cases cost more on CI than on an idle machine (a
// local map pushed integration to 134 s / 105 s, where the previous map had given 99 s and 114 s;
// docs/plans/daemon/progress.md, "After the flip"). Refresh from CI logs instead.
import { readFileSync, writeFileSync } from 'node:fs';
import { assignShards, observedSeconds } from './ci-duration-plan.mjs';

const mapFile = new URL('./ci-test-durations.json', import.meta.url);
const SHARDS = { integration: 3, e2e: 3, provider: 3 };
let map = {};
try {
  map = JSON.parse(readFileSync(mapFile, 'utf8'));
} catch {
  // first run
}
const args = process.argv.slice(2);
if (args.length === 0) throw new Error('Usage: update-ci-durations.mjs <tier>=<vitest-json-report> ...');
for (const arg of args) {
  const [tier, file] = arg.split('=');
  if (!tier || !file) throw new Error(`Expected <tier>=<report>, got "${arg}"`);
  const observed = observedSeconds(JSON.parse(readFileSync(file, 'utf8')), process.cwd());
  const next = Object.fromEntries(
    Object.entries(observed)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, seconds]) => [name, Math.round(seconds * 10) / 10]),
  );
  const shards = SHARDS[tier];
  if (!shards) throw new Error(`No CI shard count for tier "${tier}"`);
  const before = assignShards(Object.keys(next), shards, map[tier] ?? {}).map((s) => s.seconds.toFixed(1));
  map[tier] = next;
  const after = assignShards(Object.keys(next), shards, next).map((s) => s.seconds.toFixed(1));
  console.log(`${tier}: ${Object.keys(next).length} files; predicted shard seconds ${before} (old map) -> ${after}`);
}
writeFileSync(mapFile, `${JSON.stringify(map, null, 2)}\n`);
