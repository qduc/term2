/**
 * One session's connection, checkpoint and current snapshot. It folds every direct-wire-v2 frame with the shared
 * fold (generated/wire-fold.js) and owns no transcript rule: present.ts turns its snapshot into the view.
 * Transitions follow docs/plans/web-client/web-transcript-single-source-spec.md, section 2.4.
 *
 * The first `snapshot` frame is the page load; it is the only way a cut is installed. Accepted frames at or
 * before the installed seq are ignored; live frames never move the checkpoint. A frame that cannot be parsed or
 * folded, an unavailable replay, or HTTP 410 ends in "Reload required", with no automatic retry.
 * A terminal resync is not a publication: retry from the last folded cursor, never the advertised log head.
 */
import { resolveImageRefs } from './image-refs';
import { isRemoteShell } from '../transport';
import { openAgentEvents } from '../api/agent-events';
import type { AgentViewFrame } from '../../../src/shared/contracts/remote-agent';
import type { AgentPresentation } from './present';
import { term2Client, Term2ApiError } from '../api/term2';
import { emptyWireSnapshot, isSubscriptionProvider, reduceWireEvent, type WireEvent, type WireSnapshot } from './generated/wire-fold.js';
import { present, type PresentConnection, type PresentInteractions } from './present';
import { connectAttempt, readOrSilent, SseDecoder, waitToReconnect } from './sse';
import { parsePendingInteraction, type InteractionProjection, type Term2ConnectionStatus, type Term2SessionView } from './types';

const MAX_RECONNECT_DELAY = 10_000;
const BACKOFF_BASE = 500;
const HIDDEN_FLUSH_MS = 500;
const FRAME_RING = 200;

type WebWireEventParity = 'presented' | 'folded' | 'partial' | 'deferred' | 'by-design';

/**
 * Compile-time exhaustiveness anchor for WireEvent parity in `web-client`.
 * Adding a new WireEvent['type'] fails `tsc` until classified here; every 'partial',
 * 'deferred', or 'by-design' entry must have a matching reason in scripts/surface-parity-exceptions.json.
 */
const WEB_WIRE_EVENT_PARITY: Record<WireEvent['type'], WebWireEventParity> = {
  snapshot: 'presented',
  turn_started: 'presented',
  text_delta: 'presented',
  reasoning: 'presented',
  reasoning_started: 'presented',
  reasoning_delta: 'presented',
  codex_quota: 'presented',
  message: 'presented',
  tool_call_streaming_delta: 'presented',
  tool_called: 'presented',
  tool_started: 'presented',
  tool_progress: 'presented',
  tool_finished: 'presented',
  interaction_opened: 'presented',
  approval_review: 'presented',
  interaction_resolved: 'presented',
  budget_opened: 'presented',
  budget_closed: 'folded',
  budget_observed: 'folded',
  history_replaced: 'presented',
  request_cost_recorded: 'presented',
  compaction_started: 'presented',
  compaction_completed: 'presented',
  compaction_failed: 'presented',
  session_rotated: 'presented',
  background_notice_enqueued: 'presented',
  background_notices_delivered: 'folded',
  command_started: 'folded',
  command_finished: 'folded',
  model_response_completed: 'folded',
  admission: 'folded',
  usage: 'presented',
  status_changed: 'presented',
  turn_ended: 'presented',
  retrying: 'presented',
  retry_eligibility: 'presented',
  configuration: 'presented',
  queue_changed: 'presented',
  task_changed: 'presented',
  task_progress: 'presented',
  subagent: 'presented',
  compacted: 'folded',
  cost: 'presented',
  notice: 'presented',
  automatic_memory_notice: 'presented',
  goal: 'presented',
  goal_proposed: 'presented',
  verification: 'presented',
  error: 'presented',
};
void WEB_WIRE_EVENT_PARITY;

type PendingEntry = Exclude<InteractionProjection, null | { state: 'unavailable' }>;
type Frame = {
  readonly format: 'direct-wire-v2';
  readonly kind: 'accepted' | 'live' | 'snapshot';
  readonly sessionId: string;
  readonly seq?: number | null;
  readonly events: readonly WireEvent[];
  readonly interactions?: Readonly<Record<string, PendingEntry>>;
};

class FrameError extends Error {}

