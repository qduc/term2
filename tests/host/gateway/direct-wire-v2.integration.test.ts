import http from 'node:http';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { connectRemoteDirectHost } from '../../../src/app/daemon/connect-daemon-host.js';
import { DaemonRpc } from '../../../src/host/daemon/daemon-rpc.js';
import { DaemonUnixServer } from '../../../src/host/daemon/daemon-unix.js';
import { GlobalMutationCoordinator } from '../../../src/host/daemon/global-mutations.js';
import { createSessionIndex } from '../../../src/host/daemon/session-index.js';
import { UnixRpcClient } from '../../../src/host/daemon/unix-rpc-client.js';
import { createDirectInProcessHost, type DirectHost, type Principal } from '../../../src/host/in-process-direct.js';
import { DirectAttachment } from '../../../src/host/in-process-direct-attachment.js';
import type { WireEventBatch } from '../../../src/host/in-process-direct-queue.js';
import { directReplayView } from '../../../src/host/in-process-direct-replay.js';
import type { DirectConnection, DirectReplayConnection } from '../../../src/host/in-process-direct-types.js';
import type { GatewayAssertionClaims } from '../../../src/host/server-contracts.js';
import { createDirectServerHost } from '../../../src/host/server.js';
import { ServerInteractions } from '../../../src/host/server-interactions.js';
import { directWireV2EventStream } from '../../../src/host/server-sse.js';
import { DirectServerTransport } from '../../../src/host/server-transport.js';
import { CLIENT_API_TASK_TEXT_DELTA, type UnixEventFrame } from '../../../src/protocol/client-api/client-api-schema.js';
import { reduceWireEvent } from '../../../src/protocol/reducer.js';
import type { WireEvent, WireSnapshot } from '../../../src/protocol/wire.js';
import type { DirectTaskId } from '../../../src/session/background/background-types.js';
import type { DirectSession, DirectSessionUpdate } from '../../../src/session/facade-types.js';
import type { Fact } from '../../../src/session/facts.js';
import type { ExecutionId } from '../../../src/tools/index.js';
import { projectSnapshot } from '../../../src/clients/tui/projection.js';
import { deriveSnapshotSummary } from '../../../src/host/server-projection.js';
import { INTERRUPTED_BEFORE_START } from '../../../src/session/replay/replay-active-turn.js';
import { initialDirectState, interruptedDirectState, reduceDirectFact } from '../../../src/session/state.js';
// The browser's present(), loaded at the runtime boundary like the other web-client modules gateway tests read.
const { present } = await import(new URL('../../../web-client/lib/term2/present.ts', import.meta.url).href);

/**
 * The direct-wire-v2 stream over real HTTP: a scripted Session behind the real attachment, the real encoder and
 * the real Unix-socket transport. A client folds every frame with the shared fold, as the browser does, and
 * must end with the server's own snapshot. Built on the acceptance example in
 * docs/plans/web-client/web-transcript-single-source-spec.md, section 3 (without its steer, which needs a
 * real queue; the browser steer flow covers that).
 */

const SESSION = 'conv_direct_wire';
const AT = '2026-11-26T00:00:00.000Z';
/** Fixture facts use plain strings where production brands its ids. */
const fact = (value: unknown) => value as Fact;
const user = (id: string, text: string) => ({ type: 'user_message', id, content: [{ type: 'text', text }] } as const);

/** Section 3's facts, in order. `live` marks a transient; everything else is an accepted fact. */
type ScriptStep = { fact: Fact; at?: string } | { live: Extract<DirectSessionUpdate, { type: 'transient' }>['event'] };
const SCRIPT: ScriptStep[] = [
  { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'first prompt')] }) },
  { live: { type: 'reasoning_delta', delta: 'Plan' } },
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      modelStep: 1,
      item: { type: 'reasoning', id: 'rs-1', summary: 'Plan: read the file.' },
    }),
  },
  { fact: fact({ type: 'text_delta', turnId: 'turn-1', modelStep: 1, delta: 'Let me ' }) },
  { fact: fact({ type: 'text_delta', turnId: 'turn-1', modelStep: 1, delta: 'look.' }) },
  // A client connecting here sees the draft "Let me look." in its opening snapshot.
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      modelStep: 1,
      item: { type: 'assistant_message', id: 'asst-1', content: [{ type: 'text', text: 'Let me look.' }] },
    }),
  },
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      modelStep: 1,
      executionId: 'exec-1',
      item: { type: 'tool_call', id: 'call-item-1', callId: 'call-1', toolName: 'shell', input: { command: 'ls' } },
    }),
  },
  {
    fact: fact({
      type: 'tool_started',
      turnId: 'turn-1',
      executionId: 'exec-1',
      callId: 'call-1',
      toolName: 'shell',
      input: { command: 'ls' },
    }),
  },
  { live: { type: 'tool_progress', executionId: 'exec-1' as ExecutionId, chunk: 'a.txt\n' } },
  {
    fact: fact({
      type: 'tool_finished',
      turnId: 'turn-1',
      executionId: 'exec-1',
      result: { output: 'a.txt\nb.txt', isError: false },
    }),
  },
  {
    fact: fact({
      type: 'usage',
      turnId: 'turn-1',
      modelStep: 1,
      usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
    }),
  },
  // Accepted but not shown: an empty accepted frame that still moves the client's checkpoint.
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      display: false,
      item: { type: 'assistant_message', id: 'hidden-1', content: [{ type: 'text', text: 'internal' }] },
    }),
  },
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      modelStep: 2,
      item: { type: 'assistant_message', id: 'asst-2', content: [{ type: 'text', text: 'Two files.' }] },
    }),
  },
  { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'completed' }) },
  { fact: fact({ type: 'turn_started', turnId: 'turn-2', input: [user('user-2', 'second prompt')] }) },
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-2',
      modelStep: 1,
      executionId: 'exec-2',
      item: { type: 'tool_call', id: 'call-item-2', callId: 'call-2', toolName: 'shell', input: { command: 'false' } },
    }),
  },
  {
    fact: fact({
      type: 'tool_started',
      turnId: 'turn-2',
      executionId: 'exec-2',
      callId: 'call-2',
      toolName: 'shell',
      input: { command: 'false' },
    }),
  },
  {
    fact: fact({
      type: 'tool_finished',
      turnId: 'turn-2',
      executionId: 'exec-2',
      result: { output: 'exit 1', isError: true },
    }),
  },
  {
    fact: fact({
      type: 'turn_ended',
      turnId: 'turn-2',
      outcome: 'failed',
      error: { kind: 'rate_limit', message: '429 slow down', retryable: true },
    }),
  },
  // A result whose call this session never accepted: kept as unmatched evidence, never a tool card (rule 5).
  {
    fact: fact({
      type: 'tool_finished',
      turnId: 'turn-2',
      executionId: 'orphan-exec',
      result: { output: 'retained output', isError: false },
    }),
  },
];
const ACCEPTED = SCRIPT.filter((step) => 'fact' in step).length;

