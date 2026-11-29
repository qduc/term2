/**
 * Accepted / settled primitives for one session connection (client-api.md section 6, D018).
 *
 * The log is single-writer with a strictly increasing `seq`, so a client needs no clocks to know that its
 * own write has landed: it correlates the id it sent (`submit.requestId`, a native command's `commandId`)
 * with the accepted batch whose facts carry that id (`queue_changed` for a submit, `command_started` /
 * `command_finished` for a native command), and reads its own write by waiting for that batch's `seq`.
 * Nothing here is a wire change.
 *
 * "Applied" means: the batch has been folded into this connection's local copy of the session state, which
 * is what every daemon client reads from. It is not "rendered": a UI that draws from its own projection
 * lags this by at most a render.
 *
 * Every wait takes a deadline (default `DEFAULT_ACK_TIMEOUT_MS`) and also ends when the connection ends, so
 * none of them can hang.
 */
import { DirectProtocolError } from '../protocol/errors.js';
import { reduceWireEvent } from '../protocol/reducer.js';
import type { WireCommand, WireCommandResult, WireEvent, WireSnapshot } from '../protocol/wire.js';
import type { WireEventBatch } from './in-process-direct-queue.js';

const DEFAULT_ACK_TIMEOUT_MS = 15_000;
/** Settled outcomes remembered so a wait registered after the batch still resolves (read-your-writes). */
const REMEMBERED_OUTCOMES = 512;

export type AckWaitOptions = { readonly timeoutMs?: number };
export type SettledOptions = AckWaitOptions & {
  /** Resolve only once this seq is applied too, e.g. the seq `awaitAccepted` returned for a just-sent command. */
  readonly atLeastSeq?: number;
  /**
   * Wait for this turn's own `queue_settled` fact instead of the whole-session state: the exact signal a run
   * that just saw the turn end needs, unaffected by other queued work or a paused queue. Ignores `atLeastSeq`.
   */
  readonly turnId?: string;
};

/** Why a wait ended without its condition: a deadline, a rejection, a failed command or the connection ending. */
class AckError extends Error {
  constructor(readonly reason: 'timeout' | 'rejected' | 'command_failed' | 'disconnected', message: string) {
    super(message);
    this.name = 'AckError';
  }
}

/**
 * True when the session is idle and its queue has settled: no active turn, nothing waiting in the queue
 * and the queue state machine at rest. A paused queue with entries is deliberately not settled (it will
 * not make progress by itself); callers that accept that wait on a seq instead.
 */
export function isWireSettled(wire: Pick<WireSnapshot, 'status' | 'activeTurnId' | 'queue' | 'queueState'>): boolean {
  return wire.status === 'idle' && !wire.activeTurnId && wire.queueState === 'idle' && wire.queue.length === 0;
}

/**
 * True when nothing will happen in this session without a person: no turn, no queue work in motion, and no
 * undelivered background notice that the drain (host or client, same rule) will turn into a silent turn as soon
 * as the queue is idle. A paused queue, or one waiting on an action, is quiet: it waits for the person.
 */
export function isWireQuiet(
  wire: Pick<WireSnapshot, 'activeTurnId' | 'queue' | 'queueState' | 'notifications'>,
): boolean {
  if (wire.activeTurnId) return false;
  if (wire.queueState === 'running' || wire.queueState === 'cancelling' || wire.queueState === 'completing')
    return false;
  if (wire.queueState !== 'idle') return true;
  if (wire.queue.length) return false;
  const delivered = new Set(wire.notifications?.deliveries.flatMap((item) => item.notificationIds));
  return !wire.notifications?.notices.some((item) => !delivered.has(item.id));
}

type Outcome = { readonly ok: true; readonly seq: number } | { readonly ok: false; readonly error: AckError };
type Waiter = { readonly done: (outcome: Outcome | 'ended') => void };

const turnSettledId = (turnId: string): string => `queue_settled:${turnId}`;

/**
 * The id an accepted event answers, with whether it is a rejection of that id. Events cross a wire
 * (version skew, a faulty peer), so a shape that does not match yields no correlation instead of throwing.
 */
