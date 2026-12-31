/**
 * Hosts the ported legacy approval/ask_user prompt for the foreground turn's request, as legacy's app.tsx,
 * BottomArea and use-app-keyboard-shortcuts do: the prompt replaces the composer under the divider; `y`/`n` are
 * global shortcuts; Deny opens the composer as a "Why?" reason prompt; "Something else…" opens it as an
 * "Answer:" prompt with the question kept above; Escape (and Ctrl+C) interrupt. Multi-question answers are
 * collected here like legacy's pending-interaction state, then sent once with the wire's question IDs.
 */
import React, { useRef, useState, type MutableRefObject } from 'react';
import { Box, Text } from 'ink';
import { MultilineInput } from 'ink-prompt';
import {
  ASK_USER_NO_ANSWER_RESULT,
  type WireDecision,
  type WireGrant,
  type WireReviewingApproval,
} from '../../protocol/wire.js';
import type { TuiConnection } from './integration.js';
import type { InteractionView, TuiState } from './state.js';
import { answerInteraction, WireCommandFailure } from './commands.js';
import { useInteractionInput, type InteractionInput, type InteractionInputHandler } from './interaction-input.js';
import ApprovalPrompt, { type ApprovalDescriptor } from './approval-prompt.js';
import { useTheme } from './presentation/components/theme.js';
import { useSkin } from './presentation/skins/SkinContext.js';
import { useTerminalSize } from './terminal.js';

type AskUserAnswer = string | string[];
const GRANTS: readonly WireGrant[] = [
  'network-allow-once',
  'allow-project',
  'allow-remember',
  'unsandboxed-once',
  'allow-folder-session',
  'allow-edit-file-session',
  'allow-edit-folder-session',
  'docker-allow-once',
  'docker-allow-session',
  'docker-allow-project',
];

/** Which owner's request the prompt shows; legacy resolves each one differently. */
type PromptRequest = {
  readonly interaction: InteractionView;
  readonly owner: 'turn' | 'nested' | 'background';
  readonly agentName: string;
  readonly backgroundCount: number;
};

/**
 * app.tsx effectivePendingApproval: a background child's request first, then the turn's own, then a foreground
 * (script) child's, named as legacy names them. A request just answered is gone, as legacy clears it on answer.
 */
export function promptRequest(state: TuiState, answeredId: string | null): PromptRequest | undefined {
  const taskOf = (item: InteractionView) => state.tasks.find((task) => task.id === item.taskId);
  const open = state.interactions.filter((item) => item.id !== answeredId);
  const background = open.filter((item) => item.taskId && taskOf(item)?.wire?.mode === 'background');
  const root = open.find((item) => item.turnId === state.activeTurnId && !item.taskId);
  const nested = open.find((item) => item.taskId && taskOf(item)?.wire?.mode !== 'background');
  const backgroundCount = background.length;
  if (background[0]) {
    const interaction = background[0];
    const external = externalAgentName(interaction.presentation?.origin);
    const agent = external ? `${external} ${interaction.taskId}` : undefined;
    const agentName = `${agent ?? interaction.taskId} (${interaction.toolName ?? interaction.title})`;
    return { interaction, owner: 'background', agentName, backgroundCount };
  }
  if (root) return { interaction: root, owner: 'turn', agentName: 'Agent', backgroundCount };
  if (!nested) return undefined;
  const role = taskOf(nested)?.role ?? taskOf(nested)?.wire?.role ?? 'agent';
  // An external agent's request says who is asking (presentation.origin is display-only; it grants nothing).
  const external = externalAgentName(nested.presentation?.origin);
  const agentName = external ? `${external} (${role})` : `Script child agent (${role})`;
  return { interaction: nested, owner: 'nested', agentName, backgroundCount };
}

/** The display name of an external agent's `presentation.origin`; undefined for Term2's own requests. */
function externalAgentName(origin: unknown): string | undefined {
  return origin === 'antigravity' ? 'Antigravity' : origin === 'claude' ? 'Claude Code' : undefined;
}