/** A Session that publishes the script on demand and replays what it has accepted, as Session.captureFrom does. */
function scriptedSession(script: typeof SCRIPT = SCRIPT) {
  let state = initialDirectState(
    SESSION,
    { root: '/workspace', access: 'read_write', target: 'local' },
    { provider: 'p', model: 'm' },
  );
  const accepted: Extract<DirectSessionUpdate, { type: 'fact' }>[] = [];
  const listeners = new Set<(update: DirectSessionUpdate) => void>();
  let position = 0;
  let next = 0;
  let beforeReplay: (() => void) | undefined;
  const capture = (listener: (update: DirectSessionUpdate) => void) => {
    listeners.add(listener);
    return { state, position, seq: accepted.length, unsubscribe: () => listeners.delete(listener) };
  };
  const session = {
    id: SESSION,
    capture,
    captureFrom(_fromSeq: number, listener: (update: DirectSessionUpdate) => void) {
      const run = beforeReplay;
      beforeReplay = undefined;
      run?.();
      return { ...capture(listener), replay: [...accepted] };
    },
    acceptedSequence: () => accepted.length,
    lastHumanMessageAt: () => undefined,
  } as unknown as DirectSession;
  /** Publishes the next `count` steps of the script. */
  const publish = (count: number, deferDelivery = false) => {
    for (const step of script.slice(next, next + count)) {
      position += 1;
      let update: DirectSessionUpdate;
      if ('fact' in step) {
        const seq = accepted.length + 1;
        state = reduceDirectFact(state, step.fact, seq);
        update = { type: 'fact', position, seq, at: step.at ?? AT, fact: step.fact };
        accepted.push(update);
      } else update = { type: 'transient', position, event: step.live };
      if (deferDelivery) {
        const targets = [...listeners];
        queueMicrotask(() => {
          for (const listener of targets) if (listeners.has(listener)) listener(update);
        });
      } else for (const listener of listeners) listener(update);
    }
    next += count;
  };
  const synchronize = () => {
    const update = { type: 'state', position: ++position, state } as const;
    for (const listener of listeners) listener(update);
  };
  /** What a process restart publishes before recovery facts: the turn is gone, its calls are not. */
  const reopen = () => {
    state = interruptedDirectState(state, 'reopen');
    synchronize();
  };
  /** What a poisoned writer publishes: no accepted terminal, just Session state interrupted with its error. */
  const fault = (message: string) => {
    state = {
      ...state,
      status: 'interrupted',
      sessionFault: { turnId: state.activeTurnId, error: { kind: 'provider', message, retryable: false } },
    } as typeof state;
    synchronize();
  };
  return {
    session,
    publish,
    synchronize,
    fault,
    publishAtNextReplay: (count: number) => {
      beforeReplay = () => publish(count, true);
    },
    remaining: () => script.length - next,
    reopen,
  };
}

type Frame = {
  event: string;
  id?: string;
  data: { kind: string; seq?: number | null; events: WireEvent[]; interactions?: unknown; cause?: string };
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** Serves one connection's direct-wire-v2 stream over a Unix socket and reads its frames as they arrive. */
async function serve(connection: DirectConnection | DirectReplayConnection, compactTaskText = false) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'direct-wire-v2-'));
  const socketPath = path.join(directory, 'gateway.sock');
  const result = directWireV2EventStream(connection, new ServerInteractions(), compactTaskText);
  if (!result) throw new Error('direct-wire-v2 is unavailable for this connection');
  const transport = new DirectServerTransport({
    socketPath,
    authentication: { verify: () => ({ sub: 'owner', purpose: 'events_connect' } as GatewayAssertionClaims) },
    handler: async () => result,
  });
  await transport.start();
  cleanup.push(async () => {
    await transport.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return await readSse(socketPath, '/');
}

async function readSse(socketPath: string, url: string, cursor?: number) {
  const frames: (Frame & { bytes: number })[] = [];
  const waiting: { count: number; resolve: () => void }[] = [];
  let buffer = '';
  const { request, response } = await new Promise<{ request: http.ClientRequest; response: http.IncomingMessage }>(
    (resolve, reject) => {
      const request = http.get({
        socketPath,
        path: url,
        headers: {
          'x-term2-assertion': 'fixture',
          ...(cursor !== undefined ? { 'last-event-id': String(cursor) } : {}),
        },
      });
      request.on('error', reject);
      cleanup.push(async () => void request.destroy());
      request.once('response', (response) => {
        response.once('error', () => undefined); // Intentional disconnects can abort a partially read body.
        if (response.statusCode !== 200) reject(new Error(`expected SSE, got status ${response.statusCode}`));
        else resolve({ request, response });
      });
    },
  );
  response.setEncoding('utf8');
  response.on('data', (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const field = (name: string) =>
        block
          .split('\n')
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2);
      const data = field('data');
      if (data)
        frames.push({
          event: field('event')!,
          id: field('id'),
          data: JSON.parse(data),
          bytes: Buffer.byteLength(block) + 2,
        });
    }
    for (const waiter of waiting.filter((entry) => frames.length >= entry.count)) waiter.resolve();
  });
  /** Resolves when `count` frames have arrived; the timer only bounds the wait. */
  const until = async (count: number) => {
    if (frames.length < count) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => waiting.push({ count, resolve })),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error(`expected ${count} frames, got ${frames.length}`)), 5_000);
        }),
      ]).finally(() => clearTimeout(deadline));
    }
    return frames.slice(0, count);
  };
  return { response, until, disconnect: () => request.destroy() };
}

/** What the browser's store does: install the opening snapshot, fold every event, hold accepted checkpoints. */
function fold(frames: readonly Frame[], retained: WireSnapshot | null = null): WireSnapshot {
  let state = retained;
  for (const { data } of frames) {
    for (const event of data.events)
      state =
        state === null || event.type === 'snapshot'
          ? (event as Extract<WireEvent, { type: 'snapshot' }>).payload.snapshot
          : reduceWireEvent(state, event);
    if (data.kind === 'accepted') state = { ...state!, seq: data.seq! };
  }
  return state!;
}

const json = (value: unknown) => JSON.parse(JSON.stringify(value));

it('a client that connects mid-turn folds the opening snapshot and every later frame into the server snapshot', async () => {
  const { session, publish, remaining } = scriptedSession();
  // Four steps in, turn 1 is streaming its first reply as a draft.
  publish(4);
  const attachment = new DirectAttachment(session);
  cleanup.push(async () => attachment.close());
  const view = attachment.connect();
  // Published after this connection's queue exists but before its stream reads the cut: it is both queued and
  // in the opening snapshot, and must reach the client once (applied twice, the draft would read "look.look.").
  publish(1);
  const connection: DirectConnection = {
    sessionId: SESSION,
    get snapshot() {
      return view.snapshot;
    },
    events: view.events,
    batches: () => view.events.batches(),
    cut: view.cut,
    send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
    close: () => view.events.close(),
  };
  const { response, until } = await serve(connection);
  expect(response.headers['x-term2-event-format']).toBe('direct-wire-v2');
  expect(response.headers['x-term2-event-mode']).toBe('snapshot-live');

  const [opening] = await until(1);
  expect(opening!.event).toBe('snapshot');
  expect(opening!.id).toBe('4');
  const draft = opening!.data.events.at(-1) as Extract<WireEvent, { type: 'snapshot' }>;
  expect(draft.payload.snapshot.messages.filter((message) => message.draft).map((message) => message.text)).toEqual([
    'Let me look.',
  ]);

  const rest = remaining();
  publish(rest);
  const frames = await until(1 + rest);
  // One frame per publication after the cut, in order; nothing from before the cut is sent twice.
  expect(frames.slice(1).map((frame) => frame.event)).toEqual(
    SCRIPT.slice(5).map((step) => ('fact' in step ? 'accepted' : 'live')),
  );
  expect(frames.filter((frame) => frame.event === 'accepted').map((frame) => Number(frame.id))).toEqual(
    Array.from({ length: ACCEPTED - 4 }, (_, index) => index + 5),
  );
  // The hidden message is an empty accepted frame that still carries its seq.
  expect(frames.find((frame) => frame.data.kind === 'accepted' && frame.data.events.length === 0)?.id).toBe('10');

  const client = fold(frames);
  expect(json(client)).toEqual(json(view.snapshot));
  expect(client.seq).toBe(ACCEPTED);
  // Section 3's expectations that the snapshot carries today.
  const turn1 = client.messages.filter((message) => message.turnId === 'turn-1');
  expect(turn1.map((message) => [message.role, message.text])).toEqual([
    ['user', 'first prompt'],
    ['assistant', 'Let me look.'],
    ['assistant', 'Two files.'],
  ]);
  expect(client.tools.map((tool) => [tool.executionId, tool.status, tool.output, tool.isError])).toEqual([
    ['exec-1', 'completed', 'a.txt\nb.txt', false],
    ['exec-2', 'completed', 'exit 1', true],
  ]);
  // Reasoning keeps its place after a reload: rs-1 was said right after the opening prompt.
  expect(client.reasoningBlocks).toEqual([
    {
      messageId: 'rs-1',
      turnId: 'turn-1',
      modelStep: 1,
      text: 'Plan: read the file.',
      after: { kind: 'message', id: 'user-1' },
    },
  ]);
  // Live reasoning ended with its summary; per-reply usage is the turn's last report, and turn 2 reported none.
  expect(client.liveReasoning).toBeUndefined();
  expect(client.turnUsage).toEqual([
    { turnId: 'turn-1', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 } },
  ]);
  // Section 3's expected view, as the browser presents the folded snapshot (without the steer).
  const presented = present(SESSION, client, new Map(), { phase: 'live', error: null });
  const describe = (item: { kind: string; id?: string; executionId?: string }) =>
    `${item.kind} ${item.kind === 'tool' ? item.executionId : item.id}`;
  expect(presented.turns.map((turn: { turnId: string }) => turn.turnId)).toEqual(['turn-1', 'turn-2']);
  const [first, second] = presented.turns;
  expect(first.userText).toBe('first prompt');
  expect(first.items.map(describe)).toEqual(['reasoning rs-1', 'text asst-1', 'tool exec-1', 'text asst-2']);
  expect(first.commands).toMatchObject([{ callId: 'exec-1', status: 'completed', output: 'a.txt\nb.txt' }]);
  expect(first.usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
  expect(first.status).toBe('completed');
  expect(second.userText).toBe('second prompt');
  // The orphan result is a notice line where it arrived (after exec-2, as the TUI shows it), never a tool card.
  expect(second.items.map(describe)).toEqual(['tool exec-2', 'notice notice:0']);
  expect(second.items.at(-1)).toMatchObject({ kind: 'notice', text: 'Tool result orphan-exec: retained output' });
  expect(presented.session?.notices).toEqual([]);
  expect(client.unmatchedToolResults?.map((result) => result.executionId)).toEqual(['orphan-exec']);
  expect(second.commands.map((command: { callId: string }) => command.callId)).toEqual(['exec-2']);
  expect(second.commands).toMatchObject([{ callId: 'exec-2', status: 'failed', error: 'exit 1' }]);
  expect(second).toMatchObject({ status: 'failed', error: 'rate_limit', errorMessage: '429 slow down' });
  expect(second.usage).toBeUndefined();
  expect(client.turnResults?.map((result) => [result.turnId, result.outcome, result.error?.message])).toEqual([
    ['turn-1', 'completed', undefined],
    ['turn-2', 'failed', '429 slow down'],
  ]);
});

