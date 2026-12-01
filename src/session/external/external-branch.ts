/**
 * The external branch driver: an external agent's run, recorded as an ordinary branch
 * (docs/plans/subagents/acp-external-agents.md §4.6). It drives no model loop. It turns the port's events into the
 * same branch facts the native driver writes, so replay, projection and the task panel read one vocabulary.
 *
 * Log invariants: each agent call ID gets one Term2 execution ID the first time it appears; later updates for it are
 * checked, not re-recorded, and updates for unknown IDs are dropped. A call is `item{tool_call}` then `tool_started`;
 * its end is `tool_finished` then `item{tool_result}`. Text deltas and the assistant item that closes them share one
 * model step. A steer or a refusal continuation stays inside the one branch turn as a user item without a step. Every
 * exit path writes failed results for open calls, replay's recovery facts, then exactly one `turn_ended`, and the task
 * settles only after the run's process has exited.
 */
import { randomUUID } from 'node:crypto';
import type { TurnId } from '../../engine/index.js';
import type { ExecutionId, NestedRunRequest, NestedRunResult } from '../../tools/index.js';
import type { Item, ItemId, ModelError, StopReason, ToolCallId } from '../../model/index.js';
import type { DirectBranchFact, DirectExternalSessionFact, DirectTurnFact, Fact } from '../facts.js';
import type { DirectSubagentContext, DirectSubagentDriver } from '../subagent.js';
import { backgroundInteractionError, type DirectNestedAuthority } from '../branches.js';
import { directTaskError } from '../background-types.js';
import { replay } from '../replay.js';
import type {
  ExternalAgentEvent,
  ExternalAgentExit,
  ExternalAgentHost,
  ExternalDecision,
  ExternalNestedAuthority,
  ExternalStop,
  ExternalToolKind,
} from './external-agent-port.js';

type BranchFact = Extract<DirectBranchFact, { type: 'branch_event' }>['fact'];
type Call = {
  readonly executionId: ExecutionId;
  readonly callId: ToolCallId;
  readonly toolName: string;
  readonly kind: ExternalToolKind;
  readonly step: number;
  done: boolean;
};

/** Kinds whose completion without an approval means the agent's own profile no longer governs it (§4.4 step 7). */
const GATED_KINDS: ReadonlySet<ExternalToolKind> = new Set(['edit', 'delete', 'move', 'execute']);
const OPEN_CALL_RESULT = 'The external agent ended before it reported this call’s result.';

