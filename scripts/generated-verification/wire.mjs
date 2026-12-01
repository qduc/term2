import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { DirectProjection } from '../../src/protocol/projection.ts';
import { initialDirectState, reduceDirectFact } from '../../src/session/state.ts';
import { EventEmitter } from 'node:events';
import { DirectEventQueue, directBatch } from '../../src/host/in-process-direct-queue.ts';
import { directWireV2EventStream } from '../../src/host/server-sse.ts';
import { ServerInteractions } from '../../src/host/server-interactions.ts';
import { present } from '../../web-client/lib/term2/present.ts';

/*
 * Reload equals live, where two producers of the same state still exist.
 *
 * wire.frames-round-trip: a generated session is projected by the real DirectProjection, framed as
 * direct-wire-v2 exactly as the gateway frames it, sent through JSON, and folded by the browser's copy of the
 * fold (web-client/lib/term2/generated/wire-fold.js). After every frame the browser's state must equal the
 * server's snapshot, seq included. It catches framing and batching mistakes, JSON-shape loss, and any state
 * the server holds outside the shared fold.
 *
 * wire.snapshot-is-fold: the server's resynchronisation (snapshotDirectState, the second producer of a
 * snapshot, which the TUI relies on too) does not change accepted state that the fold already produced. At every
 * cut, a projection that folded updates 1..k is synchronized with the Session state built from the same facts;
 * the accepted part of its snapshot must not move. Fields that only rebuild from Session state are really
 * checked. For fold-owned settlement, use terminal facts and native messages at their cuts as the oracle, and
 * deliberately pass a stale capture to verify it cannot replace the fold's results.
 *
 * web.present-reuse: the browser's present() (web-client/lib/term2/present.ts) is deterministic, never mutates
 * the snapshot, and after one more publication changes the identity of at most the turns it touched (including the
 * turn holding a notice it added or changed), so one streaming delta re-renders one turn.
 *
 * Bounds: at most 30 commands per case, no model, network or filesystem.
 */

const bundle = fileURLToPath(new URL('../../web-client/lib/term2/generated/wire-fold.js', import.meta.url));
let browserFold;
async function loadBrowserFold() {
  if (!existsSync(bundle)) throw new Error('Missing the browser fold bundle: run `node scripts/build-web-fold.mjs`.');
  browserFold ??= await import(bundle);
  return browserFold;
}

const SESSION = 'conv_property';
const WORKSPACE = { root: '/property-workspace', access: 'read_write', target: 'local' };
const MODEL = { provider: 'property', model: 'property-model' };

const text = fc.string({ minLength: 1, maxLength: 12 });
const command = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('prompt'), text }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('delta'), text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('message'), text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('reasoning'), text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('reasoning_live'), text }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('tool'), text }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('tool_start') }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('tool_finish'), text, isError: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('tool_progress'), text }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('usage'),
      input: fc.integer({ min: 0, max: 5000 }),
      output: fc.integer({ min: 0, max: 5000 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('end'), outcome: fc.constantFrom('completed', 'failed', 'cancelled') }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('silent'), text }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('rewind') }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('retry') }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('branch') }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('continue_task') }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('bg_complete'), text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('bg_deliver') }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('branch_child'),
      child: fc.constantFrom('delta', 'message', 'tool', 'tool_start', 'tool_finish', 'usage', 'end'),
      text,
    }),
  },
);
export const sessionCommands = fc.array(command, { minLength: 1, maxLength: 30, size: 'max' });

/**
 * Turns generated commands into the Session updates a real session would publish, in order: accepted facts
 * with increasing seq and live transients. A command that needs something first gets it first (a turn for a
 * delta, a start for a tool that finishes, a branch for a child event), so most commands produce facts and
 * every script is one a session could produce.
 */