/** Legacy's ApprovalDescriptor, from the direct-wire request (the data-access half of the port). */
/**
 * Legacy interruption-info.ts getCommandFromArgs: a turn's (and a background child's) approval carries only the
 * command when there is one, so the prompt cannot parse shell Cwd/Timeout rows from it. A script child's carries
 * its prepared arguments as JSON (app.tsx projectNestedApproval).
 */
function argumentsText(input: unknown, nested: boolean): string {
  const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
  if (!nested && record?.command !== undefined) return String(record.command);
  if (!nested && Array.isArray(record?.commands)) return (record.commands as unknown[]).join('\n');
  return JSON.stringify(input ?? {});
}

function approvalDescriptor(
  view: InteractionView,
  agentName: string,
  owner: PromptRequest['owner'],
): ApprovalDescriptor {
  const nested = owner === 'nested';
  const presentation = (view.presentation ?? {}) as Record<string, unknown>;
  const record = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const advisory = record(presentation.llmAdvisory);
  return {
    agentName,
    toolName: view.toolName ?? view.title,
    argumentsText: argumentsText(view.input, nested),
    // The turn's own interruption keeps its raw arguments (the prompt reads `sandbox` from them).
    ...(owner === 'turn' ? { rawInterruption: { arguments: JSON.stringify(view.input ?? {}) } } : {}),
    ...(view.callId ? { callId: view.callId } : {}),
    ...(advisory &&
    typeof advisory.reasoning === 'string' &&
    typeof advisory.model === 'string' &&
    typeof advisory.approved === 'boolean'
      ? {
          llmAdvisory: {
            reasoning: advisory.reasoning,
            model: advisory.model,
            approved: advisory.approved,
            ...(advisory.source === 'system' || advisory.source === 'llm' ? { source: advisory.source } : {}),
            ...(typeof advisory.riskLevel === 'string' ? { riskLevel: advisory.riskLevel } : {}),
            ...(typeof advisory.authorization === 'string' ? { authorization: advisory.authorization } : {}),
            ...(typeof advisory.confidence === 'string' ? { confidence: advisory.confidence } : {}),
          },
        }
      : {}),
    dockerHostControl:
      presentation.dockerHostControl === true || /: Docker host control \(this call only\)$/.test(view.summary ?? ''),
    ...(record(presentation.deniedRead)
      ? { deniedRead: presentation.deniedRead as ApprovalDescriptor['deniedRead'] }
      : {}),
    ...(record(presentation.outsideWorkspaceEdit)
      ? { outsideWorkspaceEdit: presentation.outsideWorkspaceEdit as ApprovalDescriptor['outsideWorkspaceEdit'] }
      : {}),
    ...(typeof presentation.workspaceRoot === 'string' ? { workspaceRoot: presentation.workspaceRoot } : {}),
  };
}

/** Legacy's approval answer strings, as wire decisions. */
function approveDecision(answer: string | undefined): WireDecision {
  const grant = GRANTS.find((value) => value === answer);
  return grant ? { kind: 'grant', grant } : { kind: 'allow' };
}

type HostProps = {
  /** Set when `n` was pressed during the review: the prompt opens straight into the reason entry. */
  readonly request: PromptRequest;
  /** The foreground turn a stop cancels; a background child's request may outlive it. */
  readonly activeTurnId: string | null;
  readonly connection: TuiConnection;
  readonly inputHandler: InteractionInput;
  /** Ctrl+C while this prompt is up; returns false when it does not apply. */
  readonly interrupt: MutableRefObject<(() => boolean) | null>;
  readonly cancelInput: (connection: TuiConnection, turnId?: string) => Promise<string>;
  readonly setNotice: (notice: string | null) => void;
  readonly confirmStop: (turnId: string) => Promise<void>;
  /** Legacy clears its pending approval as it answers; a failed answer brings the prompt back. */
  readonly hide: (requestId: string | null) => void;
  /** The session composer's draft. Legacy types the reason and the custom answer in that same composer. */
  readonly editorValue: string;
  readonly changeInput: (text: string) => void;
  readonly replaceInput: (text: string) => void;
  /** Legacy BottomArea draws the tasks panel straight under the prompt, above its (hidden) input surface. */
  readonly panel?: React.ReactNode;
};

