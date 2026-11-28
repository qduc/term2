// Duration-weighted shard assignment shared by run-ci-lane.mjs and update-ci-durations.mjs.
//
// Longest-processing-time greedy: heaviest file first (path breaks ties), each onto the currently
// lightest shard (fewer files, then lower index, break ties). The result depends only on the
// inventory and the duration map, so every shard's runner computes the same partition. Equal-weight
// files (and files missing from the map, which take the tier's median) alternate between shards,
// which keeps sibling files that share a filename prefix spread out.
import path from 'node:path';

const DRIFT_RATIO = 3;
const DRIFT_MIN_SECONDS = 10;

export function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Returns shard arrays (index 0 is shard 1) with their predicted totals in seconds.
export function assignShards(allFiles, total, tierDurations) {
  const known = allFiles.filter((file) => Number.isFinite(tierDurations[file])).map((file) => tierDurations[file]);
  const fallback = median(known.length ? known : Object.values(tierDurations));
  const weight = (file) => (Number.isFinite(tierDurations[file]) ? tierDurations[file] : fallback);
  const shards = Array.from({ length: total }, () => ({ files: [], seconds: 0 }));
  const order = allFiles.map((file) => ({ file, seconds: weight(file) }));
  order.sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const { file, seconds } of order) {
    let best = shards[0];
    for (const candidate of shards) {
      if (
        candidate.seconds < best.seconds ||
        (candidate.seconds === best.seconds && candidate.files.length < best.files.length)
      ) {
        best = candidate;
      }
    }
    best.files.push(file);
    best.seconds += seconds;
  }
  for (const shard of shards) shard.files.sort();
  return shards;
}

// The selected shard's files plus a check that the whole partition covers the inventory once.
export function partitionFiles(allFiles, shard, tierDurations) {
  if (shard.total === 1) return { files: allFiles, seconds: 0 };
  const shards = assignShards(allFiles, shard.total, tierDurations);
  const assigned = shards.flatMap((entry) => entry.files);
  if (assigned.length !== allFiles.length || new Set(assigned).size !== allFiles.length) {
    throw new Error('Shard partition does not cover the test inventory exactly once');
  }
  return shards[shard.index - 1];
}

// Vitest JSON report -> { repo-relative file: seconds } using file-level durations.
export function observedSeconds(report, cwd) {
  const out = {};
  for (const result of report.testResults ?? []) {
    const seconds = (result.endTime - result.startTime) / 1000;
    if (Number.isFinite(seconds)) out[path.relative(cwd, result.name).replaceAll('\\', '/')] = seconds;
  }
  return out;
}

export function driftWarnings(observed, tierDurations) {
  const lines = [];
  for (const [file, seconds] of Object.entries(observed).sort()) {
    const expected = tierDurations[file];
    if (!Number.isFinite(expected)) {
      if (seconds >= DRIFT_MIN_SECONDS)
        lines.push(`${file} took ${seconds.toFixed(1)}s and is not in ci-test-durations.json`);
      continue;
    }
    const slower = seconds > expected * DRIFT_RATIO && seconds - expected >= DRIFT_MIN_SECONDS;
    const faster = expected > seconds * DRIFT_RATIO && expected - seconds >= DRIFT_MIN_SECONDS;
    if (slower || faster) {
      lines.push(`${file} took ${seconds.toFixed(1)}s, map says ${expected}s; refresh scripts/ci-test-durations.json`);
    }
  }
  return lines;
}
