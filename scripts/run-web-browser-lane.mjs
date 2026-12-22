#!/usr/bin/env node
// Runs the web-browser Playwright lane (or one duration-balanced shard of it).
//
//   node scripts/run-web-browser-lane.mjs [--shard=i/n] [--workers=k] [--list] [-- <extra playwright args>]
//
// Playwright's built-in --shard splits alphabetically by test count, which packed the heaviest
// suites (images, settings, editable-assistant-instructions) onto shard 1 (~320s vs ~218s).
// This runner partitions *.flow.ts files by measured CI cost (scripts/ci-test-durations.json,
// "web-browser") and passes them heaviest-first so long flows start immediately instead of trailing.
// The weight is the file's summed per-test seconds, not its wall-clock span: flows run fullyParallel, so
// a file's tests spread over the runner's workers and the span understates what the file costs the runner
// (editable-assistant-instructions spans ~46 s but costs ~91 worker-seconds). Weighting by span left shard 1
// about 25% heavier than shard 3 and pushed it over the lane's code-time budget on cold-cache runs.
// Refresh: median over recent green runs of the sum of each file's `✓ ... (N s)` lines in the list reporter.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { partitionFiles } from './ci-duration-plan.mjs';

const FLOW_DIR = 'tests/web-client/browser';

function parseShard(argv) {
  const flag = argv.find((arg) => arg.startsWith('--shard='));
  if (!flag) return { index: 1, total: 1 };
  const match = /^--shard=(\d+)\/(\d+)$/.exec(flag);
  if (!match) throw new Error(`Invalid shard flag "${flag}"; expected --shard=<index>/<total>`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid shard "${flag}": index must be between 1 and total`);
  }
  return { index, total };
}

function parseWorkers(argv) {
  const flag = argv.find((arg) => arg.startsWith('--workers='));
  if (!flag) return undefined;
  const value = flag.slice('--workers='.length);
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`Invalid workers flag "${flag}"`);
  return value;
}

const rawArgs = process.argv.slice(2);
const extraIndex = rawArgs.indexOf('--');
const ownArgs = extraIndex === -1 ? rawArgs : rawArgs.slice(0, extraIndex);
const extraArgs = extraIndex === -1 ? [] : rawArgs.slice(extraIndex + 1);

const listOnly = ownArgs.includes('--list');
const shard = parseShard(ownArgs);
const workers = parseWorkers(ownArgs);

const allFiles = readdirSync(FLOW_DIR)
  .filter((name) => name.endsWith('.flow.ts'))
  .sort()
  .map((name) => `${FLOW_DIR}/${name}`);
if (allFiles.length === 0) throw new Error(`No *.flow.ts files found under ${FLOW_DIR}`);

const durationMap = JSON.parse(readFileSync(new URL('./ci-test-durations.json', import.meta.url), 'utf8'));
const tierDurations = durationMap['web-browser'] ?? {};
// A file the map does not know takes the median weight, which hides the very imbalance this lane exists to
// avoid. Say so (a warning, never a failure) so the map is refreshed when a flow file is added.
const unweighed = allFiles.filter((file) => !Number.isFinite(tierDurations[file]));
if (unweighed.length > 0) {
  console.warn(
    `warning: ${unweighed.join(', ')} not in scripts/ci-test-durations.json "web-browser"; ` +
      'shards are balanced on the median weight until it is added',
  );
}
const { files: shardFiles, seconds } = partitionFiles(allFiles, shard, tierDurations);

// Run the heaviest files first so multi-second flows (e.g. images.flow.ts) don't sit at the tail.
const orderedFiles = [...shardFiles].sort(
  (a, b) =>
    (tierDurations[b] ?? Number.POSITIVE_INFINITY) - (tierDurations[a] ?? Number.POSITIVE_INFINITY) ||
    (a < b ? -1 : a > b ? 1 : 0),
);

console.log(
  JSON.stringify(
    {
      lane: 'web-browser',
      shard,
      workers: workers ? Number(workers) : undefined,
      predictedSeconds: Math.round(seconds * 10) / 10,
      files: orderedFiles,
    },
    null,
    2,
  ),
);

if (!listOnly) {
  const playwright = fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      playwright,
      'test',
      '--config',
      `${FLOW_DIR}/playwright.config.ts`,
      '--trace',
      'off',
      ...(workers ? [`--workers=${workers}`] : []),
      ...extraArgs,
      ...orderedFiles,
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? (result.signal ? 1 : 0));
}
