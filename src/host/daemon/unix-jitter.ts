/**
 * Test-only latency/jitter injection for the Unix daemon transport (`transport-unix.md`, "Test-only
 * jitter"). Delays each outbound frame by a random 0..max ms while preserving per-connection FIFO order,
 * so over the async boundary side effects and events drift apart the way they can on a loaded host.
 *
 * Off unless BOTH `TERM2_TEST_DAEMON_JITTER_MS` is a positive number AND the process is a test process
 * (`NODE_ENV === 'test'` or `TERM2_TEST_MODE === 'true'`): a stray env var cannot slow a production daemon.
 * `createFrameJitter` returns `null` when off, and callers write directly, so the off path costs one null check.
 */

export type FrameJitter = {
  /** Run `send` after a random delay, never before a previously enqueued send on this connection. */
  enqueue(send: () => void): void;
  /** Send everything held back now, in order. A real socket has already handed such bytes to the kernel when the app closes it. */
  flush(): void;
};

export const JITTER_MS_ENV = 'TERM2_TEST_DAEMON_JITTER_MS';
export const JITTER_SEED_ENV = 'TERM2_TEST_DAEMON_JITTER_SEED';

/** Hard ceiling so a typo cannot stall a lane for minutes. */
const MAX_JITTER_MS = 5_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const live = new Set<FrameJitter>();
let exitHookInstalled = false;

export function createFrameJitter(
  /** Distinguishes connections and sides so each gets its own reproducible stream. */
  streamKey: number,
  env: NodeJS.ProcessEnv = process.env,
): FrameJitter | null {
  const raw = env[JITTER_MS_ENV];
  if (raw === undefined || raw === '') return null;
  if (env['NODE_ENV'] !== 'test' && env['TERM2_TEST_MODE'] !== 'true') return null;
  const maxMs = Math.min(Number(raw), MAX_JITTER_MS);
  if (!Number.isFinite(maxMs) || maxMs <= 0) return null;
  const seedRaw = env[JITTER_SEED_ENV];
  const seed = seedRaw !== undefined && seedRaw !== '' && Number.isFinite(Number(seedRaw)) ? Number(seedRaw) : null;
  const random = mulberry32(seed === null ? (Math.random() * 0xffffffff) >>> 0 : (seed * 2654435761 + streamKey) | 0);

  const queue: Array<{ dueAt: number; send: () => void }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastDueAt = 0;

  const pump = () => {
    timer = null;
    const now = Date.now();
    while (queue.length > 0 && queue[0]!.dueAt <= now) queue.shift()!.send();
    if (queue.length > 0) {
      timer = setTimeout(pump, Math.max(0, queue[0]!.dueAt - Date.now()));
      timer.unref?.();
    }
  };

  const jitter: FrameJitter = {
    enqueue(send) {
      // FIFO: a frame is never due before the one ahead of it, so the single head-timer pump keeps order.
      const dueAt = Math.max(lastDueAt, Date.now() + Math.floor(random() * (maxMs + 1)));
      lastDueAt = dueAt;
      queue.push({ dueAt, send });
      if (timer === null) {
        timer = setTimeout(pump, Math.max(0, dueAt - Date.now()));
        timer.unref?.();
      }
    },
    flush() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      while (queue.length > 0) queue.shift()!.send();
    },
  };
  live.add(jitter);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // Frames the app already wrote reach the peer even if the process exits right after (a daemon replying
    // to `daemon.shutdown` and then exiting); held-back frames must behave the same.
    process.once('exit', () => {
      for (const j of live) j.flush();
    });
  }
  return jitter;
}
