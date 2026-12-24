import { AmbiguousModelOutcomeError } from '../../model/failure/retry-errors.js';
import { ModelFailure } from '../../model/failure.js';
import type { Model, ModelEvent, ModelRegistry, ModelRequest } from '../../model/index.js';
import { withApplicationTimeout } from '../../model/providers/fetch/provider-dispatcher.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';

export type GenerationGuardCode = 'request_deadline' | 'stream_inactivity';

/** A guard trip means the provider may have accepted work with an uncertain outcome. */
class GenerationGuardError extends AmbiguousModelOutcomeError {
  readonly code: GenerationGuardCode;

  constructor(code: GenerationGuardCode, message: string) {
    super(message);
    this.name = 'GenerationGuardError';
    this.code = code;
  }
}

/** Matches the settings default. 600s lets a provider that buffers its whole answer for minutes still deliver it. */
const DEFAULT_STREAM_IDLE_MS = 600_000;

/** Characters one request has streamed so far. Reported when a deadline trips; never compared with a limit. */
interface GenerationProgress {
  textCharacters: number;
  reasoningCharacters: number;
}

/**
 * The expiry message carries the progress counters because a subagent
 * failure is re-thrown from a tool-output string: the message survives that
 * boundary and a structured payload does not.
 */
function describeExpiry(base: string, progress: GenerationProgress): string {
  return `${base}; streamed (text ${progress.textCharacters}, reasoning ${progress.reasoningCharacters} characters).`;
}

/**
 * Rejects every in-flight and future wait once any armed timer fails. The
 * first failure wins and short-circuits later waits with the same error.
 */
class DeadlineGate {
  #error: GenerationGuardError | undefined;
  readonly #waitingRejectors = new Set<(error: GenerationGuardError) => void>();

  get error(): GenerationGuardError | undefined {
    return this.#error;
  }

  fail(error: GenerationGuardError): void {
    if (this.#error) return;
    this.#error = error;
    for (const reject of this.#waitingRejectors) reject(error);
    this.#waitingRejectors.clear();
  }

  wait<T>(operation: Promise<T>): Promise<T> {
    if (this.#error) return Promise.reject(this.#error);
    return new Promise<T>((resolve, reject) => {
      const rejectOnDeadline = (error: GenerationGuardError) => reject(error);
      this.#waitingRejectors.add(rejectOnDeadline);
      void operation.then(
        (value) => {
          this.#waitingRejectors.delete(rejectOnDeadline);
          if (this.#error) reject(this.#error);
          else resolve(value);
        },
        (error) => {
          this.#waitingRejectors.delete(rejectOnDeadline);
          reject(error);
        },
      );
    });
  }
}

/**
 * Races stream reads against two independent limits that both abort the active
 * provider request: an optional total wall-clock ceiling (opt-in) and a
 * provider-neutral inactivity window that re-arms on every streamed event.
 */
class GenerationStreamDeadlines {
  readonly #gate = new DeadlineGate();
  readonly #idleMs: number;
  readonly #abort: () => void;
  readonly #progress: GenerationProgress;
  #totalTimer: ReturnType<typeof setTimeout> | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    options: { readonly totalMs: number; readonly idleMs: number },
    abortActiveRequest: () => void,
    progress: GenerationProgress,
  ) {
    this.#idleMs = options.idleMs;
    this.#abort = abortActiveRequest;
    this.#progress = progress;
    if (options.totalMs > 0) {
      this.#totalTimer = setTimeout(
        () =>
          this.#fail(
            'request_deadline',
            describeExpiry(
              `Model request exceeded its total deadline (${Math.round(options.totalMs / 1000)}s)`,
              this.#progress,
            ),
          ),
        options.totalMs,
      );
      // A safety deadline must not keep an otherwise finished CLI process alive.
      this.#totalTimer.unref?.();
    }
    this.#armIdle();
  }

  /** Reset the inactivity window; called for every streamed event. */
  recordActivity(): void {
    if (this.#gate.error || this.#idleMs <= 0) return;
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
    this.#armIdle();
  }

  wait<T>(operation: Promise<T>): Promise<T> {
    return this.#gate.wait(operation);
  }

  dispose(): void {
    if (this.#totalTimer !== undefined) clearTimeout(this.#totalTimer);
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
  }

  #armIdle(): void {
    if (this.#idleMs <= 0) return;
    this.#idleTimer = setTimeout(
      () =>
        this.#fail(
          'stream_inactivity',
          describeExpiry(
            `Model request stalled with no streamed output for its idle window (${Math.round(this.#idleMs / 1000)}s)`,
            this.#progress,
          ),
        ),
      this.#idleMs,
    );
    this.#idleTimer.unref?.();
  }

  #fail(code: GenerationGuardCode, message: string): void {
    this.#gate.fail(new GenerationGuardError(code, message));
    this.#abort();
  }
}

