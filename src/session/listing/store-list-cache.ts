/** Disposable compact projections for store.list(); the logs still own identity and history. */
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { z } from 'zod';
import { latestDirectConfiguration } from '../configuration.js';
import type { DirectLogLineage } from '../rolling-log.js';
import { initialDirectState, reduceDirectFact } from '../state.js';
import { canonicalTitleFromFacts, firstPromptFromFacts } from './list-preview.js';
import { activeTaskStatus, dormantSessionStatus } from '../activity.js';
import { directLogCatalogue } from './log-catalogue.js';

/** When the person last sent a message: the newest foreground turn start that carries a user message. */
function lastUserMessageAt(entries: DirectLogLineage['entries']): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const { fact, at } = entries[index]!;
    if (fact.type !== 'turn_started' || fact.silent || fact.display === false) continue;
    if (fact.input.some((item) => item.type === 'user_message')) return at;
  }
  return undefined;
}

function project(lineage: DirectLogLineage) {
  const { metadata, entries, logicalSessionId } = lineage;
  const facts = entries.map((entry) => entry.fact);
  const workspace = metadata.workspaceIdentity ?? { root: metadata.workspace, target: 'local', access: 'read' };
  const folded = facts.reduce(
    (state, fact) => reduceDirectFact(state, fact),
    initialDirectState(logicalSessionId, workspace, metadata.model),
  );
  const title = firstPromptFromFacts(facts);
  const fullTitle = canonicalTitleFromFacts(facts);
  const lastUserAt = lastUserMessageAt(entries);
  return {
    messageCount: folded.messages.length,
    model: latestDirectConfiguration(facts)?.configuration.model ?? metadata.model,
    ...(title ? { title } : {}),
    ...(fullTitle ? { fullTitle } : {}),
    createdAt: entries[0]!.at,
    updatedAt: entries.at(-1)!.at,
    ...(lastUserAt ? { lastUserMessageAt: lastUserAt } : {}),
    latestSequence: entries.at(-1)!.seq,
    status: dormantSessionStatus(
      folded.status,
      folded.tasks.some((task) => activeTaskStatus(task.status)),
    ),
  };
}

type CachedRow = { stamp: string; summary: ReturnType<typeof project> };
const persistedRows = z.array(
  z.tuple([
    z.string(),
    z.object({
      stamp: z.string(),
      summary: z.object({
        messageCount: z.number().int().nonnegative(),
        model: z.object({ provider: z.string(), model: z.string() }),
        title: z.string().optional(),
        fullTitle: z.string().optional(),
        createdAt: z.string(),
        updatedAt: z.string(),
        lastUserMessageAt: z.string().optional(),
        latestSequence: z.number().int().positive(),
        status: z.enum(['idle', 'interrupted', 'closed']),
      }),
    }),
  ]),
);
type Candidate = ReturnType<typeof directLogCatalogue> extends Generator<infer T> ? T : never;
type Projection = ReturnType<typeof readProjection>;
type Job = { directory: string; ids: string[] };

function readProjection(candidate: Candidate) {
  try {
    const { stamp } = candidate.snapshot();
    const lineage = candidate.read();
    const summary = project(lineage);
    return { metadata: lineage.metadata, summary, stamp: candidate.snapshot().stamp === stamp ? stamp : undefined };
  } catch (error) {
    console.warn(`Skipping unreadable direct log ${candidate.id}: ${String(error)}`);
    return undefined;
  }
}

function projectBatch(job: Job): Promise<[string, Projection][]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { storeListProjectionJob: job } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`Session list worker exited without a result (${code})`)));
  });
}

if (!isMainThread && workerData?.storeListProjectionJob) {
  const { directory, ids } = workerData.storeListProjectionJob as Job;
  const wanted = new Set(ids);
  const projections = [];
  for (const candidate of directLogCatalogue(directory)) {
    if (wanted.has(candidate.id)) projections.push([candidate.id, readProjection(candidate)]);
  }
  parentPort!.postMessage(projections);
}

export function createStoreListCache(directory: string) {
  const filename = `${directory}.list-v3.json`;
  let rows: Map<string, CachedRow> | undefined;
  return async (workspace?: string) => {
    if (!rows) {
      try {
        rows = lstatSync(filename).isFile()
          ? new Map(persistedRows.parse(JSON.parse(readFileSync(filename, 'utf8'))))
          : new Map();
      } catch {
        rows = new Map();
      }
    }
    const result = [];
    const seen = new Set<string>();
    const misses: { candidate: Candidate; bytes: number }[] = [];
    let dirty = false;
    for (const candidate of directLogCatalogue(directory, workspace ? { workspace } : {})) {
      const { id } = candidate;
      seen.add(id);
      try {
        const { stamp, bytes } = candidate.snapshot();
        const cached = rows.get(id);
        if (cached?.stamp === `title-v2:${stamp}` && cached.summary) {
          result.push({ id, metadata: candidate.metadata, summary: cached.summary });
          continue;
        }
        misses.push({ candidate, bytes });
      } catch (error) {
        console.warn(`Skipping unreadable direct log ${id}: ${String(error)}`);
      }
    }
    const projected = new Map<string, Projection>();
    const parallelism = Math.min(4, availableParallelism(), misses.length);
    // A large rebuild is CPU-bound in JSON parsing and validation. Bound both
    // worker count and startup overhead; ordinary refreshes stay synchronous.
    if (
      parallelism > 1 &&
      import.meta.url.endsWith('.js') &&
      misses.reduce((sum, row) => sum + row.bytes, 0) >= 256 * 1024 ** 2
    ) {
      const batches = Array.from({ length: parallelism }, () => ({ ids: [] as string[], bytes: 0 }));
      for (const { candidate, bytes } of misses.sort((a, b) => b.bytes - a.bytes)) {
        batches.sort((a, b) => a.bytes - b.bytes);
        batches[0]!.ids.push(candidate.id);
        batches[0]!.bytes += bytes;
      }
      const results = await Promise.allSettled(batches.map(({ ids }) => projectBatch({ directory, ids })));
      for (const batch of results) {
        if (batch.status === 'fulfilled') for (const [id, projection] of batch.value) projected.set(id, projection);
        else console.warn(`Session list worker failed: ${String(batch.reason)}`);
      }
    }
    for (const { candidate } of misses) {
      const { id } = candidate;
      try {
        const parallel = projected.get(id);
        const projection =
          parallel?.stamp && parallel.stamp === candidate.snapshot().stamp
            ? parallel
            : projected.has(id) && !parallel
            ? undefined
            : readProjection(candidate);
        if (!projection || !candidate.matchesWorkspace(projection.metadata.workspace)) continue;
        const { metadata, summary, stamp } = projection;
        result.push({ id, metadata, summary });
        if (stamp) {
          rows.set(id, { stamp: `title-v2:${stamp}`, summary });
          dirty = true;
        }
      } catch (error) {
        console.warn(`Skipping unreadable direct log ${id}: ${String(error)}`);
      }
    }
    if (!workspace) {
      for (const id of rows.keys()) if (!seen.has(id)) dirty = rows.delete(id) || dirty;
    }
    if (dirty) {
      const temp = `${filename}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify([...rows]), { mode: 0o600, flag: 'wx' });
        renameSync(temp, filename);
      } catch {
        // Read-only stores can still list; the in-process cache stays useful.
        try {
          unlinkSync(temp);
        } catch {
          // No temporary file to clean up.
        }
      }
    }
    return result;
  };
}