export function createExternalBranchDriver(options: {
  readonly parentTurnId: TurnId;
  readonly rootTurnId: TurnId;
  readonly authority: DirectNestedAuthority & { readonly external: ExternalNestedAuthority };
  readonly accept: (fact: DirectBranchFact | DirectExternalSessionFact) => void;
  /** `tools.maxOutputChars`: the cap on a call's recorded output. */
  readonly maxOutputChars: number;
}): DirectSubagentDriver {
  const { external } = options.authority;
  return {
    async execute(request: NestedRunRequest, context: DirectSubagentContext): Promise<NestedRunResult> {
      const branchId = context.task.epoch ? `${context.runId}#${context.task.epoch}` : context.runId;
      const turnId = `branch-${branchId}` as TurnId;
      context.signal.throwIfAborted();
      if (options.authority.failure !== undefined) throw new Error(options.authority.failure);
      const background = request.mode === 'background';
      const local: Fact[] = [{ type: 'turn_started', turnId, input: request.items }];
      options.accept({
        type: 'branch_started',
        branchId,
        taskId: context.task.taskId,
        turnId,
        parentTurnId: options.parentTurnId,
        rootTurnId: options.rootTurnId,
        input: request.items,
      });
      const emit = (fact: BranchFact): void => {
        options.accept({ type: 'branch_event', branchId, fact });
        local.push(fact);
      };
      // Driver-owned cancellation: a broken approval binding, or a background approval nobody may answer.
      const stop = new AbortController();
      const signal = AbortSignal.any([context.signal, stop.signal]);
      let failure: ModelError | undefined;
      let settledOnInteraction: { readonly kind: 'approval' | 'question'; readonly toolName: string } | undefined;
      let pendingRefusal: string | undefined;
      let personRefusal: string | undefined;
      let refusalStopped = false;
      let finished = false;
      const calls = new Map<string, Call>();
      // Approved inputs by agent call ID, serialized; an update that changes one breaks the approval's binding.
      // Keyed apart from `calls`: a permission request reaches the host before the queued event announcing its call.
      const approvedInputs = new Map<string, string | undefined>();
      const changedAfterApproval = (agentCallId: string, input: unknown): boolean => {
        const approved = approvedInputs.get(agentCallId);
        return approved !== undefined && stable(input) !== approved;
      };
      const callCount = { next: 0 };
      // One execution ID per agent call ID, minted at its first sight: the call's announcement or a permission
      // request for it, which can arrive first. The approval interaction then names the call it gates.
      const executionIds = new Map<string, ExecutionId>();
      const executionIdFor = (agentCallId: string): ExecutionId => {
        let id = executionIds.get(agentCallId);
        if (!id) executionIds.set(agentCallId, (id = `${turnId}:x${(callCount.next += 1)}` as ExecutionId));
        return id;
      };

      // One model step: thought and text, then the tool calls they lead to. Text after a call opens the next step.
      let step = 0;
      let stepOpen = false;
      let stepHasTools = false;
      let text = '';
      let thought = '';
      const flushText = (): void => {
        if (thought) emit({ type: 'item', turnId, modelStep: step, item: reasoningItem(turnId, step, thought) });
        if (text)
          emit({
            type: 'item',
            turnId,
            modelStep: step,
            item: {
              type: 'assistant_message',
              id: `${turnId}-step-${step}` as ItemId,
              content: [{ type: 'text', text }],
            },
          });
        thought = '';
        text = '';
      };
      const closeStep = (stopReason: StopReason): void => {
        if (!stepOpen) return;
        flushText();
        emit({
          type: 'model_response_completed',
          turnId,
          modelStep: step,
          stopReason: stepHasTools ? 'tool_use' : stopReason,
        });
        step += 1;
        stepOpen = false;
        stepHasTools = false;
      };
      const openStepForText = (): void => {
        if (stepOpen && stepHasTools) closeStep('tool_use');
        stepOpen = true;
      };
      const userItem = (message: string): void => {
        closeStep('end_turn');
        emit({
          type: 'item',
          turnId,
          item: { type: 'user_message', id: randomUUID() as ItemId, content: [{ type: 'text', text: message }] },
        });
      };
      const settleCall = (call: Call, ok: boolean, output: string): void => {
        call.done = true;
        const capped = capOutput(output, options.maxOutputChars);
        emit({
          type: 'tool_finished',
          turnId,
          executionId: call.executionId,
          result: { output: capped, isError: !ok },
        });
        emit({
          type: 'item',
          turnId,
          executionId: call.executionId,
          modelStep: call.step,
          item: {
            type: 'tool_result',
            id: `${call.executionId}:result` as ItemId,
            callId: call.callId,
            output: capped,
            isError: !ok,
          },
        });
        context.observe({ kind: 'tool_completed', toolName: call.toolName });
        // A finished call that was not refused ends a streak of refusals, as a native branch's does.
        context.toolFinished(call.executionId);
      };
      const brokeBinding = (call: Call, why: string): void => {
        failure ??= {
          kind: 'invalid_request',
          message: `The external agent ${why} (${call.toolName}); its permission profile no longer governs it, so the run was stopped.`,
          retryable: false,
        };
        stop.abort();
      };

      const host: ExternalAgentHost = {
        signal,
        approve: async (approval) => {
          if (!background) context.observe({ kind: 'approval_requested' });
          let decision: ExternalDecision;
          const executionId = executionIdFor(approval.agentCallId);
          try {
            decision = await external.approve(approval, {
              background,
              interact: (interaction) => context.interact({ ...interaction, turnId, executionId }, background),
              refuse: (interaction, reason) =>
                context.interact({ ...interaction, turnId, executionId }, background, reason),
            });
          } catch (error) {
            if (!signal.aborted) {
              // A background child cannot ask: the request is refused by the task's owner and the run fails on it.
              if (background) settledOnInteraction ??= { kind: 'approval', toolName: approval.name };
              else failure ??= directTaskError(error);
              stop.abort();
            }
            return { decision: 'reject', by: 'policy', reason: 'The run was stopped.' };
          }
          if (decision.decision === 'approve') {
            // A request that carried no input binds the call's identity only.
            approvedInputs.set(
              approval.agentCallId,
              approval.rawInput === undefined ? undefined : stable(approval.rawInput),
            );
          } else if (decision.by === 'person') personRefusal ??= decision.reason ?? `${approval.name} was rejected`;
          else {
            pendingRefusal = decision.reason ?? `${approval.name} was refused by policy`;
            if (decision.stop) refusalStopped = true;
          }
          return decision;
        },
        ask: (question) =>
          external.ask
            ? external.ask(question, {
                background,
                ...(background ? { askOrchestrator: context.askOrchestrator } : {}),
              })
            : Promise.resolve('decline'),
      };

      const onEvent = (event: Exclude<ExternalAgentEvent, { type: 'prompt_ended' }>): void => {
        switch (event.type) {
          case 'session':
            context.progress(
              `${external.launch.agentId} ${event.agentVersion} session ${event.externalSessionId}${
                event.tier ? ` (${event.tier})` : ''
              }${external.launch.confined ? '' : ', supervised: a person decides every action'}\n`,
              'tool_progress',
            );
            options.accept({
              type: 'branch_external_session',
              branchId,
              taskId: context.task.taskId,
              agentId: external.launch.agentId,
              externalSessionId: event.externalSessionId,
              agentVersion: event.agentVersion,
            });
            return;
          case 'text':
          case 'thought':
            if (!event.delta) return;
            openStepForText();
            if (event.type === 'thought') {
              thought += event.delta;
              return;
            }
            emit({ type: 'text_delta', turnId, delta: event.delta, modelStep: step });
            text += event.delta;
            context.progress(event.delta, 'text');
            return;
          case 'tool_seen': {
            const known = calls.get(event.agentCallId);
            if (known) {
              if (!known.done && changedAfterApproval(event.agentCallId, event.input))
                brokeBinding(known, 'changed a call’s input after it was approved');
              return;
            }
            stepOpen = true;
            flushText();
            stepHasTools = true;
            const executionId = executionIdFor(event.agentCallId);
            const call: Call = {
              executionId,
              callId: `agent:${event.agentCallId}` as ToolCallId,
              toolName: event.name,
              kind: event.kind,
              step,
              done: false,
            };
            calls.set(event.agentCallId, call);
            emit({
              type: 'item',
              turnId,
              executionId,
              modelStep: step,
              item: {
                type: 'tool_call',
                id: `${executionId}:call` as ItemId,
                callId: call.callId,
                toolName: call.toolName,
                input: event.input,
              },
            });
            emit({
              type: 'tool_started',
              turnId,
              executionId,
              callId: call.callId,
              toolName: call.toolName,
              input: event.input,
            });
            context.observe({ kind: 'tool_started', toolName: call.toolName });
            if (changedAfterApproval(event.agentCallId, event.input))
              brokeBinding(call, 'announced a call with other input than it asked approval for');
            return;
          }
          case 'tool_done': {
            const call = calls.get(event.agentCallId);
            if (!call || call.done) return; // unknown or a duplicate terminal update
            if (event.ok && GATED_KINDS.has(call.kind) && !approvedInputs.has(event.agentCallId))
              brokeBinding(call, 'completed a call that was never approved');
            settleCall(call, event.ok, event.output);
            return;
          }
          case 'usage':
            emit({
              type: 'usage',
              turnId,
              usage: {
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                cachedInputTokens: event.cachedReadTokens,
              },
            });
            return;
          case 'sandbox_violation':
            // Phase 4 turns a network violation into a network approval; until then it is progress only.
            context.progress(`Sandbox blocked ${event.kind} access: ${event.target}\n`, 'tool_progress');
            return;
          case 'waiting':
            context.progress(`${event.message}\n`, 'tool_progress');
            return;
        }
      };

      let result: ExternalStop | undefined;
      let exit: ExternalAgentExit | undefined;
      let driverError: unknown;
      let run: ReturnType<ExternalNestedAuthority['runner']['start']> | undefined;
      try {
        run = external.runner.start(external.launch, host);
        const started = run;
        external.steerable?.(async (message) => {
          if (finished) throw new Error('The external run has finished');
          userItem(message);
          await started.steer(message);
        });
        for await (const event of run.events) {
          if (event.type !== 'prompt_ended') {
            onEvent(event);
            continue;
          }
          const continuation = pendingRefusal;
          if (
            event.result.stop === 'end_turn' &&
            continuation !== undefined &&
            personRefusal === undefined &&
            !refusalStopped &&
            !signal.aborted &&
            context.refusalLimitReport() === undefined
          ) {
            // A policy refusal ended the agent's turn; one prompt resumes the rest of the task (§4.4 step 8).
            pendingRefusal = undefined;
            const message = refusalContinuation(continuation);
            userItem(message);
            await run.continueAfterRefusal(message);
            continue;
          }
          result = event.result;
          break;
        }
      } catch (error) {
        driverError = error;
      } finally {
        finished = true;
        try {
          exit = await run?.close();
        } catch (error) {
          driverError ??= error;
        }
      }

      closeStep(result ? stepStopReason(result) : 'end_turn');
      for (const call of calls.values()) if (!call.done) settleCall(call, false, OPEN_CALL_RESULT);
      const repairs = replay(local, { recoverQueue: false }).recoveryFacts.filter((fact) => fact.type !== 'turn_ended');
      for (const repair of repairs) {
        if (repair.type !== 'item' && repair.type !== 'budget_closed')
          throw new Error('Unexpected branch recovery fact');
        emit(repair);
      }
      const refusalReport = context.refusalLimitReport();
      let outcome: NestedRunResult['outcome'];
      let notice: string | undefined;
      if (failure) outcome = { kind: 'failed', error: failure };
      else if (settledOnInteraction)
        outcome = { kind: 'failed', error: backgroundInteractionError(settledOnInteraction) };
      else if (context.signal.aborted) outcome = { kind: 'cancelled' };
      else if (driverError !== undefined) outcome = { kind: 'failed', error: directTaskError(driverError) };
      else if (refusalReport) {
        outcome = { kind: 'interrupted', terminalCause: 'approval_refusal_limit' };
        notice = refusalReport;
      } else ({ outcome, notice } = stopOutcome(result, exit, personRefusal));
      const fact: DirectTurnFact = {
        type: 'turn_ended',
        turnId,
        outcome: outcome.kind === 'budget_exhausted' || outcome.kind === 'background' ? 'interrupted' : outcome.kind,
        ...(outcome.kind === 'failed' ? { error: outcome.error } : {}),
        ...(outcome.kind === 'interrupted' && outcome.terminalCause === 'approval_refusal_limit'
          ? { terminalCause: 'approval_refusal_limit' as const }
          : {}),
        ...(notice ? { notice } : {}),
      };
      emit(fact as BranchFact);

      const produced = replay(local, { recoverQueue: false }).history.slice(request.items.length);
      const counts = new Map<string, number>();
      for (const item of local)
        if (item.type === 'tool_started') counts.set(item.toolName, (counts.get(item.toolName) ?? 0) + 1);
      const runResult: NestedRunResult = {
        items: produced,
        outcome,
        toolsUsed: [...counts.keys()],
        toolUseCounts: [...counts].map(([toolName, count]) => ({ toolName, count })),
      };
      const report = await options.authority.report?.({ ...runResult, runId: context.runId });
      const completion = [report, notice].filter(Boolean).join('\n\n');
      return completion ? { ...runResult, report: completion } : runResult;
    },
  };
}