/**
 * A stream that went silent past its idle window is a dead connection from the
 * caller's side: the guard aborted it before the protocol's terminal event,
 * exactly like a socket reset or a close without a finish reason. It carries
 * the same `connection_interrupted` evidence, so the engine rolls back a
 * text-only partial and rebuilds the request from accepted history. Before this,
 * a stalled connection (a laptop changing networks, a NAT that dropped the flow)
 * ended the turn after the idle window, while a reset at the same point was retried.
 *
 * Only the first stall in a row is recoverable: when the stalled request was
 * itself a recovery dispatch, the trip stays terminal. A dead connection is
 * replaced by the first retry; a model or provider that is silent past the
 * window every time would otherwise cost the full window once per configured
 * retry. The opt-in total deadline also stays terminal.
 */
function asRecoverableStall(error: unknown, request: ModelRequest): unknown {
  if (!(error instanceof GenerationGuardError) || error.code !== 'stream_inactivity') return error;
  if (request.recovery?.dispatchClaimed === true) return error;
  return new ModelFailure(
    { kind: 'network', message: error.message, retryable: true },
    error,
    'connection_interrupted',
  );
}

/**
 * Stream deadlines wrapped around every model the application resolves. A stalled stream fails as an
 * interrupted connection the engine may recover (`asRecoverableStall`). How much a model writes is not
 * limited here: the provider enforces `agent.maxOutputTokens`, in tokens it counts itself.
 */
export function withGenerationGuard(
  models: ModelRegistry,
  { settings }: { readonly settings: ISettingsService },
): ModelRegistry {
  const stream = async function* (
    model: Model,
    request: ModelRequest,
    signal: AbortSignal,
    onDispatched?: () => void,
  ): AsyncIterable<ModelEvent> {
    const totalMs = settings.get('agent.maxModelRequestDurationMs') ?? 0;
    const idleMs = settings.get('agent.maxModelStreamIdleMs') ?? DEFAULT_STREAM_IDLE_MS;
    const progress: GenerationProgress = { textCharacters: 0, reasoningCharacters: 0 };
    const stop = new AbortController();
    const deadlines = new GenerationStreamDeadlines({ totalMs, idleMs }, () => stop.abort(), progress);
    const events = model.stream(request, AbortSignal.any([signal, stop.signal]), onDispatched)[Symbol.asyncIterator]();
    const hasDeadline = totalMs > 0 || idleMs > 0;
    try {
      for (;;) {
        const next = await deadlines.wait(hasDeadline ? withApplicationTimeout(() => events.next()) : events.next());
        if (next.done) return;
        deadlines.recordActivity();
        if (next.value.type === 'text_delta') progress.textCharacters += next.value.delta.length;
        if (next.value.type === 'reasoning_delta') progress.reasoningCharacters += next.value.delta.length;
        yield next.value;
      }
    } catch (error) {
      throw asRecoverableStall(error, request);
    } finally {
      deadlines.dispose();
      stop.abort();
      void events.return?.()?.catch(() => undefined);
    }
  };
  return {
    list: () => models.list(),
    resolve(ref) {
      const model = models.resolve(ref);
      return { ...model, stream: (request, signal, onDispatched) => stream(model, request, signal, onDispatched) };
    },
  };
}
