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
import type { ModelRequestCost } from '../../shared/cost/model-cost.js';
import { redactAgentTokens, redactTokensDeep } from '../../shared/lib/agent-token-redaction.js';
import type { DirectBranchFact, DirectExternalSessionFact, DirectTurnFact, Fact } from '../facts.js';
import type { DirectSubagentContext, DirectSubagentDriver } from '../subagent.js';
import type { DirectNestedAuthority } from '../branches.js';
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
import { createNetworkRequests } from './network-requests.js';
import { bridgeHost } from './parent-search.js';
import {
  capOutput,
  networkGrantNotice,
  reasoningItem,
  refusalContinuation,
  stable,
  runOutcome,
  stepStopReason,
  usageCost,
} from './external-outcome.js';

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
  /**
   * Opens the branch's run budget under its parent's, as the native driver's deps do; false when the session runs
   * without one. Each prompt's usage is then committed through `acceptCost` as a `request_cost_recorded` fact.
   */
  readonly openBudget?: (turnId: TurnId) => boolean;
  readonly acceptCost?: (turnId: TurnId, record: ModelRequestCost) => void;
  /** What the bridge's read-only search may read of the parent conversation (parent-search.ts `searchableHistory`). */
  readonly parentHistory?: () => readonly Item[];
}): DirectSubagentDriver {
  const { external } = options.authority;
  return {
    async execute(request: NestedRunRequest, context: DirectSubagentContext): Promise<NestedRunResult> {
      const branchId = context.task.epoch ? `${context.runId}#${context.task.epoch}` : context.runId;
      const turnId = `branch-${branchId}` as TurnId;
      context.signal.throwIfAborted();
      if (options.authority.failure !== undefined) throw new Error(options.authority.failure);
      const background = request.mode === 'background';
      const budgeted = options.openBudget?.(turnId) === true;
      // The external branch gets a redacted copy; the parent's tool-call record is unchanged.
      const input = redactTokensDeep(request.items);
      const local: Fact[] = [{ type: 'turn_started', turnId, input }];
      options.accept({
        type: 'branch_started',
        branchId,
        taskId: context.task.taskId,
        turnId,
        parentTurnId: options.parentTurnId,
        rootTurnId: options.rootTurnId,
        input,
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
      let run: ReturnType<ExternalNestedAuthority['runner']['start']> | undefined;
      // Prompts this driver has sent; a `prompt_ended` for an older one was queued before a later steer went out, and
      // the run settles only on the newest prompt's end (§4.6, the Phase 1 verifier's note).
      let sent = 1;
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
      const recordPrompt = (message: string): string => {
        const text = redactAgentTokens(message);
        closeStep('end_turn');
        emit({
          type: 'item',
          turnId,
          item: { type: 'user_message', id: randomUUID() as ItemId, content: [{ type: 'text', text }] },
        });
        return text;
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

      // An approval nobody may answer: a background child cannot ask, so the run fails on it (§4.4 step 4).
      const unanswered = (toolName: string, error: unknown): void => {
        if (signal.aborted) return;
        if (background) settledOnInteraction ??= { kind: 'approval', toolName };
        else failure ??= directTaskError(error);
        stop.abort();
      };
      // A refused destination is decided as a native sandboxed command's (§4.3 "Network grants"). A grant is written to
      // the run at once and counts once srt has applied it (grant-channel.ts); the agent hears of it when its prompt
      // ends, in the continuation prompt, not from a steer that would cut short its work (seen live, agy 1.5.21).
      const grantedTargets: string[] = [];
      const network = createNetworkRequests({
        grants: external.network,
        context: {
          background,
          interact: (interaction) =>
            context.interact({ ...interaction, turnId }, background).catch((error: unknown) => {
              unanswered(interaction.toolName, error);
              throw error;
            }),
          refuse: (interaction, reason) => context.interact({ ...interaction, turnId }, background, reason),
        },
        granted: async (target) => {
          if (finished || signal.aborted || !run) return;
          if (await run.grantNetwork([target])) grantedTargets.push(target);
          else context.progress(`The sandbox did not apply the network grant for ${target}\n`, 'tool_progress');
        },
      });
      const host: ExternalAgentHost = {
        signal,
        ...(options.parentHistory && external.launch.confined
          ? { bridge: bridgeHost(options.parentHistory, (line) => context.progress(line, 'tool_progress')) }
          : {}),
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
            unanswered(approval.name, error);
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
            // An agent that carries on after a refusal heard it as the call's result; it needs no continuation.
            if (!run?.continuesAfterRefusal)
              pendingRefusal = decision.reason ?? `${approval.name} was refused by policy`;
            if (decision.stop) refusalStopped = true;
          }
          return decision;
        },
        ask: (question) =>
          external.ask
            ? external.ask(question, {
                background,
                interact: (interaction) => context.interact({ ...interaction, turnId }, background),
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
            // Subscription spend (design §4.6): one unpriced record per prompt, counted toward the parent's tree.
            if (budgeted)
              options.acceptCost?.(
                turnId,
                usageCost(event, `${branchId}:${event.prompt}`, {
                  provider: request.model.provider,
                  model: external.launch.config['model'] ?? request.model.model,
                }),
              );
            return;
          case 'sandbox_violation':
            if (network.violation(event.target, event.kind === 'network' ? event.destination : undefined))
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
      try {
        const { launch } = external;
        run = external.runner.start(
          {
            ...launch,
            prompt: redactAgentTokens(launch.prompt),
            systemAppend: redactAgentTokens(launch.systemAppend),
          },
          host,
        );
        context.steer((message) => {
          if (finished || signal.aborted) return false;
          const prompt = recordPrompt(message);
          sent += 1;
          // The steer resumes the agent itself, so a refusal before it needs no continuation prompt of its own.
          pendingRefusal = undefined;
          // A steer that cannot go out ends with the run itself, which reports that failure as its last prompt.
          void run?.steer(prompt).catch(() => undefined);
          return true;
        });
        for await (const event of run.events) {
          if (event.type !== 'prompt_ended') {
            onEvent(event);
            continue;
          }
          if (event.prompt > 0 && event.prompt < sent) continue;
          // A network decision still open may grant a destination, which the continuation below reports.
          await network.settled(signal);
          // A steer sent meanwhile supersedes this prompt; its own end settles the run.
          if (event.prompt > 0 && event.prompt < sent) continue;
          const continuation = pendingRefusal;
          const grants = grantedTargets.splice(0);
          if (
            event.result.stop === 'end_turn' &&
            (continuation !== undefined || grants.length > 0) &&
            personRefusal === undefined &&
            !refusalStopped &&
            !signal.aborted &&
            context.refusalLimitReport() === undefined
          ) {
            // A policy refusal ended the agent's turn, or a destination it was refused is now granted: one prompt resumes
            // the rest of the task (§4.4 step 8, §4.3). A person's reject or the refusal limit resumes nothing.
            pendingRefusal = undefined;
            const prompt = recordPrompt(
              [
                ...grants.map(networkGrantNotice),
                ...(continuation !== undefined ? [refusalContinuation(continuation)] : []),
              ].join('\n'),
            );
            sent += 1;
            await run.continueAfterRefusal(prompt);
            continue;
          }
          result = event.result;
          // Closing the event stream on `break` can yield; a steer in that window must be refused, not sent.
          finished = true;
          break;
        }
      } catch (error) {
        driverError = error;
      } finally {
        finished = true;
        // Until the task settles, report closing runs as inactive, not as lacking steering support.
        context.steer(() => false);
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
      const { outcome, notice } = runOutcome({
        failure,
        settledOnInteraction,
        aborted: context.signal.aborted,
        driverError,
        refusalReport,
        result,
        exit,
        personRefusal,
      });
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

      const produced = replay(local, { recoverQueue: false }).history.slice(input.length);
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