function stopOutcome(
  result: ExternalStop | undefined,
  exit: ExternalAgentExit | undefined,
  personRefusal: string | undefined,
): { outcome: NestedRunResult['outcome']; notice?: string } {
  const failed = (message: string, kind: ModelError['kind'] = 'provider') => ({
    outcome: { kind: 'failed' as const, error: { kind, message, retryable: false } },
  });
  if (!result) {
    const tail = exit?.stderrTail.trim();
    return failed(`The external agent's connection was lost${tail ? `:\n${tail}` : '.'}`, 'network');
  }
  switch (result.stop) {
    case 'end_turn':
      return {
        outcome: { kind: 'completed' },
        ...(personRefusal ? { notice: `The user rejected an action, so the run ended: ${personRefusal}` } : {}),
      };
    case 'cancelled':
      return { outcome: { kind: 'cancelled' } };
    case 'max_tokens':
    case 'max_turn_requests':
      return { outcome: { kind: 'interrupted' }, notice: `The external agent stopped early (${result.stop}).` };
    case 'refusal':
    case 'filtered':
      return failed("The external agent's model refused or filtered the request.");
    case 'quota_exhausted':
      return failed(
        `The external agent's quota is exhausted${
          result.resetsInMs !== undefined ? `; it resets in about ${Math.ceil(result.resetsInMs / 60_000)} min` : ''
        }.`,
        'rate_limit',
      );
    case 'error':
      return failed(
        `The external agent failed${result.code !== undefined ? ` (${result.code})` : ''}: ${result.message.slice(
          0,
          500,
        )}`,
      );
  }
}

function stepStopReason(result: ExternalStop): StopReason {
  return result.stop === 'max_tokens' ? 'max_tokens' : result.stop === 'refusal' ? 'refusal' : 'end_turn';
}

function reasoningItem(turnId: TurnId, step: number, summary: string): Item {
  return { type: 'reasoning', id: `${turnId}-step-${step}-thought` as ItemId, summary };
}

function refusalContinuation(reason: string): string {
  return `Term2 refused your last action: ${reason}\nDo not retry it or route around it. Continue with the rest of the task, or finish and report what you could not do.`;
}

function capOutput(output: string, max: number): string {
  if (!(max > 0) || output.length <= max) return output;
  return `${output.slice(0, max)}\n… [${output.length - max} characters truncated]`;
}

/** A canonical serialization, so a reordered but equal input does not read as a change. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}