export function sessionUpdates(commands) {
  const updates = [];
  let seq = 0;
  let position = 0;
  let turnCount = 0;
  let turn = null; // { id, step, drafting, tools: [{ executionId, callId, toolName, started, finished }] }
  const branches = [];
  const bgTasks = []; // { taskId, parentTurnId, finished }
  const pendingNotices = []; // noticeId[]
  // Provider history items of each root turn, in order, for a rewind to keep.
  let history = [];
  const fact = (value) =>
    updates.push({
      type: 'fact',
      position: ++position,
      seq: ++seq,
      at: `2026-11-26T00:00:${String(seq % 60).padStart(2, '0')}.000Z`,
      fact: value,
    });
  const transient = (event) => updates.push({ type: 'transient', position: ++position, event });
  const item = (turnId, value, extra = {}) => fact({ type: 'item', turnId, item: value, ...extra });
  const usage = (input, output) => ({ inputTokens: input, outputTokens: output, cachedInputTokens: 0 });

  // A turn script shared by the root and by branches: the same commands, emitted through `emit`.
  const step = (state, kind, c, emit, idPrefix) => {
    const nextTool = state.tools.find((tool) => !tool.started) ?? state.tools.find((tool) => !tool.finished);
    switch (kind) {
      case 'delta':
        emit({ type: 'text_delta', turnId: state.id, delta: c.text, modelStep: state.step });
        state.drafting = true;
        return;
      case 'message': {
        emit({
          type: 'item',
          turnId: state.id,
          modelStep: state.step,
          item: {
            type: 'assistant_message',
            id: `${idPrefix}-asst-${state.step}`,
            content: [{ type: 'text', text: c.text }],
          },
        });
        state.drafting = false;
        state.step += 1;
        return;
      }
      case 'tool': {
        const n = state.tools.length + 1;
        const tool = {
          executionId: `${idPrefix}-exec-${n}`,
          callId: `${idPrefix}-call-${n}`,
          toolName: 'shell',
          step: state.step,
          started: false,
          finished: false,
        };
        state.tools.push(tool);
        emit({
          type: 'item',
          turnId: state.id,
          executionId: tool.executionId,
          modelStep: state.step,
          item: {
            type: 'tool_call',
            id: `${idPrefix}-call-item-${n}`,
            callId: tool.callId,
            toolName: 'shell',
            input: { command: c.text },
          },
        });
        return;
      }
      case 'tool_start':
        if (!nextTool || nextTool.started) return;
        nextTool.started = true;
        emit({
          type: 'tool_started',
          turnId: state.id,
          executionId: nextTool.executionId,
          callId: nextTool.callId,
          toolName: nextTool.toolName,
          input: { command: 'x' },
        });
        return;
      case 'tool_finish':
        if (!nextTool || nextTool.finished) return;
        if (!nextTool.started) step(state, 'tool_start', c, emit, idPrefix);
        nextTool.finished = true;
        emit({
          type: 'tool_finished',
          turnId: state.id,
          executionId: nextTool.executionId,
          result: { output: c.text, isError: Boolean(c.isError) },
        });
        return;
      case 'usage':
        emit({ type: 'usage', turnId: state.id, modelStep: state.step, usage: usage(c.input ?? 7, c.output ?? 3) });
        return;
      case 'end':
        emit({
          type: 'turn_ended',
          turnId: state.id,
          outcome: c.outcome ?? 'completed',
          ...(c.outcome === 'failed'
            ? { error: { kind: 'provider', message: 'scripted failure', retryable: false } }
            : {}),
        });
        state.ended = true;
        return;
    }
  };

  const startTurn = (prompt) => {
    turnCount += 1;
    turn = { id: `turn-${turnCount}`, step: 1, drafting: false, tools: [], ended: false };
    const input = { type: 'user_message', id: `user-${turnCount}`, content: [{ type: 'text', text: prompt }] };
    history.push({ turnId: turn.id, item: input });
    fact({ type: 'turn_started', turnId: turn.id, input: [input] });
  };
  // Root facts that carry a history item record it, so a rewind can keep exactly the earlier turns.
  const rootFact = (value) => {
    if (value.type === 'item' && value.display !== false && value.item.type !== 'tool_call')
      history.push({ turnId: value.turnId, item: value.item });
    fact(value);
  };
  const ensureTurn = () => {
    if (!turn || turn.ended) startTurn('continue');
  };
  const startBranch = (previous) => {
    ensureTurn();
    const n = branches.length + 1;
    const branch = {
      branchId: `branch-${n}`,
      taskId: previous?.taskId ?? `task-${n}`,
      epoch: previous ? previous.epoch + 1 : 1,
      id: `branch-turn-${n}`,
      step: 1,
      drafting: false,
      tools: [],
      ended: false,
    };
    branches.push(branch);
    // A subagent is a task first: Session accepts the task, then its branch.
    fact({
      type: 'task_started',
      mode: 'background',
      task: {
        taskId: branch.taskId,
        epoch: branch.epoch,
        sessionId: SESSION,
        kind: 'subagent',
        label: 'subtask',
        role: 'worker',
        parentTurnId: turn.id,
        startedAt: n,
      },
    });
    fact({
      type: 'branch_started',
      branchId: branch.branchId,
      taskId: branch.taskId,
      turnId: branch.id,
      parentTurnId: turn.id,
      rootTurnId: turn.id,
      input: [{ type: 'user_message', id: `branch-input-${n}`, content: [{ type: 'text', text: 'subtask' }] }],
    });
    return branch;
  };

  for (const c of commands) {
    if (c.kind === 'prompt') {
      if (turn && !turn.ended) step(turn, 'end', { outcome: 'completed' }, fact, turn.id);
      startTurn(c.text);
      continue;
    }
    if (c.kind === 'bg_complete') {
      ensureTurn();
      const n = bgTasks.length + 1;
      const taskId = `bg-shell-${n}`;
      const noticeId = `task:${taskId}:finished`;
      bgTasks.push({ taskId, parentTurnId: turn.id, finished: true });
      fact({
        type: 'task_started',
        mode: 'background',
        task: {
          taskId,
          sessionId: SESSION,
          kind: 'shell',
          label: `cmd-${n} ${c.text}`,
          input: `cmd-${n} ${c.text}`,
          parentTurnId: turn.id,
          startedAt: seq,
        },
      });
      fact({
        type: 'task_finished',
        taskId,
        at: seq,
        result: { kind: 'completed', value: `done-${n}` },
      });
      fact({
        type: 'background_notice_enqueued',
        notice: { id: noticeId, kind: 'completion', taskIds: [taskId], text: `done-${n}` },
      });
      pendingNotices.push(noticeId);
      continue;
    }
    if (c.kind === 'bg_deliver') {
      if (!pendingNotices.length) continue;
      const notificationIds = pendingNotices.splice(0, pendingNotices.length);
      if (turn && !turn.ended) {
        // Mid-turn injection into the running turn.
        fact({
          type: 'background_notices_delivered',
          clientRequestId: `inject_${seq + 1}`,
          turnId: turn.id,
          notificationIds,
          injected: { messageId: `background:${seq + 1}`, text: 'delivered' },
        });
      } else {
        // Idle drain into a new silent turn: delivery precedes turn_started.
        turnCount += 1;
        turn = { id: `turn-${turnCount}`, step: 1, drafting: false, tools: [], ended: false };
        fact({
          type: 'background_notices_delivered',
          clientRequestId: `drain_${seq + 1}`,
          turnId: turn.id,
          notificationIds,
        });
        fact({ type: 'turn_started', turnId: turn.id, input: [] });
      }
      continue;
    }
    if (c.kind === 'branch' || c.kind === 'continue_task') {
      const currentRuns = new Map(branches.map((branch) => [branch.taskId, branch]));
      const previous = c.kind === 'continue_task' && [...currentRuns.values()].find((branch) => branch.ended);
      startBranch(previous || undefined);
      continue;
    }
    if (c.kind === 'rewind' || c.kind === 'retry') {
      // Back to before the latest turn: its messages leave the transcript, earlier turns stay.
      if (!turn) continue;
      if (!turn.ended) step(turn, 'end', { outcome: 'completed' }, rootFact, turn.id);
      const dropped = turn.id;
      const input = history.findLastIndex((entry) => entry.turnId === dropped && entry.item.type === 'user_message');
      if (input < 0) continue;
      history = history.slice(0, c.kind === 'rewind' ? input : input + 1);
      fact({
        type: 'history_replaced',
        reason: c.kind === 'retry' ? 'retry_turn' : 'rewind',
        ...(c.kind === 'retry' ? { supersededTurnId: dropped } : {}),
        history: history.map((entry) => entry.item),
      });
      if (c.kind === 'retry') {
        turn = { id: `turn-${++turnCount}`, step: 1, drafting: false, tools: [], ended: false };
        fact({
          type: 'turn_started',
          turnId: turn.id,
          input: [],
          retryContext: { sourceTurnId: dropped, throughItemId: history.at(-1).item.id },
        });
      }
      // Session publishes its state right after a history-replacing command; clients take that snapshot.
      updates.push({ type: 'state', position: ++position, state: sessionStateAfter(updates) });
      continue;
    }
    if (c.kind === 'branch_child') {
      const branch = branches.filter((entry) => !entry.ended).at(-1) ?? startBranch();
      const child =
        c.child === 'end' ? { outcome: 'completed' } : c.child === 'usage' ? { input: c.text.length, output: 1 } : c;
      step(
        branch,
        c.child,
        child,
        (value) => fact({ type: 'branch_event', branchId: branch.branchId, fact: value }),
        branch.branchId,
      );
      if (branch.ended)
        fact({
          type: 'task_finished',
          taskId: branch.taskId,
          at: seq,
          result: { kind: 'completed', value: 'subtask done' },
        });
      continue;
    }
    ensureTurn();
    switch (c.kind) {
      case 'reasoning':
        // The runtime delivers a step's reasoning before that step's tool calls (both at completion).
        if (turn.tools.some((tool) => tool.step === turn.step)) break;
        rootFact({
          type: 'item',
          turnId: turn.id,
          modelStep: turn.step,
          item: { type: 'reasoning', id: `reasoning-${turn.id}-${turn.step}`, summary: c.text },
        });
        break;
      case 'reasoning_live':
        transient({ type: 'reasoning_delta', delta: c.text });
        break;
      case 'tool_progress': {
        const running = turn.tools.find((tool) => tool.started && !tool.finished);
        if (running) transient({ type: 'tool_progress', executionId: running.executionId, chunk: c.text });
        else step(turn, 'tool', c, fact, turn.id);
        break;
      }
      case 'silent':
        // Accepted but never shown: advances seq and projects to no event (an empty accepted frame).
        item(
          turn.id,
          { type: 'assistant_message', id: `hidden-${seq + 1}`, content: [{ type: 'text', text: c.text }] },
          { display: false },
        );
        break;
      default:
        step(turn, c.kind, c, rootFact, turn.id);
    }
  }
  return updates;
}