it('a snapshot carries the active turn start timestamp from its accepted fact and clears it when the turn ends', async () => {
  const firstStart = '2026-11-26T00:00:01.000Z';
  const secondStart = '2026-11-26T00:00:05.000Z';
  const timerScript: ScriptStep[] = [
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('timer-u1', 'first')] }), at: firstStart },
    { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'completed' }) },
    { fact: fact({ type: 'turn_started', turnId: 'turn-2', input: [user('timer-u2', 'second')] }), at: secondStart },
  ];
  const { session, publish } = scriptedSession(timerScript);
  publish(1);
  const live = new DirectAttachment(session);
  cleanup.push(async () => live.close());
  expect(live.snapshot.activeTurnId).toBe('turn-1');
  expect(live.snapshot.activeTurnStartedAt).toBe(firstStart);

  // A fresh attachment rebuilds the same timestamp from the accepted prefix.
  const replayed = new DirectAttachment(session);
  cleanup.push(async () => replayed.close());
  expect(replayed.snapshot.activeTurnStartedAt).toBe(firstStart);

  publish(1);
  expect(live.snapshot.activeTurnId).toBeNull();
  expect(live.snapshot.activeTurnStartedAt).toBeNull();

  publish(1);
  expect(live.snapshot.activeTurnId).toBe('turn-2');
  expect(live.snapshot.activeTurnStartedAt).toBe(secondStart);
  const replayedNext = new DirectAttachment(session);
  cleanup.push(async () => replayedNext.close());
  expect(replayedNext.snapshot.activeTurnStartedAt).toBe(secondStart);
});

it('a reconnect with a cursor gets the accepted tail, then the replay snapshot, and ends at the same state', async () => {
  const { session, publish } = scriptedSession();
  publish(SCRIPT.length);
  const view = directReplayView(session, 6);
  const connection: DirectReplayConnection = {
    sessionId: SESSION,
    snapshot: null,
    replay: view.replay,
    events: view.events,
    batches: () => view.events.batches(),
    send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
    close: () => view.events.close(),
  };
  const { response, until } = await serve(connection);
  expect(response.headers['x-term2-event-mode']).toBe('replay-live');
  expect(response.headers['x-term2-replay-from']).toBe('6');
  const frames = await until(ACCEPTED - 6 + 1);
  expect(frames.slice(0, -1).map((frame) => [frame.event, frame.id])).toEqual(
    Array.from({ length: ACCEPTED - 6 }, (_, index) => ['accepted', String(index + 7)]),
  );
  const last = frames.at(-1)!;
  expect(last.event).toBe('snapshot');
  expect(last.id).toBe(String(ACCEPTED));

  // A client that held the state at seq 6 (from a first connection) folds the tail and the snapshot.
  const first = scriptedSession();
  first.publish(
    SCRIPT.findIndex((_, index) => SCRIPT.slice(0, index + 1).filter((step) => 'fact' in step).length === 6) + 1,
  );
  const held = new DirectAttachment(first.session);
  cleanup.push(async () => held.close());
  const atSix = held.connect().snapshot;
  expect(atSix.seq).toBe(6);
  const client = fold([
    {
      event: 'snapshot',
      data: {
        kind: 'snapshot',
        events: [
          {
            sessionId: SESSION,
            seq: null,
            occurredAt: null,
            turnId: null,
            type: 'snapshot',
            payload: { snapshot: atSix },
          } as WireEvent,
        ],
      },
    },
    ...frames,
  ]);
  const lastSnapshot = (last.data.events.at(-1) as Extract<WireEvent, { type: 'snapshot' }>).payload.snapshot;
  expect(json(client)).toEqual(json(lastSnapshot));
});

/** Spec section 3's second example: a background subagent, which the running-tasks panel shows. */
const TASK_OUTPUT_CHUNKS = ['a'.repeat(96 * 1024), 'b'.repeat(96 * 1024)];
const TASK_LIVE_TEXT = 'Looking around…'.repeat(8 * 1024);
const SUBAGENT_SCRIPT: typeof SCRIPT = [
  { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'delegate it')] }) },
  {
    fact: fact({
      type: 'task_started',
      mode: 'foreground',
      task: {
        taskId: 'task-1',
        sessionId: SESSION,
        kind: 'subagent',
        label: 'look around',
        role: 'explorer',
        parentTurnId: 'turn-1',
        startedAt: 1,
      },
    }),
  },
  {
    fact: fact({
      type: 'branch_started',
      branchId: 'branch-1',
      taskId: 'task-1',
      turnId: 'child-1',
      parentTurnId: 'turn-1',
      rootTurnId: 'turn-1',
      input: [user('child-user-1', 'look around')],
    }),
  },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: {
        type: 'item',
        turnId: 'child-1',
        modelStep: 1,
        executionId: 'child-exec-1',
        item: {
          type: 'tool_call',
          id: 'child-call-item',
          callId: 'child-call',
          toolName: 'shell',
          input: { command: 'ls' },
        },
      },
    }),
  },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: {
        type: 'tool_started',
        turnId: 'child-1',
        executionId: 'child-exec-1',
        callId: 'child-call',
        toolName: 'shell',
        input: { command: 'ls' },
      },
    }),
  },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: {
        type: 'tool_finished',
        turnId: 'child-1',
        executionId: 'child-exec-1',
        result: {
          output: 'a.txt',
          isError: false,
          display: [{ sender: 'command', command: 'ls', output: 'a.txt', success: true }],
        },
      },
    }),
  },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: {
        type: 'usage',
        turnId: 'child-1',
        modelStep: 1,
        usage: { inputTokens: 40, outputTokens: 7, cachedInputTokens: 0 },
      },
    }),
  },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: {
        type: 'item',
        turnId: 'child-1',
        modelStep: 2,
        item: { type: 'assistant_message', id: 'child-asst', content: [{ type: 'text', text: 'Found a.txt.' }] },
      },
    }),
  },
  ...TASK_OUTPUT_CHUNKS.map((chunk, index) => ({
    live: {
      type: 'task_progress' as const,
      taskId: 'task-1' as DirectTaskId,
      at: index + 2,
      kind: 'tool_progress' as const,
      chunk,
    },
  })),
  {
    live: { type: 'task_progress', taskId: 'task-1' as DirectTaskId, at: 4, kind: 'text', chunk: TASK_LIVE_TEXT },
  },
  { fact: fact({ type: 'task_backgrounded', taskId: 'task-1', at: 4 }) },
  {
    fact: fact({
      type: 'branch_event',
      branchId: 'branch-1',
      fact: { type: 'turn_ended', turnId: 'child-1', outcome: 'completed' },
    }),
  },
  {
    fact: fact({
      type: 'task_finished',
      taskId: 'task-1',
      at: 5,
      result: { kind: 'completed', value: 'Found a.txt.' },
    }),
  },
];