function correlations(event: WireEvent): { readonly id: string; readonly rejected?: string }[] {
  try {
    return correlate(event);
  } catch {
    return [];
  }
}

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function correlate(event: WireEvent): { readonly id: string; readonly rejected?: string }[] {
  if (event === null || typeof event !== 'object') return [];
  switch (event.type) {
    case 'queue_changed': {
      const change = event.payload?.change;
      if (change?.type === 'queue_settled') return isId(change.turnId) ? [{ id: turnSettledId(change.turnId) }] : [];
      if (change?.type !== 'queue_submitted') return [];
      return isId(change.record?.clientRequestId) ? [{ id: change.record.clientRequestId }] : [];
    }
    case 'command_started': {
      const id = event.payload?.receipt?.request?.commandId;
      return isId(id) ? [{ id }] : [];
    }
    case 'command_finished': {
      const receipt = event.payload?.receipt;
      const request = receipt?.request;
      const outcome = receipt?.outcome;
      if (!isId(request?.commandId) || !outcome) return [];
      if (outcome.kind === 'rejected')
        return [{ id: request.commandId, rejected: `rejected (${outcome.code}): ${outcome.message}` }];
      if (outcome.kind === 'interrupted')
        return [{ id: request.commandId, rejected: `interrupted (${outcome.reason})` }];
      return [{ id: request.commandId }];
    }
    default:
      return [];
  }
}

/** The id a command carries and the rejection its immediate result already reports, if any. */
function commandRejection(command: WireCommand, result: WireCommandResult): { id: string; reason: string } | null {
  const id = 'requestId' in command ? command.requestId : 'commandId' in command ? command.commandId : undefined;
  if (typeof id !== 'string') return null;
  if (!result.ok) return { id, reason: `${result.code}: ${result.message}` };
  if (result.kind === 'admitted') {
    const admission = result.admission.kind === 'duplicate' ? result.admission.original : result.admission;
    if (admission.kind === 'rejected') return { id, reason: `admission rejected: ${admission.reason}` };
  }
  return null;
}

export class SessionAcks {
  #wire: WireSnapshot | null = null;
  #seq = 0;
  #ended: AckError | null = null;
  readonly #outcomes = new Map<string, Outcome>();
  readonly #byId = new Map<string, Set<Waiter>>();
  readonly #bySeq = new Set<Waiter & { readonly check: () => void }>();

  /** The session state this connection starts from. A replay attach has none, only the cursor it resumes from. */
  seed(snapshot: WireSnapshot | null, fromSeq = 0): void {
    this.#wire = snapshot;
    this.#seq = snapshot?.seq ?? fromSeq;
  }

  /** Highest accepted seq applied to this connection's state. */
  get appliedSeq(): number {
    return this.#seq;
  }

  /** The idle-and-queue-settled flag at `appliedSeq`; false while the state is unknown (a replay before its sync). */
  get settled(): boolean {
    return this.#ended === null && this.#wire !== null && isWireSettled(this.#wire);
  }

