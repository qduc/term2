/** Owns task/check-in publication, nested branches and notification admission. */
import { randomUUID } from 'node:crypto';
import type { TurnHandle, TurnId, TurnDeps } from '../engine/index.js';
import type { Item, ModelError } from '../model/index.js';
import type { Fact } from './facts.js';
import type { DirectOrigin } from './facade-types.js';
import type { Conversation, ConversationDeps } from './types.js';
import type { CommandAdmission } from './conversation-command-admission.js';
import { ConversationJournal } from './conversation-journal.js';
import { ConversationGeneration } from './conversation-generation.js';
import { DirectRunBudgets } from './run-budget.js';
import { DirectBackgroundTasks } from './background.js';
import { directShellTasks } from './shell-tasks.js';
import { DirectBackgroundCheckIns } from './background-check-ins.js';
import { DirectTaskActivity } from './task-activity.js';
import { DirectSubagents } from './subagent.js';
import { createDirectBranchDriver, type DirectNestedAuthority } from './branches.js';
import { createExternalBranchDriver } from './external/external-branch.js';
import { searchableHistory } from './external/parent-search.js';
import type { ExternalNestedAuthority } from './external/external-agent-port.js';
import { factFor } from './conversation-turn.js';
import {
  directCheckInNotice,
  directTaskNotice,
  directNoticeText,
  directQuestionNotice,
  directShellOutputNotice,
  pendingDirectNotifications,
} from './notifications.js';

