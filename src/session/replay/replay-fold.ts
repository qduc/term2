import { withNotice } from '../notices/input-notice.js';
import { planDirectTiming } from '../time-gap.js';
/** Pure direct-log projection: no writes, dispatch, provider calls or restored authority. */
import type { TurnId } from '../../engine/index.js';
import type { Item } from '../../model/index.js';
import type { DirectCommandReceipts } from '../commands/command-types.js';
import { parseDirectConfigurationFact } from '../configuration.js';
import {
  initialDirectContextState,
  isDirectContextFactType,
  parseDirectContextFact,
  startsDirectHumanWindow,
} from '../context.js';
import { directPersonalMemoryItem, type DirectMemoryFact } from '../memory.js';
import type { DirectNotificationState } from '../notices/notifications.js';
import { foldFact } from '../fold-fact.js';
import { isDirectQueueFactType } from '../queue-decode.js';
import { DirectQueueReplay } from '../queue-replay.js';
import type { Fact, TurnOutcomeName } from '../facts.js';
import {
  appendReplayDelta,
  appendReplayItem,
  createActiveReplayTurn,
  settleCancelledReplayStep,
  finishReplayText,
  hasUnsettledReplayRoots,
  recordReplayStart,
  recoverReplayRoots,
  dropUnstartedReplayCalls,
  type ActiveReplayTurn as ActiveTurn,
} from './replay-active-turn.js';
import { ReplayBackground } from './replay-background.js';
import { ReplayRotation } from './replay-rotation.js';
import type { ReplayOptions, ReplayedCompaction, ReplayedConversation } from '../replay.js';

type Slot = { item: Item | null };

function replayProjection(
  facts: readonly Fact[],
  options: ReplayOptions,
  repairActiveTurn: boolean,
): ReplayedConversation {
  const fold = createReplayFold();
  for (const fact of facts) fold.consume(fact);
  return fold.finish(options, repairActiveTurn);
}

/**
 * The fold over accepted facts. `consume` is the only thing that grows with history; `finish` applies the
 * caller's recovery policy and is destructive whenever it has repairs to make, so a fold that finished
 * with repairs must not be fed again.
 */