const RESUME_TEXT = '\nDuring the gap: β 🌱';
const AFTER_SYNC_TEXT = '\nAfter the sync: γ';
const TASK_RESUME_PREFIX = [
  ...SUBAGENT_SCRIPT.slice(0, -2),
  {
    fact: fact({
      type: 'item',
      turnId: 'turn-1',
      display: false,
      item: { type: 'assistant_message', id: 'cursor-only', content: [{ type: 'text', text: 'not shown' }] },
    }),
  },
];

function taskResumeHost() {
  const script: typeof SCRIPT = [
    ...TASK_RESUME_PREFIX,
    { fact: fact({ type: 'task_stop_requested', taskId: 'task-1', at: 5, by: 'user' }) },
    { live: { type: 'task_progress', taskId: 'task-1' as DirectTaskId, at: 5, kind: 'text', chunk: RESUME_TEXT } },
    {
      live: { type: 'task_progress', taskId: 'task-1' as DirectTaskId, at: 6, kind: 'text', chunk: AFTER_SYNC_TEXT },
    },
    ...SUBAGENT_SCRIPT.slice(-2),
  ];
  const { session, publish, publishAtNextReplay, synchronize } = scriptedSession(script);
  const host = createDirectInProcessHost({
    sessions: {
      open: async () => session,
      create: async () => session,
      list: async () => ({ sessions: [] }),
      close: async () => {},
    },
    defaultModel: { provider: 'p', model: 'm' },
    authorize: () => {},
    resolveWorkspace: () => ({ root: '/workspace', access: 'read_write', target: 'local' }),
  });
  cleanup.push(() => host.dispose());
  return { host, publish, publishAtNextReplay, synchronize };
}

async function* failAfterCursor(batches: AsyncIterable<WireEventBatch>, fail: Promise<void>) {
  for await (const batch of batches) {
    yield batch;
    if (batch.kind === 'accepted' && batch.events.length === 0) {
      await fail;
      throw new Error('fixture observation failed');
    }
  }
}

function wrapFirstObservation(
  host: DirectHost,
  wrap: (batches: AsyncIterable<WireEventBatch>) => AsyncIterable<WireEventBatch>,
): DirectHost {
  let first = true;
  const connect = (async (principal: Principal, id: string, fromSeq?: number) => {
    if (fromSeq !== undefined) return host.connect(principal, id, fromSeq);
    const connection = await host.connect(principal, id);
    if (!first) return connection;
    first = false;
    return { ...connection, batches: () => wrap(connection.batches!()) };
  }) as DirectHost['connect'];
  return { ...host, connect };
}

function taskLifecycleText(events: readonly WireEvent[], change: string) {
  const event = events.find((entry) => entry.type === 'task_changed' && entry.payload.change === change);
  if (event?.type !== 'task_changed') throw new Error(`missing ${change} event`);
  return event.payload.task.text;
}

function assertTaskText(snapshot: WireSnapshot, expected: string, context: string) {
  const actual = snapshot.tasks.find(({ id }) => id === 'task-1')?.text;
  expect(
    actual === expected,
    `${context}: expected ${Buffer.byteLength(expected)} bytes, got ${
      actual === undefined ? 'no text' : Buffer.byteLength(actual)
    }`,
  ).toBe(true);
}

