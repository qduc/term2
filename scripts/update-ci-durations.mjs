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
// out. Only relative weights matter, but they must be CI's: a map rebuilt from one local 4-core run
// (no shell sandbox, run as root) put 134 s and 105 s on the two CI integration shards, where the
// previous map had given 99 s and 114 s (docs/plans/daemon/progress.md, "After the flip").
import { readFileSync, writeFileSync } from 'node:fs';
import { assignShards, observedSeconds } from './ci-duration-plan.mjs';

const mapFile = new URL('./ci-test-durations.json', import.meta.url);
const SHARDS = 2;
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
  const before = assignShards(Object.keys(next), SHARDS, map[tier] ?? {}).map((s) => s.seconds.toFixed(1));
  map[tier] = next;
  const after = assignShards(Object.keys(next), SHARDS, next).map((s) => s.seconds.toFixed(1));
  console.log(`${tier}: ${Object.keys(next).length} files; predicted shard seconds ${before} (old map) -> ${after}`);
}
writeFileSync(mapFile, `${JSON.stringify(map, null, 2)}\n`);