/** Per-attachment replacements from the workstation. Join only the rows named in this view. */
type AgentObservation = AgentPresentation & {
  readonly state: WireSnapshot;
  readonly decision: InteractionProjection;
};

type AgentFrame = AgentViewFrame<WireSnapshot, InteractionProjection>;

function readAgentObservation(
  sessionId: string,
  data: string,
  previous: AgentObservation | null,
): AgentObservation {
  const frame = JSON.parse(data) as AgentFrame;
  if (frame?.format !== 'agent-view-v1' || frame.sessionId !== sessionId ||
      (frame.kind !== 'snapshot' && frame.kind !== 'update') ||
      (frame.seq !== null && (!Number.isSafeInteger(frame.seq) || frame.seq < 0)))
    throw new Error('Invalid agent view');
  const prior = frame.kind === 'snapshot' ? null : previous;
  if (frame.kind === 'update' && !prior) throw new Error('Missing initial agent view');
  const base = frame.state
    ? { ...emptyWireSnapshot({ id: sessionId, model: frame.state.model }), ...frame.state }
    : prior?.state;
  const usage = frame.usage?.total ?? prior?.state.usage;
  const activity = frame.activity ?? prior?.activity;
  let decision = frame.decision !== undefined ? frame.decision : prior?.decision;
  if (frame.decision) {
    if (!frame.decision.turnId) throw new Error('Unbound agent decision');
    if (frame.decision.state === 'pending') {
      decision = { ...frame.decision, interaction: parsePendingInteraction(frame.decision.interaction) };
    } else if (frame.decision.state !== 'unavailable' || !frame.decision.requestId) {
      throw new Error('Invalid agent decision');
    }
  }
  let messages = prior?.messages;
  const earlier = frame.conversation?.earlier ?? prior?.earlier;
  if (frame.conversation) {
    const rows = new Map(messages?.map((row) => [row.id, row]));
    for (const row of frame.conversation.changed) {
      if (!row?.id || !row.turnId || typeof row.text !== 'string' || !['user', 'assistant'].includes(row.role))
        throw new Error('Invalid agent message');
      rows.set(row.id, row);
    }
    messages = frame.conversation.order.map((id) => {
      const row = rows.get(id);
      if (!row) throw new Error('Unknown agent message');
      return row;
    });
  }
  if (!base || base.sessionId !== sessionId || !usage || !activity || !messages || earlier === undefined || decision === undefined)
    throw new Error('Incomplete agent view');
  const state: WireSnapshot = {
    ...base,
    usage,
    lastUsage: frame.usage ? frame.usage.last : prior?.state.lastUsage,
    timeline: null,
    seq: frame.seq,
    messages: messages === prior?.messages && prior
      ? prior.state.messages
      : messages.map(({ id, role, turnId, text }) => ({ id, role, turnId, text, content: [] })),
  };
  return { state, decision, messages, earlier, activity };
}

function parseFrame(data: string, sessionId: string): Frame {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new FrameError('A session frame is not JSON.');
  }
  const frame = value as Partial<Frame> | null;
  if (!frame || typeof frame !== 'object' || frame.format !== 'direct-wire-v2')
    throw new FrameError('A session frame has another format.');
  if (frame.sessionId !== sessionId) throw new FrameError('A session frame belongs to another session.');
  if (frame.kind !== 'accepted' && frame.kind !== 'live' && frame.kind !== 'snapshot')
    throw new FrameError('A session frame has an unknown kind.');
  if (!Array.isArray(frame.events) || frame.events.some((event) => event?.sessionId !== sessionId))
    throw new FrameError('A session frame carries events of another session.');
  if (frame.kind === 'accepted' && (typeof frame.seq !== 'number' || !Number.isSafeInteger(frame.seq) || frame.seq < 1))
    throw new FrameError('An accepted frame has no accepted seq.');
  if (frame.kind === 'snapshot' && frame.events.at(-1)?.type !== 'snapshot')
    throw new FrameError('A snapshot frame does not end in its snapshot.');
  resolveImageRefs(frame, sessionId);
  return frame as Frame;
}

/** Overlays the hook sets for its own requests (a send in flight, an abort); the next accepted frame clears them. */
export type StoreOverlay = { readonly status?: Term2ConnectionStatus; readonly error?: string | null };