/**
 * The request the prompt shows, if any; a new request gets fresh prompt state. While the session is
 * still reviewing an approval (src/session/approval/approval-arbiter.ts) and nothing is asked yet, it
 * shows that review instead; Esc hands the decision to the person, `n` denies it.
 */
export function ApprovalHost({
  request,
  reviewing,
  ...props
}: Omit<HostProps, 'request'> & {
  readonly request: PromptRequest | undefined;
  readonly reviewing?: readonly WireReviewingApproval[];
}): React.ReactElement | null {
  if (request) return <Host key={request.interaction.id} request={request} {...props} />;
  const review = reviewing?.[0];
  if (review)
    return (
      <ReviewingHost
        key={review.requestId}
        review={review}
        connection={props.connection}
        inputHandler={props.inputHandler}
        interrupt={props.interrupt}
        setNotice={props.setNotice}
        editorValue={props.editorValue}
        replaceInput={props.replaceInput}
        panel={props.panel}
      />
    );
  return <>{props.panel}</>;
}

function ReviewingHost({
  review,
  connection,
  inputHandler,
  interrupt,
  setNotice,
  editorValue,
  replaceInput,
  panel,
}: Pick<
  HostProps,
  'connection' | 'inputHandler' | 'interrupt' | 'setNotice' | 'editorValue' | 'replaceInput' | 'panel'
> & {
  readonly review: WireReviewingApproval;
}): React.ReactElement {
  const theme = useTheme();
  const sent = useRef(false);
  const dispatch = (command: Parameters<TuiConnection['send']>[0], onAccepted?: () => void) => {
    if (sent.current) return;
    sent.current = true;
    connection
      .send(command)
      .then((receipt) => {
        // Stale means the review settled first; its prompt (or approval) is already on its way.
        if (!receipt.ok && receipt.code !== 'stale_interaction')
          throw new WireCommandFailure(receipt.code, receipt.message);
        if (receipt.ok) onAccepted?.();
      })
      .catch((error: unknown) => {
        sent.current = false;
        setNotice(error instanceof Error ? error.message : String(error));
      });
  };
  const takeOver = () => dispatch({ type: 'take_over_review', requestId: review.requestId });
  // Ctrl+C during a review hands it to the person, like Esc; the prompt then owns stopping the turn.
  interrupt.current = () => {
    takeOver();
    return true;
  };
  useInteractionInput(inputHandler, (input, key) => {
    if (input === '\x1b[I' || input === '[I' || input === '\x1b[O' || input === '[O') return;
    if (key.escape) return takeOver();
    if (input[0] !== 'n') return;
    // A deny during the review is atomic in the session: it stops the review and records the person's
    // decision, so a review that would have approved cannot win. The draft plus whatever followed `n`
    // in the same chunk becomes the reason.
    // The draft clears only once the deny is accepted, so a failed or stale send keeps what was typed.
    const reason = (editorValue + input.slice(1)).trim();
    dispatch(
      {
        type: 'answer',
        requestId: review.requestId,
        decision: { kind: 'deny', ...(reason ? { reason } : {}) },
        provenance: { source: 'user' },
      },
      () => replaceInput(''),
    );
  });
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" marginBottom={1}>
        <Text color={theme.textSubtle}>{`Reviewing ${review.toolName}… (Esc to review manually, n to deny)`}</Text>
        {panel}
      </Box>
    </Box>
  );
}