/**
 * What a fresh connection receives: the gateway's own direct-wire-v2 stream (server-sse.ts) is run against an
 * in-memory connection and response, and its SSE text is parsed back into frames. Each frame is paired with
 * the server's snapshot at that point: frame 0 is the opening snapshot, frame n follows update n.
 */
export async function streamFrames(updates) {
  const projection = DirectProjection.forReplay(initialDirectState(SESSION, WORKSPACE, MODEL));
  const queue = new DirectEventQueue(() => undefined);
  let ordinal = 0;
  const connection = {
    sessionId: SESSION,
    get snapshot() {
      return projection.snapshot;
    },
    events: queue,
    batches: () => queue.batches(),
    cut: () => ({ snapshot: projection.snapshot, ordinal }),
    send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
    close: () => queue.close(),
  };
  const result = directWireV2EventStream(connection, new ServerInteractions());
  assert.ok(result?.stream, 'direct-wire-v2 stream is unavailable for a batching connection');
  let text = '';
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    write(chunk) {
      text += chunk;
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
  const request = Object.assign(new EventEmitter(), { aborted: false });
  // start() reads the opening cut synchronously, before any update below is published.
  const done = result.stream.start(response, request);
  const snapshots = [projection.snapshot];
  // Let the stream write each frame before the next publication, as a live connection would.
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  for (const update of updates) {
    queue.push(directBatch(update, projection.update(update), ++ordinal));
    snapshots.push(projection.snapshot);
    await settle();
  }
  // Closing drops unread frames (a disconnect), so it waits until every frame above was written.
  queue.close();
  await done;
  const frames = text
    .split('\n\n')
    .filter((block) => block.includes('data: '))
    .map((block) => {
      const field = (name) =>
        block
          .split('\n')
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2);
      return { event: field('event'), id: field('id'), data: JSON.parse(field('data')) };
    });
  assert.equal(frames.length, snapshots.length, 'one frame per publication, plus the opening snapshot');
  return frames.map((frame, index) => ({ ...frame, snapshot: snapshots[index] }));
}