export class Term2SessionStore {
  readonly sessionId: string;
  #snapshot: WireSnapshot | null = null;
  #agent: AgentObservation | null = null;
  #interactions = new Map<string, PendingEntry>();
  #connection: PresentConnection = { phase: 'idle', error: null };
  #held = false;
  #overlay: StoreOverlay = {};
  #view: Term2SessionView;
  #listeners = new Set<() => void>();
  #controller: AbortController | null = null;
  #flushFrame: number | null = null;
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #historyLoading: Promise<void> | null = null;
  #branchesLoading = new Map<string, Promise<void>>();
  /** With diagnostics on, the last frames received (for the diagnostics panel only; nothing reads state from it). */
  readonly frames: unknown[] | null;

  constructor(sessionId: string, options: { diagnostics?: boolean } = {}) {
    this.sessionId = sessionId;
    this.frames = options.diagnostics ? [] : null;
    this.#view = this.#present();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  getView = (): Term2SessionView => this.#view;
  get snapshot(): WireSnapshot | null {
    return this.#snapshot;
  }

  /** Never start work from a remote draft until this attachment can observe it. */
  waitForAgentView(): Promise<boolean> {
    const signal = this.#controller?.signal;
    if (!signal || signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ready: boolean) => {
        clearTimeout(deadline);
        signal.removeEventListener('abort', cancel);
        unsubscribe();
        resolve(ready);
      };
      const cancel = () => finish(false);
      const check = () => {
        const { phase } = this.#connection;
        if (phase === 'live' && this.#agent) finish(true);
        else if (phase === 'reload_required' || phase === 'closed') cancel();
      };
      const deadline = setTimeout(cancel, 20_000);
      const unsubscribe = this.subscribe(check);
      signal.addEventListener('abort', cancel, { once: true });
      check();
    });
  }

