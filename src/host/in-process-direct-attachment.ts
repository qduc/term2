/** One atomic Session attachment and one projection, shared by all host connections. */
import type { DirectSession, DirectSessionUpdate } from '../session/facade-types.js';
import { DirectProjection } from '../protocol/projection.js';
import { DirectProtocolError } from '../protocol/errors.js';
import type { WireSnapshot } from '../protocol/wire.js';
import { DirectEventQueue, directBatch, type WireEventBatch } from './in-process-direct-queue.js';

export type DirectAttachmentOptions = {
  /** Invoked synchronously after initial projection cut (`batch === null`) and every non-transient update. */
  readonly onProjectionUpdate?: (snapshot: DirectProjection['snapshot'], batch: WireEventBatch | null) => void;
};

type TaskCut = WireSnapshot['tasks'] | null;

export class DirectAttachment {
  readonly session: DirectSession;
  readonly #queues = new Set<DirectEventQueue>();
  readonly #taskCuts = new Map<number, { promise: Promise<TaskCut>; resolve: (rows: TaskCut) => void }>();
  readonly #unsubscribe: () => void;
  readonly #projection: DirectProjection;
  readonly #onProjectionUpdate?: (snapshot: DirectProjection['snapshot'], batch: WireEventBatch | null) => void;
  #position: number;
  /** Publications applied to the projection so far; a batch carries the ordinal it was published at. */
  #ordinal = 0;
  #failure: Error | null = null;
  #closed = false;
  constructor(session: DirectSession, options?: DirectAttachmentOptions) {
    this.session = session;
    this.#onProjectionUpdate = options?.onProjectionUpdate;
    // Capture can enqueue callbacks while constructing. Never lose the atomic-cut tail.
    const pending: DirectSessionUpdate[] = [];
    let ready = false;
    const capture = session.captureFrom(0, (update) => {
      if (ready) this.#update(update);
      else pending.push(update);
    });
    this.#unsubscribe = () => capture.unsubscribe();
    this.#position = capture.position;
    try {
      if (capture.state.id !== session.id) throw new Error('Captured state belongs to another session');
      // Current arrays alone cannot recover mixed chronology or final/draft correlation.
      // Reconstruct from the actual accepted prefix, then synchronize live-only state.
      this.#projection = DirectProjection.forReplay(capture.state);
      for (const entry of capture.replay) this.#projection.update(entry);
      this.#projection.synchronize(capture.state);
    } catch (error) {
      capture.unsubscribe();
      throw error;
    }
    ready = true;
    for (const update of pending) this.#update(update);
    this.#notifyProjection(null);
  }
  get snapshot(): DirectProjection['snapshot'] {
    return this.#projection.snapshot;
  }
  /** Capture can see a publication before Session delivers it on the microtask queue. Match by position,
   * not seq: several task deltas and a state synchronization can share one accepted cursor. */
  taskRowsAt(position: number): Promise<TaskCut> {
    if (this.#failure || this.#closed || position < this.#position) return Promise.resolve(null);
    if (position === this.#position) return Promise.resolve(this.snapshot.tasks);
    let cut = this.#taskCuts.get(position);
    if (!cut) {
      let resolve!: (rows: TaskCut) => void;
      const promise = new Promise<TaskCut>((done) => {
        resolve = done;
      });
      this.#taskCuts.set(position, (cut = { promise, resolve }));
    }
    return cut.promise;
  }
  /** Snapshot and live subscription are taken synchronously at this public-state cut. */
  connect(): {
    readonly snapshot: DirectProjection['snapshot'];
    readonly events: DirectEventQueue;
    readonly cut: () => { readonly snapshot: DirectProjection['snapshot']; readonly ordinal: number };
  } {
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw new DirectProtocolError('closed', 'Session attachment is closed.');
    const events = new DirectEventQueue(() => this.#queues.delete(events));
    this.#queues.add(events);
    const projection = this.#projection;
    return {
      get snapshot() {
        return projection.snapshot;
      },
      events,
      // Read together, synchronously: the snapshot contains every batch published at or before the ordinal.
      cut: () => ({ snapshot: projection.snapshot, ordinal: this.#ordinal }),
    };
  }
  #notifyProjection(batch: WireEventBatch | null): void {
    if (!this.#onProjectionUpdate) return;
    try {
      this.#onProjectionUpdate(this.#projection.snapshot, batch);
    } catch {
      // Index observation must never break Session projection or durable acceptance.
    }
  }
  #update(update: DirectSessionUpdate): void {
    if (this.#closed || this.#failure) return;
    try {
      if (!Number.isSafeInteger(update.position) || update.position <= this.#position)
        throw new Error('Session publication position is not strictly increasing');
      this.#position = update.position;
      const batch = directBatch(update, this.#projection.update(update), ++this.#ordinal);
      const cut = this.#taskCuts.get(update.position);
      cut?.resolve(this.snapshot.tasks);
      this.#taskCuts.delete(update.position);
      for (const queue of this.#queues) queue.push(batch);
      if (update.type !== 'transient') this.#notifyProjection(batch);
    } catch {
      // Presentation failures must not propagate into Session's durable acceptance path.
      this.#failure = new DirectProtocolError('internal_error', 'Session projection failed.');
      this.#releaseTaskCuts();
      this.#unsubscribe();
      for (const queue of [...this.#queues]) queue.fail(this.#failure);
    }
  }
  #releaseTaskCuts(): void {
    for (const cut of this.#taskCuts.values()) cut.resolve(null);
    this.#taskCuts.clear();
  }
  /** Detaches presentation; the owning store remains responsible for Session cleanup. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#releaseTaskCuts();
    this.#unsubscribe();
    for (const queue of [...this.#queues]) queue.close();
  }
}