/** What the browser's store does with one frame: fold its events, then hold the accepted checkpoint. */
export function foldFrame(reduceWireEvent, state, frame) {
  let next = state;
  for (const event of frame.events) next = next === null ? event.payload.snapshot : reduceWireEvent(next, event);
  if (frame.kind === 'accepted') next = { ...next, seq: frame.seq };
  return next;
}

/**
 * A snapshot without what live (seq null) events write, read off the fold's cases: thinking, reasoning and its
 * identity (reasoning_started/delta), live reasoning, retry and its notice (retrying), the memory notice
 * (automatic_memory_notice), reviewingApprovals (approval_review), Codex quotas (codex_quota), lastError (error),
 * tool progress (tool_progress) and task progress (task_progress). A failure on any other field is a defect in
 * snapshotDirectState or the fold, not a reason to grow this list.
 */
const LIVE_NOTICE_KINDS = new Set(['retrying', 'automatic_memory']);
export function acceptedPart(snapshot) {
  const {
    thinking: _thinking,
    reasoning: _reasoning,
    reasoningIdentity: _reasoningIdentity,
    liveReasoning: _liveReasoning,
    retry: _retry,
    reviewingApprovals: _reviewingApprovals,
    codexQuota: _codexQuota,
    codexFiveHourQuota: _codexFiveHourQuota,
    lastError: _lastError,
    ...accepted
  } = JSON.parse(JSON.stringify(snapshot));
  return {
    ...accepted,
    notices: accepted.notices.filter((notice) => !LIVE_NOTICE_KINDS.has(notice.kind)),
    tools: accepted.tools.map(({ progress: _progress, ...tool }) => tool),
    tasks: accepted.tasks.map(
      ({ progress: _progress, lastActivityAt: _at, lastObservation: _observation, text: _text, ...task }) => task,
    ),
  };
}