export type ReplayFold = {
  consume(fact: Fact): void;
  finish(options: ReplayOptions, repairActiveTurn: boolean): ReplayedConversation;
};
export function createReplayFold(): ReplayFold {
  let slots: Slot[] = [];
  let active: ActiveTurn | null = null;
  const queue = new DirectQueueReplay();
  const backgroundAudit = new ReplayBackground();
  const rotation = new ReplayRotation();
  let context = initialDirectContextState();
  let commandReceipts: DirectCommandReceipts = [];
  const maintenanceCommands = new Set<string>();
  const maintenanceTurns = new Set<TurnId>();
  let notifications: DirectNotificationState = { notices: [], deliveries: [] };
  const noticeDeliveries = new Set<TurnId>();
  const silentTurns = new Set<TurnId>();
  const startedTurns = new Set<TurnId>();
  let lastRootTurnId: TurnId | undefined;
  let compactionState: ReplayedConversation['compactionState'];
  let configuration: Extract<Fact, { type: 'turn_started' }>['requestConfiguration'];
  let pendingUsage: Extract<Fact, { type: 'usage' }> | undefined;
  let summarizing = false;
  const compactions = new Map<string, ReplayedCompaction>();
  const humanSlots = new Map<string, Slot>();
  const personalSnapshots = new Map<string, Extract<DirectMemoryFact, { type: 'memory_personal_snapshot' }>>();
  const deliveredSnapshots = new Set<string>();
  let sessionId: string | undefined;

  const attachPersonal = (admissionId: string): void => {
    const fact = personalSnapshots.get(admissionId);
    const anchor = humanSlots.get(admissionId);
    if (!fact || !anchor || deliveredSnapshots.has(admissionId)) return;
    const position = slots.indexOf(anchor);
    if (position < 0) return; // An authoritative history replacement already removed this old admission.
    // Match live humanPlan: application data precedes its unchanged human item,
    // including that item's timing metadata. Reordering it on reopen changes the provider prefix.
    slots.splice(position, 0, { item: directPersonalMemoryItem(fact) });
    deliveredSnapshots.add(admissionId);
  };
  const appendHuman = (item: Item): Slot => {
    const slot = { item };
    slots.push(slot);
    if (item.type === 'user_message') {
      humanSlots.set(item.id, slot);
      attachPersonal(item.id);
    }
    return slot;
  };
  let lastOutcome: TurnOutcomeName | null = null;

  const requireActive = (turnId: TurnId, type: string): ActiveTurn => {
    if (active === null) throw new Error(`replay: ${type} for turn ${turnId} without an open turn`);
    if (active.turnId !== turnId) {
      throw new Error(`replay: ${type} for turn ${turnId} while turn ${active.turnId} is open`);
    }
    return active;
  };

  const requireCompaction = (compactionId: string, turnId: TurnId): ReplayedCompaction => {
    const attempt = compactions.get(compactionId);
    if (!attempt || attempt.start.turnId !== turnId) {
      throw new Error(`replay: compaction ${compactionId} has no matching start in this turn/scope`);
    }
    if (attempt.outcome) throw new Error(`replay: compaction ${compactionId} already has an outcome`);
    return attempt;
  };

  /** Facts consumed so far, and each cancelled turn with the index of its end. */
  let consumed = 0;
  const cancelledTurns: { readonly turn: ActiveTurn; readonly index: number }[] = [];
  const consume = (fact: Fact): void => {
    consumed++;
    // Display observations never enter provider slots, admission or lifecycle state.
    if (fact.type === 'transcript_message') return;
    if (fact.type === 'command_started' || fact.type === 'command_finished') {
      // Receipts are not provider history and are not recovered here.
      commandReceipts = foldFact({ commands: commandReceipts }, fact).commands;
      return;
    }
    if (fact.type === 'background_notices_delivered' && fact.injected) {
      // Delivered into the running turn at a request boundary: its message joins that turn's history. With no
      // turn open it precedes the turn that is about to start (an earlier process's notices, ahead of the new message).
      if (active !== null || startedTurns.has(fact.turnId)) requireActive(fact.turnId, fact.type);
      notifications = foldFact({ notifications }, fact).notifications;
      slots.push({
        item: {
          type: 'user_message',
          id: fact.injected.messageId as Item['id'],
          content: [{ type: 'text', text: fact.injected.text }],
        },
      });
      return;
    }
    if (fact.type === 'background_notice_enqueued' || fact.type === 'background_notices_delivered') {
      if (fact.type === 'background_notices_delivered' && startedTurns.has(fact.turnId)) {
        throw new Error('replay: background notice delivery does not own its turn');
      }
      notifications = foldFact({ notifications }, fact).notifications;
      if (fact.type === 'background_notices_delivered') noticeDeliveries.add(fact.turnId);
      return;
    }
    if (fact.type === 'configuration_changed') {
      // The fact stays accepted audit. Do not prepare a runtime or copy it into provider history.
      if (sessionId === undefined) throw new Error('replay: configuration changed before the Session started');
      if (active) throw new Error('replay: configuration changed during an active turn');
      parseDirectConfigurationFact(fact);
      return;
    }
    if (isDirectQueueFactType(fact.type)) {
      if (fact.type === 'queue_started') rotation.authorizeSeed(fact, queue.state);
      if (fact.type === 'queue_cancelling' && active?.turnId === fact.turnId) active.cancelRequested = true;
      const clock = context.latestHumanInputAt;
      const input = queue.accept(fact, active?.turnId ?? null);
      for (const item of planDirectTiming(clock, queue.state.records, input).modelInput) appendHuman(item);
      // Human steers reset the goal window; automatic steers keep the same reminders.
      if (fact.type === 'queue_steered')
        context = foldFact({ context, queueRecords: queue.state.records }, fact).context;
      return;
    }
    if (isDirectContextFactType(fact.type)) {
      const accepted = parseDirectContextFact(fact);
      if (accepted.type === 'rollover_requested') {
        // Schema already required the strict request. This is audit, not a successor or a goal reset.
        if (!active || active.turnId !== accepted.turnId || maintenanceTurns.has(accepted.turnId)) {
          throw new Error('replay: rollover request is not the active non-maintenance root');
        }
        rotation.request(accepted.turnId);
        return;
      }
      if (accepted.type === 'session_rotated') {
        rotation.accept(accepted, active !== null, sessionId, commandReceipts);
        // Drop root provider context only. Tasks, queue, goal, notifications, and costs stay.
        slots = [];
        compactionState = undefined;
        lastRootTurnId = undefined;
        humanSlots.clear();
        return;
      }
      context = foldFact({ context, queueRecords: queue.state.records }, accepted).context;
      if (accepted.type === 'memory_personal_snapshot') {
        if (personalSnapshots.has(accepted.admissionId))
          throw new Error('replay: duplicate personal snapshot admission');
        personalSnapshots.set(accepted.admissionId, accepted);
        attachPersonal(accepted.admissionId);
      }
      return;
    }
    if (backgroundAudit.accept(fact)) return;
    queue.accept(fact, active?.turnId ?? null);
    const clock = context.latestHumanInputAt;
    context = foldFact({ context, queueRecords: queue.state.records }, fact).context;
    switch (fact.type) {
      case 'session_started':
        if (sessionId && sessionId !== fact.id) throw new Error('replay: conflicting Session identity');
        sessionId = fact.id;
        break;
      case 'turn_started': {
        configuration = fact.requestConfiguration;
        pendingUsage = undefined;
        summarizing = false;
        if (active !== null) {
          throw new Error(`replay: turn ${fact.turnId} started while turn ${active.turnId} has no turn_ended`);
        }
        if (fact.silent && fact.retryContext) throw new Error('replay: a turn cannot be both silent and a retry');
        if (noticeDeliveries.has(fact.turnId) && !fact.silent) {
          throw new Error('replay: background notice delivery is not a silent turn');
        }
        lastOutcome = null;
        if (rotation.start(fact)) {
          for (const item of fact.input) slots.push({ item });
        } else if (fact.maintenance) {
          // Compaction is an empty root owned by one pending compact command. It contributes no user transcript.
          if (fact.submission || fact.silent || fact.retryContext || fact.input.length !== 0) {
            throw new Error('replay: maintenance is not a human, silent, or retry admission');
          }
          const commandId = fact.maintenance.commandId;
          if (maintenanceCommands.has(commandId)) throw new Error('replay: compaction command already admitted a root');
          const receipt = commandReceipts.find((item) => item.request.commandId === commandId);
          if (!receipt || receipt.outcome !== undefined || receipt.request.operation.kind !== 'compact') {
            throw new Error('replay: compaction maintenance has no pending compact command');
          }
          maintenanceCommands.add(commandId);
          maintenanceTurns.add(fact.turnId);
        } else if (fact.retryContext) {
          // Continuation reuses the replacement history. Do not readmit its source input or memory.
          if (fact.submission || fact.input.length !== 0) throw new Error('replay: retry is not a new admission');
          if (lastRootTurnId === undefined || fact.retryContext.sourceTurnId !== lastRootTurnId) {
            throw new Error('replay: retry source is not the prior root turn');
          }
          const endpoint = slots.at(-1)?.item;
          if (!endpoint || endpoint.id !== fact.retryContext.throughItemId) {
            throw new Error('replay: retry endpoint is not the retained history endpoint');
          }
        } else if (fact.silent) {
          if (fact.submission || !noticeDeliveries.has(fact.turnId)) {
            throw new Error('replay: silent turn is not a delivered background notice');
          }
          if (fact.input.length === 0) throw new Error('replay: silent turn has no planning input');
          // Planning input is provider context, not a human admission, so it does not anchor memory.
          for (const item of fact.input) slots.push({ item });
          silentTurns.add(fact.turnId);
        } else {
          let lastHuman: Slot | undefined;
          const input = startsDirectHumanWindow(fact, queue.state.records)
            ? planDirectTiming(clock, queue.state.records, fact.input).modelInput
            : fact.input;
          const durableInput = fact.persistentNotice ? withNotice(input, fact.persistentNotice) : input;
          for (const item of durableInput) {
            const slot = appendHuman(item);
            if (item.type === 'user_message') lastHuman = slot;
          }
          if (lastHuman) {
            humanSlots.set(fact.turnId, lastHuman);
            attachPersonal(fact.turnId);
          }
        }
        startedTurns.add(fact.turnId);
        lastRootTurnId = fact.turnId;
        active = createActiveReplayTurn(fact.turnId);
        break;
      }
      case 'text_delta': {
        const turn = requireActive(fact.turnId, fact.type);
        appendReplayDelta(turn, fact, slots);
        break;
      }
      case 'item':
        appendReplayItem(requireActive(fact.turnId, fact.type), fact, slots);
        break;
      case 'tool_started':
        recordReplayStart(requireActive(fact.turnId, fact.type), fact);
        break;
      case 'tool_finished': {
        const turn = requireActive(fact.turnId, fact.type);
        const execution = turn.executions.get(fact.executionId);
        if (!execution?.start) throw new Error(`replay: finish without start for ${fact.executionId}`);
        if (execution.result) throw new Error(`replay: duplicate finish for ${fact.executionId}`);
        execution.result = fact.result;
        break;
      }
      case 'interaction_opened': {
        const turn = requireActive(fact.turnId, fact.type);
        const { request } = fact;
        if (request.turnId !== turn.turnId) throw new Error(`replay: interaction ${request.requestId} has wrong turn`);
        if (turn.interactions.has(request.requestId) || turn.closedInteractions.has(request.requestId)) {
          throw new Error(`replay: duplicate interaction ${request.requestId}`);
        }
        turn.interactions.set(request.requestId, fact);
        break;
      }
      case 'interaction_closed': {
        const turn = requireActive(fact.turnId, fact.type);
        if (!turn.interactions.delete(fact.requestId)) {
          throw new Error(`replay: closure without open interaction ${fact.requestId}`);
        }
        turn.closedInteractions.add(fact.requestId);
        break;
      }
      case 'budget_opened': {
        const turn = requireActive(fact.turnId, fact.type);
        if (turn.budgets.has(fact.requestId) || turn.closedBudgets.has(fact.requestId))
          throw new Error(`replay: duplicate budget wait ${fact.requestId}`);
        turn.budgets.set(fact.requestId, fact);
        break;
      }
      case 'budget_closed': {
        const turn = requireActive(fact.turnId, fact.type);
        if (!turn.budgets.delete(fact.requestId))
          throw new Error(`replay: closure without open budget wait ${fact.requestId}`);
        turn.closedBudgets.add(fact.requestId);
        break;
      }
      case 'budget_observed':
        requireActive(fact.turnId, fact.type);
        break;
      case 'usage':
        requireActive(fact.turnId, fact.type);
        pendingUsage = fact;
        break;
      case 'compaction_started':
        requireActive(fact.turnId, fact.type);
        summarizing = true;
        if (compactions.has(fact.compactionId)) throw new Error('replay: duplicate compaction start');
        compactions.set(fact.compactionId, { start: fact });
        break;
      case 'compaction_completed':
      case 'compaction_failed': {
        requireActive(fact.turnId, fact.type);
        summarizing = false;
        pendingUsage = undefined;
        const attempt = requireCompaction(fact.compactionId, fact.turnId);
        if (fact.type === 'compaction_completed' && !attempt.replacement)
          throw new Error('replay: compaction completed without its accepted history replacement');
        if (fact.type === 'compaction_failed' && attempt.replacement)
          throw new Error('replay: compaction failed after its accepted history replacement');
        compactions.set(fact.compactionId, { ...attempt, outcome: fact });
        // Requests are references to physical accounting, not another charge or response receipt.
        break;
      }
      case 'history_replaced': {
        if (fact.supersededTurnId !== undefined && fact.supersededTurnId !== lastRootTurnId)
          throw new Error('replay: retry supersession does not name the prior root turn');
        if (fact.compactionId !== undefined) {
          if (fact.reason !== 'compaction' || fact.turnId === undefined)
            throw new Error('replay: compaction replacement has no owning compaction turn');
          const attempt = requireCompaction(fact.compactionId, fact.turnId);
          if (attempt.replacement) throw new Error('replay: duplicate compaction replacement');
          compactions.set(fact.compactionId, { ...attempt, replacement: fact });
        }
        if (fact.turnId !== undefined) {
          const turn = requireActive(fact.turnId, fact.type);
          if (hasUnsettledReplayRoots(turn))
            throw new Error('replay: history replacement has unsettled physical tool debt');
          turn.partials.clear();
        } else if (active) throw new Error('replay: session-wide history replacement during an active turn');
        slots = fact.history.map((item) => ({ item }));
        compactionState =
          fact.reason === 'compaction'
            ? {
                ...(fact.rearmAtEstimatedTokens === undefined
                  ? {}
                  : { rearmAtEstimatedTokens: fact.rearmAtEstimatedTokens }),
                ...(fact.rearmAtRenderedTokens === undefined
                  ? {}
                  : { rearmAtRenderedTokens: fact.rearmAtRenderedTokens }),
                ...(fact.checkpointReceipts === undefined ? {} : { checkpointReceipts: fact.checkpointReceipts }),
              }
            : undefined;
        break;
      }
      case 'model_response_completed': {
        const turn = requireActive(fact.turnId, fact.type);
        if (turn.responses.has(fact.modelStep)) throw new Error('replay: duplicate model response receipt');
        turn.responses.add(fact.modelStep);
        // A failed stream, a child, or an auxiliary summary cannot measure the root history.
        // Rotation and history replacement already discard this state with the old prefix.
        if (!summarizing) {
          const tokens = pendingUsage?.modelStep === fact.modelStep ? pendingUsage.usage.inputTokens : undefined;
          const { lastInput: _previous, ...checkpoint } = compactionState ?? {};
          compactionState =
            configuration && tokens !== undefined && tokens > 0
              ? { ...checkpoint, lastInput: { provider: configuration.provider, model: configuration.model, tokens } }
              : Object.keys(checkpoint).length
              ? checkpoint
              : undefined;
        }
        pendingUsage = undefined;
        break;
      }
      case 'turn_ended': {
        const turn = requireActive(fact.turnId, fact.type);
        if (
          fact.finalWindow &&
          (fact.finalWindow.turnId !== fact.turnId || fact.finalWindow.record.terminalCause !== fact.terminalCause)
        ) {
          throw new Error('replay: final window does not match its terminal');
        }
        // Repairs belong before the terminal, never appended behind a closed turn.
        if (hasUnsettledReplayRoots(turn) || turn.interactions.size !== 0 || turn.budgets.size !== 0) {
          throw new Error(`replay: turn ${turn.turnId} ended with unsettled calls, interactions or budget waits`);
        }
        finishReplayText(turn);
        if (fact.outcome === 'cancelled') dropUnstartedReplayCalls(turn);
        if (fact.outcome === 'cancelled') cancelledTurns.push({ turn, index: consumed - 1 });
        active = null;
        lastOutcome = fact.outcome;
        break;
      }
      default: {
        const type: unknown = (fact as { type?: unknown }).type;
        throw new Error(`replay: unknown fact type ${JSON.stringify(String(type))}`);
      }
    }
  };

  const finish = (options: ReplayOptions, repairActiveTurn: boolean): ReplayedConversation => {
    const recoveryFacts: Fact[] = []; // fresh per call: earlier results are held by callers and the cache
    if (options.recoverQueue !== false) {
      const start = queue.missingStart();
      if (start) {
        recoveryFacts.push(start);
        consume(start);
      }
    }
    // A closure-mutated active turn is read through a function so TS does not
    // mistake the initial null for a lifetime invariant.
    const unfinished = (): ActiveTurn | null => active;
    const turn = unfinished();
    if (turn && repairActiveTurn) {
      const repairs: Fact[] = [...recoverReplayRoots(turn, options.rootSettlement)];
      for (const { request } of turn.interactions.values())
        repairs.push({
          type: 'interaction_closed',
          turnId: turn.turnId,
          requestId: request.requestId,
          resolution: { kind: 'interrupted' },
        });
      for (const { requestId } of turn.budgets.values())
        repairs.push({
          type: 'budget_closed',
          turnId: turn.turnId,
          requestId,
          decision: { kind: 'stop' },
          source: 'system',
        });
      repairs.push({ type: 'turn_ended', turnId: turn.turnId, outcome: 'interrupted' });
      for (const fact of repairs) {
        recoveryFacts.push(fact);
        consume(fact);
      }
    }
    if (turn && !repairActiveTurn) finishReplayText(turn);
    for (const cancelled of cancelledTurns)
      settleCancelledReplayStep(cancelled.turn, cancelled.index < (options.openedAt ?? 0));
    if (options.recoverQueue !== false) {
      recoveryFacts.push(...queue.reconcileTerminal(), ...queue.pausePending());
    }
    rotation.assertComplete();
    for (const turnId of noticeDeliveries) {
      if (!silentTurns.has(turnId)) throw new Error('replay: background notice delivery has no silent turn');
    }
    const background = backgroundAudit.project(sessionId, (branchFacts) =>
      replayProjection(branchFacts, { recoverQueue: false }, options.recoverQueue !== false),
    );
    recoveryFacts.push(...background.recoveryFacts);
    return {
      status: unfinished() !== null || lastOutcome === 'interrupted' ? 'interrupted' : 'idle',
      history: slots.flatMap(({ item }) => (item === null ? [] : [item])),
      nextTurn: queue.nextTurn,
      recoveryFacts,
      queue: queue.state,
      context,
      background: background.background,
      commands: commandReceipts,
      notifications,
      branches: background.branches,
      externalSessions: background.externalSessions,
      compactions: [...compactions.values()],
      ...(compactionState ? { compactionState } : {}),
    };
  };
  return { consume, finish };
}