  /** Opens the stream; reconnects with backoff until closed or a reload is required. */
  start(): void {
    if (this.#controller) return;
    this.#controller = new AbortController();
    void this.#run(this.#controller.signal);
  }
  /** Explicit reload: drop the stream and connect with no cursor, so the next snapshot frame is a fresh cut. */
  refresh(): void {
    this.close();
    // An old action (especially Stop) must not hide a failed fresh read.
    this.#overlay = {};
    this.#connection = { phase: 'connecting', error: null };
    this.#snapshot = null;
    this.#agent = null;
    this.#interactions.clear();
    this.#held = false;
    this.#publish(true);
    this.#controller = null;
    this.start();
  }
  close(): void {
    this.#controller?.abort();
    this.#controller = null;
    this.#cancelFlush();
  }

  setOverlay(overlay: StoreOverlay): void {
    this.#overlay = { ...this.#overlay, ...overlay };
    this.#publish(true);
  }
  /** A multi-question step answered: the server sent the same request's next DTO. */
  replaceInteractionById(interactionId: string, entry: PendingEntry): void {
    if (this.#agent?.decision?.state === 'pending' && this.#agent.decision.interaction.interactionId === interactionId)
      this.#agent = { ...this.#agent, decision: entry };
    for (const [requestId, known] of this.#interactions)
      if (known.interaction.interactionId === interactionId) this.#interactions.set(requestId, entry);
    this.#publish(true);
  }
  /** Fetch deferred rolled-over transcript segments once when the user expands "Show earlier context". */
  loadHistory(): Promise<void> {
    const snap = this.#snapshot;
    if (!snap || !snap.deferredPreviousSegmentCount) return Promise.resolve();
    if (this.#historyLoading) return this.#historyLoading;
    const promise = term2Client
      .getSessionHistory(this.sessionId)
      .then((data) => {
        const current = this.#snapshot;
        if (!current) return;
        resolveImageRefs(data.previousSegments, this.sessionId);
        const { deferredPreviousSegmentCount: _deferred, ...rest } = current;
        this.#snapshot = {
          ...rest,
          previousSegments: data.previousSegments as WireSnapshot['previousSegments'],
        };
        this.#publish(true);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#historyLoading === promise) this.#historyLoading = null;
      });
    this.#historyLoading = promise;
    return promise;
  }
  /** Fetch one deferred subagent branch transcript when the user opens that task. */
  loadBranch(taskId: string): Promise<void> {
    const snap = this.#snapshot;
    if (!snap || !snap.deferredBranchTaskIds?.includes(taskId)) return Promise.resolve();
    const existing = this.#branchesLoading.get(taskId);
    if (existing) return existing;
    const promise = term2Client
      .getSessionBranch(this.sessionId, taskId)
      .then((data) => {
        const current = this.#snapshot;
        if (!current) return;
        const remaining = (current.deferredBranchTaskIds ?? []).filter((id) => id !== taskId);
        const { deferredBranchTaskIds: _deferred, ...rest } = current;
        const branches = [...(current.branches ?? [])];
        if (data.branch && typeof data.branch === 'object') {
          resolveImageRefs(data.branch, this.sessionId);
          const nextBranch = data.branch as NonNullable<WireSnapshot['branches']>[number];
          const at = branches.findIndex((entry) => entry.taskId === taskId);
          if (at >= 0) branches[at] = nextBranch;
          else branches.push(nextBranch);
        }
        this.#snapshot = {
          ...rest,
          branches,
          ...(remaining.length ? { deferredBranchTaskIds: remaining } : {}),
        };
        this.#publish(true);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#branchesLoading.get(taskId) === promise) this.#branchesLoading.delete(taskId);
      });
    this.#branchesLoading.set(taskId, promise);
    return promise;
  }

  #present(): Term2SessionView {
    const view = present(
      this.sessionId,
      this.#snapshot,
      this.#interactions as PresentInteractions,
      this.#connection,
      this.#view,
      isSubscriptionProvider,
      this.#agent,
    );
    if (this.#agent && this.#connection.phase !== 'live') return view;
    const overlay = this.#overlay;
    return overlay.status || overlay.error !== undefined
      ? { ...view, ...(overlay.status ? { status: overlay.status } : {}), ...(overlay.error !== undefined ? { error: overlay.error } : {}) }
      : view;
  }
  #cancelFlush(): void {
    if (this.#flushFrame !== null && typeof window !== 'undefined') window.cancelAnimationFrame(this.#flushFrame);
    if (this.#flushTimer !== null) clearTimeout(this.#flushTimer);
    this.#flushFrame = null;
    this.#flushTimer = null;
  }
  #flush = (): void => {
    this.#cancelFlush();
    this.#view = this.#present();
    for (const listener of [...this.#listeners]) listener();
  };
  /** Publishes at most once per animation frame while visible; `now` publishes at once (accepted boundaries). */
  #publish(now = false): void {
    if (this.#held) return;
    if (now || typeof window === 'undefined') return this.#flush();
    if (typeof document !== 'undefined' && document.hidden) {
      this.#flushTimer ??= setTimeout(this.#flush, HIDDEN_FLUSH_MS);
      return;
    }
    this.#flushFrame ??= window.requestAnimationFrame(this.#flush);
  }

  /** Applies one frame; returns false when the frame was ignored (an older cut). */
  apply(frame: Frame): boolean {
    this.frames?.push(frame);
    if (this.frames && this.frames.length > FRAME_RING) this.frames.splice(0, this.frames.length - FRAME_RING);
    const installed = this.#snapshot?.seq ?? null;
    if (frame.kind === 'snapshot') {
      const cut = frame.seq ?? null;
      if (installed !== null && cut !== null && cut < installed) return false;
      let state = this.#snapshot;
      for (const event of frame.events)
        state = event.type === 'snapshot' ? event.payload.snapshot : state ? reduceWireEvent(state, event) : state;
      this.#snapshot = state;
      this.#interactions = new Map(Object.entries(frame.interactions ?? {}));
      this.#held = false;
      this.#overlay = {};
      this.#connection = { ...this.#connection, phase: 'live', error: null };
      this.#publish(true);
      return true;
    }
    if (!this.#snapshot) throw new FrameError('A frame arrived before the session snapshot.');
    if (frame.kind === 'accepted' && installed !== null && frame.seq! <= installed) return false;
    let state = this.#snapshot;
    for (const event of frame.events) state = reduceWireEvent(state, event);
    if (frame.kind === 'accepted') {
      state = { ...state, seq: frame.seq! };
      for (const [requestId, entry] of Object.entries(frame.interactions ?? {})) this.#interactions.set(requestId, entry);
      const pending = new Set([
        ...state.pendingInteractions.map((request) => request.requestId),
        ...(state.pendingBudgets ?? []).map((request) => request.requestId),
      ]);
      for (const requestId of [...this.#interactions.keys()]) if (!pending.has(requestId)) this.#interactions.delete(requestId);
      this.#overlay = {};
      // Until the snapshot that follows a history replacement, the fold is stale by design: publish nothing.
      if (frame.events.some((event) => event.type === 'history_replaced' && !event.payload.retainTranscript))
        this.#held = true;
    }
    this.#snapshot = state;
    this.#publish(frame.kind === 'accepted');
    return true;
  }

  #observeAgent(data: string, opening: boolean) {
    const agent = readAgentObservation(this.sessionId, data, opening ? null : this.#agent);
    this.#snapshot = agent.state;
    this.#agent = agent;
    this.#connection = { phase: 'live', error: null };
    this.#overlay = {};
    this.#publish(true);
  }

  async #run(signal: AbortSignal): Promise<void> {
    const remote = isRemoteShell();
    let delay = BACKOFF_BASE;
    this.#connection = { phase: 'connecting', error: null };
    this.#publish(true);
    while (!signal.aborted) {
      const attempt = connectAttempt(signal);
      try {
        const cursor = this.#snapshot?.seq ?? null;
        const response = remote
          ? await openAgentEvents(this.sessionId, attempt.signal)
          : await term2Client.openDirectEvents(this.sessionId, cursor, attempt.signal);
        attempt.connected();
        const replay = response.data.headers.get('x-term2-replay');
        if (!remote && replay !== 'atomic') {
          await response.data.body?.cancel();
          return this.#reloadRequired('Replay of this session is unavailable. Reload to load its current state.');
        }
        if (!remote) this.#connection = { ...this.#connection, replayMode: 'atomic' };
        const reader = response.data.body?.getReader();
        if (!reader) throw new Error('The session stream has no body.');
        const decoder = new TextDecoder();
        const sseDecoder = new SseDecoder();
        let opening = true;
        try {
          for (;;) {
            const { value, done } = await readOrSilent(reader);
            if (done || signal.aborted) break;
            for (const sse of sseDecoder.read(decoder.decode(value, { stream: true }))) {
              if (sse.event === 'session.resync_required') throw new Error('Session observation interrupted.');
              try {
                if (remote) {
                  this.#observeAgent(sse.data, opening);
                  opening = false;
                } else this.apply(parseFrame(sse.data, this.sessionId));
              } catch (error) {
                // A frame the fold refuses (another session, a broken envelope) is not a connection problem.
                throw error instanceof FrameError ? error : new FrameError('A session frame could not be folded.');
              }
              delay = BACKOFF_BASE;
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (signal.aborted) return;
        // The stream ended: reconnect from the checkpoint.
        this.#connection = { ...this.#connection, phase: 'reconnecting' };
        this.#publish(true);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof FrameError)
          return this.#reloadRequired('The session stream sent something this page cannot read. Reload to continue.');
        if (error instanceof Term2ApiError) {
          if (remote && error.status === 400)
            return this.#reloadRequired('Update Term2 on your computer.');
          if (error.status === 410 || error.code === 'cursor_compacted' || error.code === 'replay_unavailable')
            return this.#reloadRequired('This session can no longer be resumed from here. Reload to load its current state.');
          if ([401, 403, 404].includes(error.status)) {
            // A terminal error is shown even while a history replacement is held.
            this.#held = false;
            this.#connection = { phase: 'closed', error: error.message };
            this.#publish(true);
            return;
          }
        }
        this.#connection = { ...this.#connection, phase: 'reconnecting', error: 'Connection interrupted; retrying.' };
        this.#publish(true);
      } finally {
        attempt.release();
      }
      // The network coming back (or the page waking) retries now and restarts the backoff.
      const woken = await waitToReconnect(delay, signal);
      delay = woken ? BACKOFF_BASE : Math.min(MAX_RECONNECT_DELAY, delay * 2);
    }
  }
  #reloadRequired(message: string): void {
    this.#controller?.abort();
    this.#connection = { ...this.#connection, phase: 'reload_required', error: message };
    this.#held = false;
    this.#publish(true);
  }
}