/** The Session state the same accepted facts build, as Session would hand it to a state publication. */
function sessionStateAfter(updates) {
  let state = initialDirectState(SESSION, WORKSPACE, MODEL);
  for (const update of updates) if (update.type === 'fact') state = reduceDirectFact(state, update.fact, update.seq);
  return state;
}

/** JSON is what crosses the wire; compare the server's snapshot as the browser would receive it. */
const asSent = (value) => JSON.parse(JSON.stringify(value));

/** Read settled root facts directly, using native message state at each terminal, not the wire result. */
function expectedRootResults(updates) {
  const facts = updates.flatMap((update) => (update.type === 'fact' ? [update.fact] : []));
  const acceptedItems = new Set(
    facts.flatMap((fact) => (fact.type === 'item' && fact.item.type === 'assistant_message' ? [fact.item.id] : [])),
  );
  // Generated retries always name the source; old logs are covered by the persisted host check.
  const retried = new Set(
    facts.flatMap((fact) => (fact.type === 'history_replaced' && fact.supersededTurnId ? [fact.supersededTurnId] : [])),
  );
  let native = initialDirectState(SESSION, WORKSPACE, MODEL);
  return facts.flatMap((fact) => {
    native = reduceDirectFact(native, fact);
    if (fact.type !== 'turn_ended') return [];
    const { type: _type, ...terminal } = fact;
    const messages = native.messages.filter((message) => message.turnId === fact.turnId);
    return [
      {
        terminal: { ...terminal, ...(retried.has(fact.turnId) ? { retried: true } : {}) },
        ids: messages.map((message) => message.id),
        finalText:
          fact.outcome === 'completed'
            ? messages
                .findLast(
                  (message) =>
                    message.role === 'assistant' && acceptedItems.has(message.id) && !message.presentation?.withdrawn,
                )
                ?.content.map((part) => part.text)
                .join('') ?? null
            : null,
      },
    ];
  });
}