async function unixTaskFixture(host: DirectHost, capabilities: readonly string[] = [], maxStreamQueue?: number) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'task-resume-ipc-'));
  const socketPath = path.join(directory, 'daemon.sock');
  const principal = { userId: 'owner', via: 'local' } as const;
  const index = createSessionIndex({
    listStored: () => host.listSessions(principal),
    resolveVisibility: () => ({ visible: true, workspaceId: 'fixture' }),
  });
  const unused = (): never => {
    throw new Error('unexpected daemon control request');
  };
  const identity = { daemonId: 'task-fixture', daemonVersion: '1.0.0', pid: process.pid, capabilities };
  const server = new DaemonUnixServer({
    ...identity,
    maxStreamQueue,
    localOwnerPrincipal: principal,
    activeTurnCount: () => 0,
    rpc: new DaemonRpc({
      host,
      sessionIndex: index,
      mutations: new GlobalMutationCoordinator(),
      control: {
        ...identity,
        startedAt: AT,
        status: unused,
        shutdown: unused,
        resolveCwdGrant: unused,
        forkSession: unused,
      },
    }),
  });
  cleanup.push(async () => {
    await server.close();
    await index.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  await server.listen(socketPath);
  async function open() {
    const client = new UnixRpcClient(net.createConnection(socketPath));
    cleanup.push(async () => client.close());
    await client.request('protocol.hello', {
      protocolVersion: '1.1',
      minSupportedVersion: '1.1',
      clientKind: 'tui',
      clientVersion: '1.0.0',
    });
    return client;
  }
  async function openTui() {
    const remote = await connectRemoteDirectHost({
      socketPath,
      stateDir: directory,
      conversationsDir: directory,
      allowAutoStart: false,
      clientKind: 'tui',
      protocolVersion: '1.1',
      minSupportedVersion: '1.1',
      taskText: 'delta',
    });
    cleanup.push(() => remote.host.dispose());
    return remote.host;
  }
  return { open, openTui, principal };
}

function observeTask(connection: DirectConnection | DirectReplayConnection, retained?: WireSnapshot) {
  let current = (retained ?? connection.snapshot)!;
  const batches: WireEventBatch[] = [];
  const done = (async () => {
    for await (const batch of connection.batches!()) {
      current = batch.events.reduce(reduceWireEvent, current);
      if (batch.kind === 'accepted') current = { ...current, seq: batch.seq };
      batches.push(batch);
    }
  })().catch((error: unknown) => error);
  return {
    batches,
    done,
    async at(count: number) {
      await vi.waitFor(() => expect(batches).toHaveLength(count));
      return current;
    },
  };
}

it('Unix IPC keeps full active task text without an explicit opt-in', async () => {
  const { host, publish } = taskResumeHost();
  const { open, openTui, principal } = await unixTaskFixture(host);
  const client = await open();
  const frames: UnixEventFrame[] = [];
  await client.subscribe('session.attach', { sessionId: SESSION }, { onEvent: (frame) => frames.push(frame) });
  // A new TUI paired with an older daemon must omit the field, not send a strict-schema error.
  const tui = await openTui();
  const fallback = observeTask(await tui.connect(principal, SESSION));
  publish(TASK_RESUME_PREFIX.length);
  const beforeGap = 'Found a.txt.' + TASK_LIVE_TEXT;
  assertTaskText(await fallback.at(TASK_RESUME_PREFIX.length), beforeGap, 'unadvertised TUI fallback');
  expect(taskLifecycleText(fallback.batches.at(-2)!.events, 'task_backgrounded') === beforeGap).toBe(true);
  expect(frames).toHaveLength(1 + TASK_RESUME_PREFIX.length);
  const lifecycle = frames.at(-2)!;
  expect(lifecycle.event).toBe('session.accepted');
  expect(taskLifecycleText(lifecycle.payload.events as WireEvent[], 'task_backgrounded') === beforeGap).toBe(true);
  const bytes = Buffer.byteLength(JSON.stringify(lifecycle) + '\n');
  if (process.env.TERM2_TASK_FRAME_MEASURE) console.info(`legacy Unix session.accepted NDJSON frame: ${bytes} bytes`);
  expect(bytes).toBeGreaterThan(96 * 1024);
});

it('opts into resync instead of silently shedding task text on a backpressured Unix socket', async () => {
  const { host, publish } = taskResumeHost();
  const padded = wrapFirstObservation(host, async function* (batches) {
    for await (const batch of batches) {
      // Saturate the socket on the accepted stop update. With a one-frame backlog, the
      // following two text deltas must cause resync rather than evicting one silently.
      const events = batch.events.map((event) =>
        event.type === 'task_changed' && event.payload.change === 'task_stop_requested'
          ? { ...event, fixturePadding: 'x'.repeat(1_048_576) }
          : event,
      );
      yield { ...batch, events };
    }
  });
  const { open, principal } = await unixTaskFixture(padded, [CLIENT_API_TASK_TEXT_DELTA], 1);
  (await host.connect(principal, SESSION)).close(); // Warm the live projection without going through the padded stream.
  publish(TASK_RESUME_PREFIX.length);
  const client = await open();
  const frames: UnixEventFrame[] = [];
  await client.subscribe(
    'session.attach',
    { sessionId: SESSION, taskText: 'delta' },
    { onEvent: (frame) => frames.push(frame) },
  );
  await vi.waitFor(() => expect(frames[0]?.event).toBe('session.snapshot'));
  publish(3);
  await vi.waitFor(() =>
    expect(frames.at(-1)).toMatchObject({
      event: 'session.resync_required',
      payload: { reason: 'slow_consumer' },
    }),
  );
});

it.each(['disconnect', 'observation_failed'] as const)(
  'the opted-in TUI Unix host resumes active task text (%s)',
  async (reason) => {
    const { host, publish } = taskResumeHost();
    let fail!: () => void;
    const failure = new Promise<void>((resolve) => {
      fail = resolve;
    });
    cleanup.push(async () => fail());
    const exposed =
      reason === 'observation_failed'
        ? wrapFirstObservation(host, (batches) => failAfterCursor(batches, failure))
        : host;
    const { open, openTui, principal } = await unixTaskFixture(exposed, [CLIENT_API_TASK_TEXT_DELTA]);
    let tui = await openTui();
    const interrupted = await tui.connect(principal, SESSION);
    const reader = observeTask(interrupted);
    const control = await openTui();
    const uninterrupted = observeTask(await control.connect(principal, SESSION));
    const client = await open();
    const frames: UnixEventFrame[] = [];
    await client.subscribe(
      'session.attach',
      { sessionId: SESSION, taskText: 'delta' },
      { onEvent: (frame) => frames.push(frame) },
    );

    const count = TASK_RESUME_PREFIX.length;
    publish(count);
    const checkpoint = await reader.at(count);
    const beforeGap = 'Found a.txt.' + TASK_LIVE_TEXT;
    assertTaskText(checkpoint, beforeGap, 'Unix retained prefix');
    expect(reader.batches.at(-1)).toMatchObject({ kind: 'accepted', seq: checkpoint.seq, events: [] });
    expect(taskLifecycleText(reader.batches.at(-2)!.events, 'task_backgrounded')).toBeUndefined();
    await vi.waitFor(() => expect(frames).toHaveLength(count + 1));
    const bytes = Buffer.byteLength(JSON.stringify(frames.at(-2)) + '\n');
    if (process.env.TERM2_TASK_FRAME_MEASURE)
      console.info(`compact Unix session.accepted NDJSON frame: ${bytes} bytes`);
    expect(bytes).toBeLessThan(2_048);

    if (reason === 'disconnect') await tui.dispose();
    publish(2);
    const atCut = beforeGap + RESUME_TEXT;
    assertTaskText(await uninterrupted.at(count + 2), atCut, 'Unix uninterrupted at replay cut');
    if (reason === 'observation_failed') {
      fail();
      expect(await reader.done).toMatchObject({ code: 'replay_unavailable' });
      expect(interrupted.closeReason?.()).toBe('transport_lost');
    }
    if (reason === 'disconnect') tui = await openTui();
    const resumed = observeTask(await tui.connect(principal, SESSION, checkpoint.seq!), checkpoint);
    const fresh = observeTask(await control.connect(principal, SESSION));
    assertTaskText(await fresh.at(0), atCut, 'Unix fresh at replay cut');
    assertTaskText(await resumed.at(2), atCut, 'Unix resumed at replay cut');
    expect(resumed.batches.map(({ kind, seq }) => [kind, seq])).toEqual([
      ['accepted', checkpoint.seq! + 1],
      ['snapshot', checkpoint.seq! + 1],
    ]);
    expect(taskLifecycleText(resumed.batches[0]!.events, 'task_stop_requested')).toBeUndefined();
    publish(1);
    const afterSync = atCut + AFTER_SYNC_TEXT;
    assertTaskText(await resumed.at(3), afterSync, 'Unix resumed after next live delta');
    assertTaskText(await uninterrupted.at(count + 3), afterSync, 'Unix uninterrupted after next live delta');
    assertTaskText(await fresh.at(1), afterSync, 'Unix fresh after next live delta');
    publish(2);
    for (const [state, label] of [
      [await resumed.at(5), 'resumed'],
      [await uninterrupted.at(count + 5), 'uninterrupted'],
      [await fresh.at(3), 'fresh'],
    ] as const) {
      assertTaskText(state, 'Found a.txt.', `Unix ${label} terminal`);
      expect(state.tasks[0]?.result).toEqual({ kind: 'completed', output: 'Found a.txt.' });
    }
  },
);

it.each(['disconnect', 'observation_failed'] as const)(
  'compact HTTP SSE resumes task text after a cursor-only batch (%s)',
  async (reason) => {
    const { host, publish, publishAtNextReplay, synchronize } = taskResumeHost();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'task-resume-sse-'));
    const socketPath = path.join(directory, 'gateway.sock');
    let fail!: () => void;
    const failure = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const exposed =
      reason === 'observation_failed'
        ? wrapFirstObservation(host, (batches) => failAfterCursor(batches, failure))
        : host;
    const server = createDirectServerHost(
      { host: exposed },
      {
        transport: { socketPath },
        authentication: {
          verify: () => ({ sub: 'owner', sessionId: SESSION, purpose: 'events_connect' } as GatewayAssertionClaims),
        },
      },
    );
    await server.start();
    cleanup.push(async () => {
      fail();
      await server.stop();
      await rm(directory, { recursive: true, force: true });
    });
    const route = `/private/agent/v1/sessions/${SESSION}/events?format=direct-wire-v2`;
    const compactRoute = `${route}&taskText=delta`;
    const interrupted = await readSse(socketPath, compactRoute);
    const uninterrupted = await readSse(socketPath, compactRoute);
    const legacy = await readSse(socketPath, route);
    await Promise.all([interrupted.until(1), uninterrupted.until(1), legacy.until(1)]);
    publish(TASK_RESUME_PREFIX.length);
    const count = 1 + TASK_RESUME_PREFIX.length;
    const prefix = await interrupted.until(count);
    const checkpoint = fold(prefix);
    const cursor = checkpoint.seq!;
    const beforeGap = 'Found a.txt.' + TASK_LIVE_TEXT;
    assertTaskText(checkpoint, beforeGap, 'retained prefix');
    expect(prefix.at(-1)).toMatchObject({ event: 'accepted', id: String(cursor), data: { events: [] } });
    expect(taskLifecycleText(prefix.at(-2)!.data.events, 'task_backgrounded')).toBeUndefined();
    const legacyLifecycle = (await legacy.until(count)).at(-2)!;
    expect(taskLifecycleText(legacyLifecycle.data.events, 'task_backgrounded') === beforeGap).toBe(true);
    expect(legacyLifecycle.bytes).toBeGreaterThan(96 * 1024);
    expect(prefix.at(-2)!.bytes).toBeLessThan(2_048);
    if (process.env.TERM2_TASK_FRAME_MEASURE)
      console.info(
        `HTTP SSE task_backgrounded: legacy ${legacyLifecycle.bytes} bytes, compact ${prefix.at(-2)!.bytes} bytes`,
      );

    const atCut = beforeGap + RESUME_TEXT;
    if (reason === 'disconnect') {
      interrupted.disconnect();
      publish(1);
      await uninterrupted.until(count + 1);
      // At capture both projections have the same accepted seq. The new live text has a later
      // publication position but won't reach the shared attachment until the Session microtask.
      publishAtNextReplay(1);
    } else {
      publish(2);
      fail();
      const marker = (await interrupted.until(count + 1)).at(-1)!;
      expect(marker).toMatchObject({
        event: 'session.resync_required',
        data: { cause: reason, latestSequence: cursor + 1 },
      });
      expect(marker.id).toBeUndefined();
    }
    const resumed = await readSse(socketPath, compactRoute, cursor);
    const fresh = await readSse(socketPath, compactRoute);
    assertTaskText(fold(await uninterrupted.until(count + 2)), atCut, 'uninterrupted at replay cut');
    assertTaskText(fold(await fresh.until(1)), atCut, 'fresh mid-task attach');
    const replay = await resumed.until(2);
    expect(replay.map(({ event, id }) => [event, id])).toEqual([
      ['accepted', String(cursor + 1)],
      ['snapshot', String(cursor + 1)],
    ]);
    expect(taskLifecycleText(replay[0]!.data.events, 'task_stop_requested')).toBeUndefined();
    assertTaskText(fold(replay, checkpoint), atCut, 'resumed at replay cut');
    const legacyReplay = await readSse(socketPath, route, cursor);
    assertTaskText(fold(await legacyReplay.until(2), checkpoint), 'Found a.txt.', 'unqualified replay is unchanged');
    legacyReplay.disconnect();

    publish(1);
    const afterSync = atCut + AFTER_SYNC_TEXT;
    assertTaskText(fold(await resumed.until(3), checkpoint), afterSync, 'resumed after next live delta');
    assertTaskText(fold(await uninterrupted.until(count + 3)), afterSync, 'uninterrupted after next live delta');
    assertTaskText(fold(await fresh.until(2)), afterSync, 'fresh attach after next live delta');
    synchronize(); // A root state publication at the same seq must not reset a still-active background task.
    const laterSync = await resumed.until(4);
    expect(laterSync.at(-1)).toMatchObject({ event: 'snapshot', id: String(cursor + 1) });
    assertTaskText(fold(laterSync, checkpoint), afterSync, 'resumed after a later state publication');
    publish(2);
    for (const [state, reader] of [
      [fold(await resumed.until(6), checkpoint), 'resumed'],
      [fold(await uninterrupted.until(count + 6)), 'uninterrupted'],
      [fold(await fresh.until(5)), 'fresh attach'],
    ] as const) {
      assertTaskText(state, 'Found a.txt.', `${reader} terminal`);
      expect(state.tasks[0]?.result).toEqual({ kind: 'completed', output: 'Found a.txt.' });
    }
  },
);