  /** Apply one batch, in delivery order. Accepted batches resolve the waits their facts answer. */
  observe(batch: WireEventBatch): void {
    // A tracker must never break the stream it watches: a fold that throws leaves its state unknown, and
    // `settled` is then false until the next snapshot.
    try {
      if (this.#wire) this.#wire = batch.events.reduce(reduceWireEvent, this.#wire);
    } catch {
      this.#wire = null;
    }
    if (!this.#wire) {
      const sync = batch.events.at(-1);
      if (sync?.type === 'snapshot') this.#wire = sync.payload.snapshot;
    }
    if (batch.seq !== null && batch.seq > this.#seq) {
      this.#seq = batch.seq;
      if (this.#wire && this.#wire.seq !== batch.seq) this.#wire = { ...this.#wire, seq: batch.seq };
    }
    if (batch.kind === 'accepted' && batch.seq !== null) {
      for (const event of batch.events)
        for (const hit of correlations(event)) {
          this.#settle(
            hit.id,
            hit.rejected === undefined
              ? { ok: true, seq: batch.seq }
              : { ok: false, error: new AckError('command_failed', `${hit.id} ${hit.rejected}`) },
          );
        }
    }
    for (const waiter of [...this.#bySeq]) waiter.check();
  }

  /** Record what a command's own result said: a refusal ends the wait for its id, an acceptance leaves it to the batch. */
  noteResult(command: WireCommand, result: WireCommandResult): void {
    const rejection = commandRejection(command, result);
    if (rejection)
      this.#settle(rejection.id, { ok: false, error: new AckError('rejected', `${rejection.id} ${rejection.reason}`) });
  }

  /** The connection ended (transport loss, session close, local close): every wait rejects. */
  end(cause?: Error): void {
    if (this.#ended) return;
    this.#ended = new AckError('disconnected', cause?.message ?? 'The connection ended.');
    for (const waiters of [...this.#byId.values()]) for (const waiter of [...waiters]) waiter.done('ended');
    for (const waiter of [...this.#bySeq]) waiter.done('ended');
  }

  /**
   * Resolves with the seq of the accepted batch carrying `requestId`. Rejects on a rejection, a failed
   * command, a disconnect or the deadline. An id answered before this call resolves at once.
   */
  awaitAccepted(requestId: string, options: AckWaitOptions = {}): Promise<number> {
    const known = this.#outcomes.get(requestId);
    if (known) return known.ok ? Promise.resolve(known.seq) : Promise.reject(known.error);
    if (this.#ended) return Promise.reject(this.#ended);
    return this.#wait(
      options,
      `request ${requestId} to be accepted`,
      (waiter) => {
        const waiters = this.#byId.get(requestId) ?? new Set();
        waiters.add(waiter);
        this.#byId.set(requestId, waiters);
        return () => {
          waiters.delete(waiter);
          if (waiters.size === 0) this.#byId.delete(requestId);
        };
      },
      (outcome) => (outcome.ok ? outcome.seq : Promise.reject(outcome.error)),
    );
  }

  /** Resolves with `appliedSeq` once it is at least `n`. */
  awaitSeq(n: number, options: AckWaitOptions = {}): Promise<number> {
    if (this.#seq >= n) return Promise.resolve(this.#seq);
    if (this.#ended) return Promise.reject(this.#ended);
    return this.#waitSeq(options, `seq ${n}`, () => this.#seq >= n);
  }

  /** Resolves with `appliedSeq` once the session is idle and its queue settled (and `atLeastSeq` is applied). */
  awaitSettled(options: SettledOptions = {}): Promise<number> {
    if (options.turnId !== undefined) return this.awaitAccepted(turnSettledId(options.turnId), options);
    const floor = options.atLeastSeq ?? this.#seq;
    const ready = () => this.#seq >= floor && this.settled;
    if (ready()) return Promise.resolve(this.#seq);
    if (this.#ended) return Promise.reject(this.#ended);
    return this.#waitSeq(options, `the session to settle at seq >= ${floor}`, ready);
  }

  #waitSeq(options: AckWaitOptions, what: string, ready: () => boolean): Promise<number> {
    return this.#wait<number>(
      options,
      what,
      (waiter) => {
        const entry = Object.assign(waiter, { check: () => ready() && waiter.done({ ok: true, seq: this.#seq }) });
        this.#bySeq.add(entry);
        return () => this.#bySeq.delete(entry);
      },
      (outcome) => (outcome.ok ? outcome.seq : Promise.reject(outcome.error)),
    );
  }

  #wait<T>(
    options: AckWaitOptions,
    what: string,
    register: (waiter: Waiter) => () => void,
    convert: (outcome: Outcome) => T | Promise<T>,
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      let unregister: () => void = () => undefined;
      const timer = setTimeout(
        () => finish(Promise.reject(new AckError('timeout', `Timed out after ${timeoutMs}ms waiting for ${what}.`))),
        timeoutMs,
      );
      const finish = (result: T | Promise<T>) => {
        clearTimeout(timer);
        unregister();
        void Promise.resolve(result).then(resolve, reject);
      };
      unregister = register({
        done: (outcome) => {
          if (outcome === 'ended') {
            finish(Promise.reject(this.#ended ?? new DirectProtocolError('unavailable', 'The connection ended.')));
            return;
          }
          finish(convert(outcome));
        },
      });
    });
  }

  #settle(id: string, outcome: Outcome): void {
    if (!this.#outcomes.has(id)) {
      this.#outcomes.set(id, outcome);
      if (this.#outcomes.size > REMEMBERED_OUTCOMES) this.#outcomes.delete(this.#outcomes.keys().next().value!);
    }
    for (const waiter of [...(this.#byId.get(id) ?? [])]) waiter.done(this.#outcomes.get(id)!);
  }
}