function assertAcceptedSettlement(visible, native, rootResults) {
  assert.deepEqual(
    asSent(
      visible.turnResults.map(({ messages, finalText, ...terminal }) => ({
        terminal,
        ids: messages.map((message) => message.id),
        finalText,
      })),
    ),
    asSent(rootResults),
  );
  assert.equal(visible.terminal?.turnId, native.terminal?.turnId);
  const tasks = visible.tasks.filter((task) => task.result);
  assert.deepEqual(
    visible.tasks.map((task) => task.id),
    native.tasks.map((task) => task.taskId),
  );
  assert.deepEqual(
    asSent(tasks.map(({ id, status, completedAt, result, text }) => ({ id, status, completedAt, result, text }))),
    asSent(
      native.tasks
        .filter((task) => task.result)
        .map((task) => ({
          id: task.taskId,
          status: task.status,
          completedAt: task.completedAt,
          result: { kind: task.result.kind, output: task.result.value },
          text: task.result.value,
        })),
    ),
  );
}

export const wireProperties = [
  {
    name: 'wire.frames-round-trip',
    property: fc.asyncProperty(sessionCommands, async (commands) => {
      const { reduceWireEvent } = await loadBrowserFold();
      let state = null;
      for (const [index, { event, id, data: frame, snapshot }] of (
        await streamFrames(sessionUpdates(commands))
      ).entries()) {
        assert.equal(frame.format, 'direct-wire-v2');
        assert.equal(event, frame.kind, 'the SSE event name is the frame kind');
        assert.equal(
          id,
          frame.kind === 'live' || frame.seq === null ? undefined : String(frame.seq),
          'SSE id is the cut',
        );
        state = foldFrame(reduceWireEvent, state, frame);
        assert.deepEqual(
          asSent(state),
          asSent(snapshot),
          `browser fold differs from the server after frame ${index} (${frame.kind})`,
        );
      }
    }),
  },
  {
    name: 'web.present-reuse',
    property: fc.property(sessionCommands, (commands) => {
      const projection = DirectProjection.forReplay(initialDirectState(SESSION, WORKSPACE, MODEL));
      const live = { phase: 'live', error: null };
      const none = new Map();
      let previousSnapshot = projection.snapshot;
      let previousView = present(SESSION, previousSnapshot, none, live);
      for (const [index, update] of sessionUpdates(commands).entries()) {
        const events = projection.update(update);
        const snapshot = projection.snapshot;
        const before = JSON.stringify(snapshot);
        const view = present(SESSION, snapshot, none, live, previousView);
        assert.equal(JSON.stringify(snapshot), before, `present mutated the snapshot at update ${index}`);
        assert.deepEqual(
          present(SESSION, snapshot, none, live),
          view,
          `present is not deterministic at update ${index}`,
        );
        const touched = new Set(
          [
            ...events.map((event) => event.turnId),
            previousSnapshot.activeTurnId,
            snapshot.activeTurnId,
            previousSnapshot.terminal?.turnId,
            snapshot.terminal?.turnId,
            ...(previousSnapshot.status !== snapshot.status
              ? previousView.turns.map((turn) => turn.turnId).slice(-1)
              : []),
          ].filter(Boolean),
        );
        for (const event of events) {
          if (event.type !== 'history_replaced') continue;
          if (event.payload.supersededTurnId) touched.add(event.payload.supersededTurnId);
          if (!event.payload.retainedMessageIds) continue;
          const retained = new Set(event.payload.retainedMessageIds);
          const retainedTurns = new Set();
          for (const message of previousSnapshot.messages)
            if (message.turnId) (retained.has(message.id) ? retainedTurns : touched).add(message.turnId);
          for (const block of previousSnapshot.reasoningBlocks ?? [])
            if (block.turnId && !retainedTurns.has(block.turnId)) touched.add(block.turnId);
        }
        // A notice renders inside the turn of the row it followed: a turn holding a notice this update added or
        // changed (by snapshot index, before and after) is touched too.
        const holding = (turns, id) => turns.find((turn) => turn.items.some((item) => item.id === id))?.turnId;
        snapshot.notices.forEach((notice, at) => {
          if (JSON.stringify(notice) === JSON.stringify(previousSnapshot.notices[at])) return;
          for (const turns of [view.turns, previousView.turns]) touched.add(holding(turns, `notice:${at}`));
        });
        // Rule 8: a step's accepted reasoning follows earlier steps' text and precedes its own.
        for (const turn of view.turns)
          for (const [at, item] of turn.items.entries()) {
            if (item.kind !== 'reasoning' || item.streaming || item.modelStep === undefined) continue;
            const misplaced = turn.items.some(
              (other, index) =>
                other.kind === 'text' &&
                other.modelStep !== undefined &&
                (index < at ? other.modelStep >= item.modelStep : other.modelStep < item.modelStep),
            );
            assert.ok(!misplaced, `reasoning ${item.id} is out of step order in ${turn.turnId} at update ${index}`);
          }
        // Causal order for background completion notices:
        //   - A task's completion card never renders before the turn that started it (nor above that turn's user message).
        //   - A mid-turn injected delivery (delivery.after set) renders inside its turn after its anchor, never in completionNoticesBefore.
        //   - A pre-turn delivery (delivery.after unset) renders in completionNoticesBefore when its turn is visible.
        const flatOrder = [];
        for (const turn of view.turns) {
          for (const notice of turn.completionNoticesBefore ?? [])
            flatOrder.push({ kind: 'completion_before', id: notice.id, turnId: turn.turnId });
          if (turn.userMessageId)
            flatOrder.push({ kind: 'row', key: `message:${turn.userMessageId}`, turnId: turn.turnId });
          for (const item of turn.items ?? []) {
            if (item.kind === 'completion')
              flatOrder.push({ kind: 'completion_inline', id: item.notice.id, turnId: turn.turnId });
            else if (item.kind === 'tool')
              flatOrder.push({ kind: 'row', key: `tool:${item.executionId}`, turnId: turn.turnId });
            else if (item.kind === 'text' || item.kind === 'user')
              flatOrder.push({ kind: 'row', key: `message:${item.id}`, turnId: turn.turnId });
          }
        }
        for (const notice of view.session?.tailCompletionNotices ?? [])
          flatOrder.push({ kind: 'completion_tail', id: notice.id, turnId: null });
        const turnFirstRow = new Map();
        const rowPos = new Map();
        flatOrder.forEach((entry, pos) => {
          if (entry.kind === 'row') {
            if (!turnFirstRow.has(entry.turnId)) turnFirstRow.set(entry.turnId, pos);
            rowPos.set(entry.key, pos);
          }
        });
        const deliveries = snapshot.notifications?.deliveries ?? [];
        const visibleTurnIds = new Set(view.turns.map((turn) => turn.turnId));
        for (const notice of snapshot.notifications?.notices ?? []) {
          if (notice.kind !== 'completion') continue;
          const delivery = deliveries.find((item) => item.notificationIds.includes(notice.id));
          const renderedPos = flatOrder.findIndex(
            (entry) =>
              (entry.kind === 'completion_before' ||
                entry.kind === 'completion_inline' ||
                entry.kind === 'completion_tail') &&
              entry.id === notice.id,
          );
          if (delivery?.after !== undefined) {
            if (!visibleTurnIds.has(delivery.turnId)) {
              assert.equal(
                renderedPos,
                -1,
                `rewound mid-turn completion ${notice.id} leaked into transcript at update ${index}`,
              );
              continue;
            }
            const rendered = flatOrder[renderedPos];
            assert.equal(
              rendered?.kind,
              'completion_inline',
              `mid-turn completion ${notice.id} must render inline inside ${delivery.turnId}, got ${rendered?.kind} at update ${index}`,
            );
            assert.equal(rendered.turnId, delivery.turnId);
            const anchorPos = rowPos.get(delivery.after);
            if (anchorPos !== undefined) {
              assert.ok(
                renderedPos > anchorPos,
                `mid-turn completion ${notice.id} rendered before its anchor ${delivery.after} at update ${index}`,
              );
            }
          } else if (delivery && visibleTurnIds.has(delivery.turnId)) {
            const rendered = flatOrder[renderedPos];
            assert.equal(
              rendered?.kind,
              'completion_before',
              `pre-turn completion ${notice.id} must render before ${delivery.turnId}, got ${rendered?.kind} at update ${index}`,
            );
            assert.equal(rendered.turnId, delivery.turnId);
          }
          const task = snapshot.tasks.find((item) => notice.taskIds.includes(item.id));
          const parentStart = task?.parentTurnId ? turnFirstRow.get(task.parentTurnId) : undefined;
          if (renderedPos >= 0 && parentStart !== undefined) {
            assert.ok(
              renderedPos > parentStart,
              `completion ${notice.id} rendered before its parent turn ${task.parentTurnId} started at update ${index}`,
            );
          }
        }
        const earlier = new Map(previousView.turns.map((turn) => [turn.turnId, turn]));
        // A state publication installs a whole new snapshot (new objects throughout): every turn may be rebuilt.
        if (update.type !== 'state')
          for (const turn of view.turns)
            if (!touched.has(turn.turnId) && earlier.has(turn.turnId))
              assert.equal(
                turn,
                earlier.get(turn.turnId),
                `turn ${turn.turnId} was rebuilt by update ${index} that did not touch it`,
              );
        previousSnapshot = snapshot;
        previousView = view;
      }
    }),
  },
  {
    name: 'wire.snapshot-is-fold',
    property: fc.property(sessionCommands, (commands) => {
      const updates = sessionUpdates(commands);
      for (let cut = 1; cut <= updates.length; cut += 1) {
        const projection = DirectProjection.forReplay(initialDirectState(SESSION, WORKSPACE, MODEL));
        const prefix = updates.slice(0, cut);
        for (const update of prefix) projection.update(update);
        const native = sessionStateAfter(prefix);
        const folded = acceptedPart(projection.snapshot);
        const rootResults = expectedRootResults(prefix);
        assertAcceptedSettlement(projection.snapshot, native, rootResults);
        projection.synchronize({ ...native, terminal: null, tasks: [] });
        const synced = projection.snapshot;
        assertAcceptedSettlement(synced, native, rootResults);
        assert.deepEqual(acceptedPart(synced), folded, `synchronizing at cut ${cut} changed accepted state`);
        if (prefix.at(-1).type === 'fact' && prefix.at(-1).fact.type === 'history_replaced') {
          const turnsWithMessages = new Set(synced.messages.map((message) => message.turnId).filter(Boolean));
          for (const block of synced.reasoningBlocks ?? [])
            assert.ok(turnsWithMessages.has(block.turnId), `reasoning ${block.messageId} outlived its rewound turn`);
        }
      }
    }),
  },
];