it.each([false, true])('a background subagent folds and settles (compact task text: %s)', async (compactTaskText) => {
  const { session, publish } = scriptedSession(SUBAGENT_SCRIPT);
  const attachment = new DirectAttachment(session);
  cleanup.push(async () => attachment.close());
  function connect(): DirectConnection {
    const view = attachment.connect();
    return {
      sessionId: SESSION,
      get snapshot() {
        return view.snapshot;
      },
      events: view.events,
      batches: () => view.events.batches(),
      cut: view.cut,
      send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
      close: () => view.events.close(),
    };
  }
  const connection = connect();
  const { until } = await serve(connection, compactTaskText);
  await until(1);
  // Up to the tool's finish: the branch has run a tool but reported no usage, which is unknown, not zero.
  publish(6);
  const beforeUsage = fold(await until(7));
  expect(beforeUsage.branches).toHaveLength(1);
  expect(beforeUsage.branches![0]).toMatchObject({
    branchId: 'branch-1',
    taskId: 'task-1',
    turnId: 'child-1',
    acceptedSeq: 6,
    usage: null,
    terminal: null,
  });
  // Open a fresh client at the backgrounded cut: compacting deltas must not compact its snapshot.
  publish(SUBAGENT_SCRIPT.length - 6 - 2);
  const late = await serve(connect(), compactTaskText);
  const activeText = 'Found a.txt.' + TASK_LIVE_TEXT;
  const lateOpening = await late.until(1);
  expect(lateOpening[0]?.event).toBe('snapshot');
  expect(fold(lateOpening).tasks[0]?.text === activeText, 'opening snapshot retains full active text').toBe(true);

  publish(2);
  const frames = await until(1 + SUBAGENT_SCRIPT.length);
  const client = fold(frames);
  expect(json(client)).toEqual(json(connection.snapshot));
  expect(json(fold(await late.until(3)))).toEqual(json(client));
  const taskFrames = [frames.at(-3)!, frames.at(-1)!];
  expect(taskFrames.map((frame) => frame.data.kind)).toEqual(['accepted', 'accepted']);
  for (const [index, frame] of taskFrames.entries()) {
    const [event] = frame.data.events;
    expect(event?.type).toBe('task_changed');
    if (event?.type !== 'task_changed') throw new Error('expected accepted task lifecycle event');
    expect(event.payload.change).toBe(index === 0 ? 'task_backgrounded' : 'task_finished');
    expect(Object.hasOwn(event.payload.task, 'progress')).toBe(false);
    if (index === 0 && !compactTaskText) {
      expect(event.payload.task.text === activeText, 'legacy frame keeps exact active text').toBe(true);
      expect(Buffer.byteLength(JSON.stringify(frame.data))).toBeGreaterThan(96 * 1024);
    } else {
      if (index === 0) expect(Object.hasOwn(event.payload.task, 'text')).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(frame.data))).toBeLessThan(2_048);
    }
  }
  const output = 'a.txt' + TASK_OUTPUT_CHUNKS.join('') + TASK_LIVE_TEXT;
  const backgrounded = fold(frames.slice(0, -2)).tasks[0];
  expect(backgrounded?.mode).toBe('background');
  expect(backgrounded?.text === activeText, 'backgrounding preserves exact text').toBe(true);
  expect(backgrounded?.progress === output.slice(-8_192), 'backgrounding keeps bounded 8 KiB progress tail').toBe(true);
  expect(client.tasks[0]?.progress, 'settlement drops transient progress history').toBeUndefined();
  expect(client.tasks[0]).toMatchObject({
    status: 'completed',
    completedAt: 5,
    text: 'Found a.txt.',
    result: { kind: 'completed', output: 'Found a.txt.' },
  });
  const [branch] = client.branches!;
  expect(branch).toMatchObject({ acceptedSeq: 10, usage: { inputTokens: 40, outputTokens: 7, cachedInputTokens: 0 } });
  expect(branch!.messages.map((message) => [message.role, message.text])).toEqual([
    ['user', 'look around'],
    ['assistant', 'Found a.txt.'],
  ]);
  expect(branch!.tools.map((tool) => [tool.executionId, tool.status, tool.output])).toEqual([
    ['child-exec-1', 'completed', 'a.txt'],
  ]);
  expect(branch!.tools[0]?.display).toEqual([{ sender: 'command', command: 'ls', success: true }]);
  expect(branch!.terminal).toMatchObject({ turnId: 'child-1', outcome: 'completed' });
  // Branch events never reach the root transcript.
  expect(client.messages.map((message) => message.id)).toEqual(['user-1']);

  // The running-tasks panel's steps for that task, presented the same way from the fold.
  const presented = present(SESSION, client, new Map(), { phase: 'live', error: null });
  const task = presented.session.tasks.find((entry: { id: string }) => entry.id === 'task-1');
  expect(task.branchTurns).toHaveLength(1);
  expect(task.branchTurns[0]).toMatchObject({
    turnId: 'child-1',
    userText: 'look around',
    status: 'completed',
    commands: [{ callId: 'child-exec-1', status: 'completed', output: 'a.txt' }],
  });
  expect(presented.turns.map((turn: { turnId: string }) => turn.turnId)).toEqual(['turn-1']);
});