export class ConversationBackground {
  readonly tasks: DirectBackgroundTasks;
  private readonly branchHandles = new Set<TurnHandle>();
  private readonly checkIns: DirectBackgroundCheckIns;
  private readonly activity = new DirectTaskActivity();
  private checkInTimer: ReturnType<typeof setInterval> | undefined;
  constructor(
    private readonly deps: ConversationDeps,
    private readonly journal: ConversationJournal,
    private readonly generation: ConversationGeneration,
    private readonly runBudgets: DirectRunBudgets,
    private readonly admission: Pick<CommandAdmission, 'closed' | 'newTurnId' | 'start'> & {
      busy(): boolean;
      destination(): string | undefined;
    },
  ) {
    this.tasks = new DirectBackgroundTasks({
      sessionId: this.journal.facts.find((fact) => fact.type === 'session_started')!.id,
      sink: {
        accept: (fact) => {
          const taskId =
            fact.type === 'task_started'
              ? fact.task.taskId
              : fact.type === 'task_interaction_opened'
              ? fact.request.taskId
              : fact.taskId;
          const previous = this.journal.taskStates.find((task) => task.taskId === taskId);
          // A foreground child's stop and result are its parent's to see, never a new orchestrator turn.
          const notice =
            previous &&
            !this.admission.closed &&
            (fact.type === 'task_question_opened'
              ? directQuestionNotice(previous, fact.question)
              : fact.type === 'task_backgrounded'
              ? directTaskNotice(previous, 'background')
              : // Legacy tells the model only about a user's stop of a background task; a cancelled turn's own work
              // is not one, and a model's stop answers in its own tool result.
              fact.type === 'task_stop_requested' && previous.mode === 'background' && fact.by !== 'model'
              ? directTaskNotice(previous, 'stop')
              : fact.type === 'task_finished' && previous.mode === 'background'
              ? directTaskNotice(previous, 'finished', fact.result, fact.at)
              : undefined);
          if (
            (this.admission.closed &&
              (fact.type === 'task_started' ||
                fact.type === 'task_interaction_opened' ||
                fact.type === 'task_question_opened')) ||
            !this.journal.recover() ||
            !this.journal.commit([fact, ...(notice ? [{ type: 'background_notice_enqueued' as const, notice }] : [])])
          )
            throw new Error(this.journal.failure?.message ?? 'Session is closed');
          this.activity.accepted(fact);
          // The accepted projection already includes this wait/transfer; live task state may lag the sink.
          this.runBudgets.taskWaits(this.journal.taskStates);
        },
        publish: (event) => {
          if (event.type === 'task_progress' && event.kind === 'tool_progress')
            this.activity.shellOutput(event.taskId, event.chunk);
          this.deps.publishTask?.(event);
        },
        failed: this.journal.poison,
        settled: (taskId) => this.journal.taskStates.find((task) => task.taskId === taskId && task.result),
      },
    });
    this.checkIns = new DirectBackgroundCheckIns({
      tasks: this.tasks,
      settings: () => this.generation.supplied?.backgroundCheckIns?.() ?? { enabled: false, intervalMs: 1 },
      emit: (event) => {
        if (this.admission.closed || this.journal.failure) return;
        if (
          !this.journal.commit([
            {
              type: 'background_notice_enqueued',
              notice: directCheckInNotice(event, this.activity.details(event.details)),
            },
          ])
        )
          throw new Error(this.journal.failure!.message);
      },
    });
  }
  readonly configureTaskCheckIn: Conversation['configureTaskCheckIn'] = (target, policy) =>
    this.admission.closed || this.journal.failure
      ? { ok: false, code: 'not_active' }
      : this.checkIns.configure(target, policy);
  shellTaskPort(parent: Parameters<NonNullable<ConversationDeps['shellTasks']>>[0], origin?: DirectOrigin) {
    return directShellTasks(this.tasks, parent, origin, (task, key, text) => {
      if (this.admission.closed || this.journal.failure) return;
      if (
        !this.journal.commit([{ type: 'background_notice_enqueued', notice: directShellOutputNotice(task, key, text) }])
      )
        throw new Error(this.journal.failure!.message);
    });
  }
  startCheckIns(): void {
    this.checkInTimer = this.generation.supplied?.backgroundCheckIns
      ? setInterval(() => {
          try {
            this.checkIns.tick();
          } catch (error) {
            this.journal.poison(error);
          }
        }, 30_000)
      : undefined;
    this.checkInTimer?.unref();
  }
  nested(
    turnDeps: ConversationDeps,
    rootTurnId: TurnId,
    origin: DirectOrigin | undefined,
  ): NonNullable<TurnDeps['runNested']> {
    const runNested: NonNullable<TurnDeps['runNested']> = async (nested, parent) => {
      if (!turnDeps.authorizeNested) throw new Error('App has not supplied direct nested authority');
      // Preserve the exact host-produced request for the surface's WeakMap authority lookup.
      const authority = await turnDeps.authorizeNested(nested, parent);
      parent.signal.throwIfAborted();
      const accept = (fact: Fact & { type: `branch_${string}` }): void => {
        if (!this.journal.commit([fact])) throw new Error(this.journal.failure!.message);
        this.activity.accepted(fact);
      };
      const driver = authority.external
        ? createExternalBranchDriver({
            parentTurnId: parent.turnId,
            rootTurnId,
            authority: authority as DirectNestedAuthority & { readonly external: ExternalNestedAuthority },
            accept,
            maxOutputChars: Number(
              turnDeps.toolContext?.settings.get('tools.maxOutputChars' as import('../config/index.js').SettingKey) ??
                20_000,
            ),
            openBudget: (turnId) => this.runBudgets.open(turnId, parent.turnId, turnDeps.budget) !== undefined,
            acceptCost: (turnId, record) => {
              if (!this.journal.commit([this.runBudgets.costFact(turnId, record)]))
                throw new Error(this.journal.failure!.message);
            },
            parentHistory: () => searchableHistory(this.journal.liveReplay()),
          })
        : createDirectBranchDriver({
            createDeps: (branchTurnId) => ({
              ...turnDeps,
              onTurnBoundary: ({ turnId }) => this.tasks.releaseParent(turnId),
              budget: this.runBudgets.open(branchTurnId, parent.turnId, turnDeps.budget),
              runNested,
              subagents: this.subagentPort,
              shellTasks: (parent) => this.shellTaskPort(parent, origin),
            }),
            parentTurnId: parent.turnId,
            rootTurnId,
            authority,
            accept,
            acceptCost: (turnId, record) => {
              if (!this.journal.commit([this.runBudgets.costFact(turnId, record)]))
                throw new Error(this.journal.failure!.message);
            },
            factFor,
            handles: this.branchHandles,
            publish: turnDeps.publishBranch,
          });
      const agents = new DirectSubagents({ tasks: this.tasks, driver });
      const handle = agents.start({
        role: authority.role,
        task: authority.label,
        run: authority.request,
        workspace: authority.workspace,
        mode: nested.mode ?? 'foreground',
        ...(nested.name ? { name: nested.name } : {}),
        parentSignal: parent.signal,
        parentTurnId: parent.turnId,
        parentExecutionId: parent.parentExecutionId,
        ...(origin ? { origin } : {}),
      });
      if (nested.mode === 'background')
        return { runId: handle.runId, items: [], outcome: { kind: 'background', runId: handle.runId } };
      const result = await agents.waitForForeground(handle);
      if (result.kind === 'background')
        return { runId: handle.runId, items: [], outcome: { kind: 'background', runId: result.taskId } };
      if (result.result.value) return { ...result.result.value, runId: handle.runId };
      if (result.result.kind === 'failed')
        return { runId: handle.runId, items: [], outcome: { kind: 'failed', error: result.result.error } };
      return {
        runId: handle.runId,
        items: [],
        outcome: { kind: result.result.kind === 'cancelled' ? 'cancelled' : 'interrupted' },
      };
    };
    return runNested;
  }
  readonly subagentPort: NonNullable<ConversationDeps['subagents']> = (parent) => {
    const check = (): void => {
      parent.signal.throwIfAborted();
      if (this.admission.closed || this.journal.failure)
        throw new Error(this.journal.failure?.message ?? 'Session is closed');
    };
    const get = (target: string): import('../tools/index.js').SubagentTaskState | undefined => {
      check();
      const task = this.tasks.get(target) ?? this.journal.taskStates.find((task) => task.taskId === target);
      return task?.kind === 'subagent' ? { ...task, kind: 'subagent' } : undefined;
    };
    return {
      list: () => {
        check();
        const live = new Map(this.tasks.list().map((task) => [task.taskId, task]));
        return this.journal.taskStates.flatMap((accepted) => {
          const task = live.get(accepted.taskId) ?? accepted;
          return task.kind === 'subagent' ? [{ ...task, kind: 'subagent' as const }] : [];
        });
      },
      get,
      wait: async (target, signal) => {
        const current = get(target);
        if (!current || current.result) return current;
        await this.tasks.wait(current.taskId, AbortSignal.any([parent.signal, signal]));
        return get(current.taskId);
      },
      message: (target, message, replyTo) => {
        check();
        return this.tasks.message(target, message, replyTo);
      },
      externalSessions: () => {
        check();
        return this.journal.liveReplay().externalSessions;
      },
      cancel: (target) => {
        const task = get(target);
        if (!task) return { ok: false, code: 'not_found' };
        if (task.result) return { ok: false, code: 'not_active' };
        return this.tasks.requestStop(task.taskId, 'model');
      },
    };
  };
  readonly drain: Conversation['drainBackgroundNotifications'] = (clientRequestId, settings) => {
    if (!clientRequestId.trim()) throw new Error('Background drain requires a nonempty invocation ID');
    if (this.admission.closed || this.journal.failure || !this.journal.recover())
      return { result: { kind: 'not_admitting', reason: this.journal.failure?.message ?? 'Session is closed' } };
    const previous = this.journal.notifications.deliveries.find(
      (delivery) => delivery.clientRequestId === clientRequestId,
    );
    if (previous)
      return {
        result: { kind: 'duplicate', turnId: previous.turnId, notificationIds: [...previous.notificationIds] },
      };
    if (this.admission.destination())
      return { result: { kind: 'not_admitting', reason: `Session rolled over to ${this.admission.destination()}` } };
    if (this.admission.busy()) return { result: { kind: 'busy' } };
    const notices = this.#pending();
    if (!notices.length) return { result: { kind: 'empty' } };
    const turnId = this.admission.newTurnId();
    const notificationIds = notices.map((notice) => notice.id);
    const started = this.admission.start(
      {
        ...settings,
        input: [
          {
            type: 'user_message',
            id: `background:${randomUUID()}` as import('../model/index.js').ItemId,
            content: [{ type: 'text', text: directNoticeText(notices) }],
          },
        ],
      },
      {
        turnId,
        silent: true,
        facts: [{ type: 'background_notices_delivered', clientRequestId, turnId, notificationIds }],
      },
    );
    return { result: { kind: 'started', turnId, notificationIds }, started };
  };
  /**
   * Legacy's interactive app hands notices that settle during a turn to that turn at its next request boundary,
   * as one user message after any steers, instead of waking a turn of its own afterwards. Headless runs do not.
   */
  inject(turnId: TurnId): { readonly facts: readonly Fact[]; readonly items: readonly Item[] } {
    const notices = this.generation.supplied?.unattended === false ? this.#pending() : [];
    if (!notices.length) return { facts: [], items: [] };
    const item: Item = {
      type: 'user_message',
      id: `background:${randomUUID()}` as Item['id'],
      content: [{ type: 'text', text: directNoticeText(notices) }],
    };
    return {
      facts: [
        {
          type: 'background_notices_delivered',
          clientRequestId: `inject_${randomUUID()}`,
          turnId,
          notificationIds: notices.map((notice) => notice.id),
          injected: { messageId: item.id, text: directNoticeText(notices) },
        },
      ],
      items: [item],
    };
  }
  /**
   * Notices an earlier process left pending (or recovery wrote on open), delivered ahead of the first human message
   * of the turn about to start, so that the model reads them before the new instruction, as the TUI's attach-time
   * drain gives it, and the newer instruction stays the last thing it reads. It costs no request of its own: the
   * delivery is committed before that turn's admission, so the turn's history already holds it.
   */
  deliverReopened(turnId: TurnId): void {
    const pending = this.#pending();
    if (!pending.length) return;
    const reopened = new Set(
      this.journal.facts
        .slice(0, this.journal.reopenedAt)
        .flatMap((fact) => (fact.type === 'background_notice_enqueued' ? [fact.notice.id] : [])),
    );
    const notices = pending.filter((notice) => reopened.has(notice.id));
    if (!notices.length) return;
    const text = directNoticeText(notices);
    const delivered: Fact = {
      type: 'background_notices_delivered',
      clientRequestId: `inject_${randomUUID()}`,
      turnId,
      notificationIds: notices.map((notice) => notice.id),
      injected: { messageId: `background:${randomUUID()}`, text },
    };
    if (!this.journal.commit([delivered])) throw new Error(this.journal.failure!.message);
  }
  #pending() {
    // Only accepted closure disproves a question notice. In particular, a
    // recovered interrupted task has no live continuation to answer. Preserve
    // other notices and unknown questions, and keep historical deliveries valid.
    const closedQuestions = new Set(
      this.journal.facts.flatMap((fact) =>
        fact.type === 'task_question_closed' ? [`question:${fact.taskId}:${fact.messageId}`] : [],
      ),
    );
    return pendingDirectNotifications(this.journal.notifications).filter(
      (notice) => notice.kind !== 'question' || !closedQuestions.has(notice.id),
    );
  }
  poison(error: ModelError): void {
    this.tasks.poison(error);
    for (const handle of this.branchHandles) handle.cancel();
  }
  stopCheckIns(): void {
    if (this.checkInTimer) clearInterval(this.checkInTimer);
  }
}