function Host({
  request,
  activeTurnId,
  connection,
  inputHandler,
  interrupt,
  cancelInput,
  setNotice,
  confirmStop,
  hide,
  editorValue: text,
  changeInput,
  replaceInput,
  panel,
}: HostProps): React.ReactElement {
  const theme = useTheme();
  const { columns, rows } = useTerminalSize();
  const { InputFrame, PromptMarker } = useSkin();
  const { interaction, owner } = request;
  const approval = {
    ...approvalDescriptor(interaction, request.agentName, owner),
    ...(interaction.review?.showReview === false ? { llmAdvisory: undefined } : {}),
  };
  const isAskUser = approval.toolName === 'ask_user';
  // The session's review, recorded before this request reached a person.
  const reviewResult = interaction.review?.showReview === false ? undefined : interaction.review;
  const [entry, setEntry] = useState<'reason' | 'answer' | null>(null);
  const [answers, setAnswers] = useState<readonly AskUserAnswer[]>([]);
  const [questionIndex, setQuestionIndex] = useState(0);
  const consumed = useRef(false);
  const pending = useRef(false);
  const promptInput = useRef<InteractionInputHandler | null>(null);
  const isNetworkApproval = approval.toolName === 'sandbox_network_access';
  const fail = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error));

  const send = (decision: WireDecision) => {
    if (pending.current) return;
    pending.current = true;
    hide(interaction.id);
    answerInteraction(connection, interaction.id, decision).catch((error: unknown) => {
      pending.current = false;
      hide(null);
      fail(error);
    });
  };
  const stop = () => {
    if (pending.current || !activeTurnId) return;
    pending.current = true;
    void cancelInput(connection, activeTurnId)
      .then((refusal) => (refusal ? setNotice(refusal) : confirmStop(activeTurnId)))
      .catch(fail)
      .finally(() => {
        pending.current = false;
      });
  };
  // Legacy clears the composer whenever it leaves a reason or answer entry.
  const leaveEntry = () => {
    setEntry(null);
    replaceInput('');
  };

  const onApprove = (answer?: string) => {
    if (!isAskUser) return send(approveDecision(answer));
    leaveEntry();
    // pending-interaction-state.ts resolve(): one answer per question, in order, then the whole list.
    const questions = interaction.questions ?? [];
    let parsed: AskUserAnswer = answer ?? '';
    if (questions[answers.length]?.multiple) {
      try {
        const value: unknown = JSON.parse(answer ?? '');
        if (Array.isArray(value)) parsed = value.filter((item): item is string => typeof item === 'string');
      } catch {
        // Legacy keeps the plain text.
      }
    }
    const next = [...answers, parsed];
    setAnswers(next);
    setQuestionIndex(next.length);
    if (next.length < questions.length) return;
    send({
      kind: 'answers',
      answers: questions.map((question, index) => ({ questionId: question.id, value: next[index] ?? '' })),
    });
  };
  const onReject = () => setEntry('reason');
  const onCancel = () => {
    // app.tsx handleCancelApproval: a background child's request is denied without a reason; the turn keeps going.
    if (owner === 'background') return send({ kind: 'deny' });
    if (!isAskUser) return stop();
    // Graceful cancel: the question resolves with no answer and the turn's record stays.
    send({ kind: 'answer', answer: ASK_USER_NO_ANSWER_RESULT, stopAfterApprovalResolution: true });
  };
  const onNavigateQuestion = (direction: 'prev' | 'next') => {
    setEntry(null);
    if (direction === 'next') return setQuestionIndex((index) => index + 1);
    if (questionIndex <= 0) return;
    setQuestionIndex(questionIndex - 1);
    setAnswers(answers.slice(0, -1));
  };

  // use-app-keyboard-shortcuts.ts: Ctrl+C clears a typed reason/answer, else stops the turn.
  interrupt.current = () => {
    if (pending.current) return true;
    if (text.length > 0) replaceInput('');
    else if (activeTurnId) stop();
    return true;
  };
  const shortcuts = !isAskUser && !approval.dockerHostControl;
  useInteractionInput(inputHandler, (input, key) => {
    if (pending.current) return;
    if (input === '\x1b[I' || input === '[I' || input === '\x1b[O' || input === '[O') return;
    if (entry === 'reason') {
      if (key.escape) {
        consumed.current = false;
        leaveEntry();
      }
      return;
    }
    if (entry === 'answer' && key.escape) leaveEntry();
    if (!entry && shortcuts && !consumed.current) {
      if (key.ctrl || key.meta) return;
      if (input === 'y' || input === 'Y') {
        consumed.current = true;
        onApprove(isNetworkApproval ? 'network-allow-once' : approval.deniedRead ? 'allow-once' : undefined);
        return;
      }
      if (input[0] === 'n') {
        consumed.current = true;
        // The draft plus whatever followed `n` in the same chunk becomes the reason.
        if (input.length > 1) replaceInput(text + input.slice(1));
        onReject();
        return;
      }
    }
    promptInput.current?.(input, key);
  });

  const submit = (value: string) => {
    if (entry === 'reason') {
      // Empty Enter in the reason box denies without a reason (INTEGRATION.md).
      replaceInput('');
      return send(value.trim() ? { kind: 'deny', reason: value } : { kind: 'deny' });
    }
    if (!value.trim()) return;
    onApprove(value);
  };
  const composer = entry ? (
    <Box flexDirection="column">
      {entry === 'answer' ? <Text color={theme.accent}>Answer: </Text> : null}
      <InputFrame>
        <PromptMarker mode={entry === 'reason' ? 'rejection' : 'input'} />
        <MultilineInput
          value={text}
          onChange={changeInput}
          onSubmit={(value) => submit(value)}
          width={Math.max(1, columns - 4)}
          maxHeight={Math.max(1, rows - 8)}
          isActive
          ignoreInput={(input, key) => key.escape || (key.ctrl && (input === 'c' || input === 'g'))}
        />
      </InputFrame>
      {entry === 'reason' ? <Text color={theme.textSubtle}>(or Esc to cancel)</Text> : null}
    </Box>
  ) : null;

  return (
    <Box flexDirection="column">
      {entry !== 'reason' ? (
        <Box flexDirection="column" marginBottom={1}>
          {request.backgroundCount > 1 ? (
            <Text color={theme.warning}>Background approval · {request.backgroundCount - 1} queued</Text>
          ) : null}
          <ApprovalPrompt
            approval={{
              ...approval,
              ...(reviewResult?.kind === 'reviewed' ? { llmAdvisory: reviewResult.advisory } : {}),
            }}
            reviewStatus={
              interaction.review?.showReview === false
                ? 'Manual approval required.'
                : reviewResult?.kind === 'reviewed' && reviewResult.advisoryOnly
                ? 'AI review is advisory; manual approval required.'
                : reviewResult?.kind === 'reviewed' && !reviewResult.approved
                ? 'Automatic approval not granted; manual approval required.'
                : reviewResult?.kind === 'unavailable'
                ? 'Approval review unavailable; manual approval required.'
                : reviewResult?.kind === 'not_reviewed'
                ? 'Not reviewed automatically; manual approval required.'
                : interaction.kind === 'approval' && !approval.llmAdvisory
                ? 'Not reviewed automatically; manual approval required.'
                : undefined
            }
            inputHandler={promptInput}
            onApprove={onApprove}
            onReject={onReject}
            onCancel={onCancel}
            onTypeAnswer={() => setEntry('answer')}
            onNavigateQuestion={onNavigateQuestion}
            currentQuestionIndex={questionIndex}
            waitingForAskUserAnswer={entry === 'answer'}
          />
          {panel}
        </Box>
      ) : (
        panel
      )}
      {composer}
    </Box>
  );
}