it('a runtime fault mid-turn reaches the page as the failure of the turn it interrupted', async () => {
  const { session, publish, fault } = scriptedSession();
  publish(5); // turn 1 is streaming its first reply
  const attachment = new DirectAttachment(session);
  cleanup.push(async () => attachment.close());
  const view = attachment.connect();
  const connection: DirectConnection = {
    sessionId: SESSION,
    get snapshot() {
      return view.snapshot;
    },
    events: view.events,
    batches: () => view.events.batches(),
    cut: view.cut,
    send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
    close: () => view.events.close(),
  };
  const { until } = await serve(connection);
  await until(1);
  fault('log writer failed');
  const frames = await until(2);
  expect(frames[1]!.event).toBe('snapshot');
  const client = fold(frames);
  expect(client.status).toBe('interrupted');
  const presented = present(SESSION, client, new Map(), { phase: 'live', error: null });
  expect(presented.turns.at(-1)).toMatchObject({
    turnId: 'turn-1',
    status: 'failed',
    error: 'provider_error',
    errorMessage: 'log writer failed',
    interruptedByFault: true,
  });
});

/**
 * One scripted session on the real Unix direct-wire-v2 stream. `reopen` is what a process
 * restart publishes before recovery facts: the turn is gone, and its calls are whatever
 * `interruptedDirectState` left.
 */
async function openScript(script: typeof SCRIPT, options?: { readonly publish?: number; readonly reopen?: boolean }) {
  const harness = scriptedSession(script);
  harness.publish(options?.publish ?? script.length);
  if (options?.reopen) harness.reopen();
  const attachment = new DirectAttachment(harness.session);
  cleanup.push(async () => attachment.close());
  const connect = (): DirectConnection => {
    const view = attachment.connect();
    return {
      sessionId: SESSION,
      get snapshot() {
        return view.snapshot;
      },
      events: view.events,
      batches: () => view.events.batches(),
      cut: view.cut,
      send: async () => ({ ok: false, code: 'closed', message: 'not used' }),
      close: () => view.events.close(),
    };
  };
  const connection = connect();
  const served = await serve(connection);
  return { harness, connect, connection, served };
}

function activity(snapshot: WireSnapshot) {
  const presented = present(SESSION, snapshot, new Map(), { phase: 'live', error: null });
  const commands = presented.turns.flatMap((turn: { commands: { callId: string; status: string }[] }) => turn.commands);
  const tui = projectSnapshot(snapshot);
  return {
    commands,
    webActive: commands
      .filter((command: { status: string }) => command.status === 'running' || command.status === 'pending')
      .map((command: { callId: string }) => command.callId),
    tuiActive: tui.tools
      .filter((tool) => tool.status === 'pending' || tool.status === 'running')
      .map((tool) => tool.id),
  };
}

const call = (executionId: string, command: string) =>
  fact({
    type: 'item',
    turnId: 'turn-1',
    modelStep: 1,
    executionId,
    item: {
      type: 'tool_call',
      id: `item-${executionId}`,
      callId: `call-${executionId}`,
      toolName: 'shell',
      input: { command },
    },
  });

it('a called tool stops counting as active once the turn is gone, including a cold reopen', async () => {
  const called = [
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'go')] }) },
    { fact: call('exec-1', 'rm -f crash-reopen-marker.txt') },
  ] as typeof SCRIPT;
  const live = await openScript(called, { publish: called.length });
  const opening = fold(await live.served.until(1));
  expect(opening.activeTurnId).toBe('turn-1');
  expect(opening.tools.map((tool) => [tool.executionId, tool.status])).toEqual([['exec-1', 'called']]);
  expect(activity(opening).webActive).toEqual(['exec-1']);
  expect(activity(opening).tuiActive).toEqual(['exec-1']);

  const ended = [
    ...called,
    { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'interrupted' }) },
  ] as typeof SCRIPT;
  const settled = await openScript(ended, { publish: 2 });
  settled.harness.publish(1);
  const folded = fold(await settled.served.until(2));
  expect(folded.activeTurnId).toBeNull();
  expect(folded.tools.map((tool) => [tool.executionId, tool.status])).toEqual([['exec-1', 'unknown']]);
  expect(activity(folded).webActive).toEqual([]);
  expect(activity(folded).tuiActive).toEqual([]);
  settled.harness.synchronize();
  const synced = fold(await settled.served.until(3));
  expect(synced.tools.map((tool) => tool.status)).toEqual(['unknown']);
  expect(json(synced)).toEqual(json(settled.connection.snapshot));
  expect(json(synced.tools)).toEqual(json(folded.tools));

  const reopened = await openScript(called, { reopen: true });
  const cold = fold(await reopened.served.until(1));
  expect(cold.activeTurnId).toBeNull();
  expect(cold.status).toBe('interrupted');
  expect(cold.tools.map((tool) => [tool.executionId, tool.status])).toEqual([['exec-1', 'unknown']]);
  expect(activity(cold).webActive).toEqual([]);
  expect(activity(cold).tuiActive).toEqual([]);
  expect(deriveSnapshotSummary(cold).activeBackgroundTaskCount).toBe(0);
  const again = await serve(reopened.connect());
  const reattached = fold(await again.until(1));
  expect(reattached.tools.map((tool) => [tool.executionId, tool.status])).toEqual([['exec-1', 'unknown']]);
  expect(reattached.timeline).toEqual(cold.timeline);
});

it('a cancelled call that never started still leaves no row', async () => {
  const script = [
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'go')] }) },
    { fact: call('exec-1', 'rm -f gone.txt') },
    {
      fact: fact({
        type: 'item',
        turnId: 'turn-1',
        executionId: 'exec-1',
        item: {
          type: 'tool_result',
          id: 'result-1',
          callId: 'call-exec-1',
          output: INTERRUPTED_BEFORE_START,
          isError: true,
        },
      }),
    },
    { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'cancelled' }) },
  ] as typeof SCRIPT;
  const { served } = await openScript(script);
  const snapshot = fold(await served.until(1));
  expect(snapshot.tools).toEqual([]);
  expect(snapshot.timeline).toEqual([{ kind: 'message', id: 'user-1' }]);
  expect(activity(snapshot).webActive).toEqual([]);
  expect(activity(snapshot).tuiActive).toEqual([]);
});

it('parallel tool calls keep call order on the stream and on reattach', async () => {
  const script = [
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'both')] }) },
    { fact: call('exec-a', 'echo A') },
    { fact: call('exec-b', 'echo B') },
    {
      fact: fact({
        type: 'tool_started',
        turnId: 'turn-1',
        executionId: 'exec-b',
        callId: 'call-exec-b',
        toolName: 'shell',
        input: { command: 'echo B' },
      }),
    },
    {
      fact: fact({
        type: 'tool_started',
        turnId: 'turn-1',
        executionId: 'exec-a',
        callId: 'call-exec-a',
        toolName: 'shell',
        input: { command: 'echo A' },
      }),
    },
    {
      fact: fact({
        type: 'tool_finished',
        turnId: 'turn-1',
        executionId: 'exec-b',
        result: { output: 'B', isError: false },
      }),
    },
    {
      fact: fact({
        type: 'tool_finished',
        turnId: 'turn-1',
        executionId: 'exec-a',
        result: { output: 'A', isError: false },
      }),
    },
    { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'completed' }) },
  ] as typeof SCRIPT;
  const { connect, served } = await openScript(script);
  const snapshot = fold(await served.until(1));
  const order = (snapshot.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`);
  expect(order).toEqual(['message:user-1', 'tool:exec-a', 'tool:exec-b']);
  expect(snapshot.tools.map((tool) => [tool.executionId, tool.status])).toEqual([
    ['exec-a', 'completed'],
    ['exec-b', 'completed'],
  ]);
  const reattached = fold(await (await serve(connect())).until(1));
  expect((reattached.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`)).toEqual(order);
  expect(activity(snapshot).webActive).toEqual([]);
  expect(activity(snapshot).tuiActive).toEqual([]);
});

it('an image attachment and a finished task keep one identity across reattach and reopen', async () => {
  const script = [
    {
      fact: fact({
        type: 'turn_started',
        turnId: 'turn-1',
        input: [
          {
            type: 'user_message',
            id: 'user-1',
            content: [
              { type: 'text', text: 'see' },
              { type: 'image', mediaType: 'image/png', data: 'aaaa' },
            ],
          },
        ],
      }),
    },
    {
      fact: fact({
        type: 'item',
        turnId: 'turn-1',
        modelStep: 1,
        item: { type: 'assistant_message', id: 'asst-1', content: [{ type: 'text', text: 'seen' }] },
      }),
    },
    { fact: call('exec-1', 'ls') },
    {
      fact: fact({
        type: 'tool_started',
        turnId: 'turn-1',
        executionId: 'exec-1',
        callId: 'call-exec-1',
        toolName: 'shell',
        input: { command: 'ls' },
      }),
    },
    {
      fact: fact({
        type: 'task_started',
        mode: 'foreground',
        task: {
          taskId: 'task-1',
          sessionId: SESSION,
          kind: 'shell',
          label: 'ls',
          input: 'ls',
          parentTurnId: 'turn-1',
          parentExecutionId: 'exec-1',
          startedAt: 1,
        },
      }),
    },
    {
      fact: fact({
        type: 'tool_finished',
        turnId: 'turn-1',
        executionId: 'exec-1',
        result: { output: 'a.txt', isError: false },
      }),
    },
    {
      fact: fact({
        type: 'task_finished',
        taskId: 'task-1',
        at: 2,
        result: { kind: 'completed', value: { output: 'a.txt' } },
      }),
    },
  ] as typeof SCRIPT;
  const { connect, served } = await openScript(script);
  const snapshot = fold(await served.until(1));
  expect(snapshot.tools.map((tool) => [tool.executionId, tool.status])).toEqual([['exec-1', 'completed']]);
  expect(activity(snapshot).webActive).toEqual([]);
  expect(snapshot.tasks.map((task) => [task.id, task.status])).toEqual([['task-1', 'completed']]);
  expect(deriveSnapshotSummary(snapshot).activeBackgroundTaskCount).toBe(0);
  expect(
    snapshot.messages.find((message) => message.id === 'user-1')?.content.filter((part) => part.type === 'image'),
  ).toHaveLength(1);
  const order = (snapshot.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`);
  const reattached = fold(await (await serve(connect())).until(1));
  expect((reattached.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`)).toEqual(order);
  expect(
    reattached.messages.find((message) => message.id === 'user-1')?.content.filter((part) => part.type === 'image'),
  ).toHaveLength(1);
  expect(reattached.tasks.map((task) => [task.id, task.status])).toEqual([['task-1', 'completed']]);
});

it('a running task counts until it finishes, and a reopen no longer calls it running', async () => {
  const started = [
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('user-1', 'wait')] }) },
    {
      fact: fact({
        type: 'task_started',
        mode: 'foreground',
        task: {
          taskId: 'task-1',
          sessionId: SESSION,
          kind: 'shell',
          label: 'sleep 30',
          input: 'sleep 30',
          parentTurnId: 'turn-1',
          startedAt: 1,
        },
      }),
    },
  ] as typeof SCRIPT;
  const stopping = [
    ...started,
    { fact: fact({ type: 'task_stop_requested', taskId: 'task-1', at: 3, by: 'user' }) },
  ] as typeof SCRIPT;
  const stoppingOpen = await openScript(stopping);
  const cancelling = fold(await stoppingOpen.served.until(1));
  expect(cancelling.tasks.map((task) => [task.id, task.status])).toEqual([['task-1', 'cancelling']]);
  expect(deriveSnapshotSummary(cancelling).activeBackgroundTaskCount).toBe(1);
  const finished = [
    ...stopping,
    { fact: fact({ type: 'task_finished', taskId: 'task-1', at: 4, result: { kind: 'cancelled' } }) },
  ] as typeof SCRIPT;
  const done = await openScript(finished);
  const settled = fold(await done.served.until(1));
  expect(settled.tasks.map((task) => [task.id, task.status])).toEqual([['task-1', 'cancelled']]);
  expect(deriveSnapshotSummary(settled).activeBackgroundTaskCount).toBe(0);

  const cold = await openScript(started, { reopen: true });
  const reopened = fold(await cold.served.until(1));
  expect(reopened.tasks.map((task) => [task.id, task.status])).toEqual([['task-1', 'interrupted']]);
  expect(deriveSnapshotSummary(reopened).activeBackgroundTaskCount).toBe(0);
  expect(reopened.activeTurnId).toBeNull();
});

it('a steer and a late follow-up each keep one row, in accepted order, across reattach', async () => {
  const record = (messageId: string, text: string, delivery: 'steer' | 'follow_up', stage: string, turnId: string) => ({
    request: {
      clientRequestId: `req-${messageId}`,
      delivery,
      content: [{ type: 'text', text }],
      origin: { kind: 'cli' },
    },
    messageId,
    receivedAt: '2026-12-01T00:00:00.000Z',
    content: [{ type: 'text', text }],
    admission: {
      kind: delivery === 'steer' ? 'steering' : 'queued',
      clientRequestId: `req-${messageId}`,
      messageId,
      turnId,
    },
    stage,
    turnId,
  });
  const script = [
    { fact: fact({ type: 'queue_submitted', record: record('open-1', 'start', 'follow_up', 'queued', 'turn-1') }) },
    { fact: fact({ type: 'queue_started', messageId: 'open-1', turnId: 'turn-1' }) },
    { fact: fact({ type: 'turn_started', turnId: 'turn-1', input: [user('open-1', 'start')] }) },
    {
      fact: fact({
        type: 'queue_submitted',
        record: record('steer-1', 'steer now', 'steer', 'pending_steer', 'turn-1'),
      }),
    },
    { fact: fact({ type: 'queue_steered', messageIds: ['steer-1'], turnId: 'turn-1' }) },
    { fact: fact({ type: 'turn_ended', turnId: 'turn-1', outcome: 'completed' }) },
    { fact: fact({ type: 'queue_settled', turnId: 'turn-1', outcome: 'completed' }) },
    {
      fact: fact({ type: 'queue_submitted', record: record('late-1', 'late steer', 'follow_up', 'queued', 'turn-2') }),
    },
    { fact: fact({ type: 'queue_started', messageId: 'late-1', turnId: 'turn-2' }) },
    { fact: fact({ type: 'turn_started', turnId: 'turn-2', input: [user('late-1', 'late steer')] }) },
    { fact: fact({ type: 'turn_ended', turnId: 'turn-2', outcome: 'completed' }) },
  ] as typeof SCRIPT;
  const { connect, served } = await openScript(script);
  const snapshot = fold(await served.until(1));
  const ids = snapshot.messages.map((message) => message.id);
  expect(ids).toEqual(['open-1', 'steer-1', 'late-1']);
  expect(new Set(ids).size).toBe(ids.length);
  const order = (snapshot.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`);
  expect(order).toEqual(['message:open-1', 'message:steer-1', 'message:late-1']);
  const reattached = fold(await (await serve(connect())).until(1));
  expect(reattached.messages.map((message) => message.id)).toEqual(ids);
  expect((reattached.timeline ?? []).map((entry) => `${entry.kind}:${entry.id}`)).toEqual(order);
});
