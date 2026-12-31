/** HTTP question presentation is client-local. Only the complete typed answer set is resolved
 * through Session; no partial answer, revision, grant or transport credential is a Session fact.
 */
import type {
  WireDecision,
  WireBudgetRequest,
  WireBudgetDecision,
  WireInteraction,
  WireQuestion,
  WireQuestionAnswer,
  WireSnapshot,
} from '../protocol/wire.js';
import type { PendingInteractionDto } from '@qduc/agent-wire';
import type { InteractionResolveBody } from './server-contracts.js';
import { ServerHttpError } from './server-errors.js';
import { isWireGrant } from '../protocol/parse.js';
import { sanitizeApprovalReviewText } from '../shared/contracts/approval-review.js';
import { dockerRuleCaution, isDockerRuleGrant, parseDockerRuleGrant } from '../shared/contracts/docker-rule-grant.js';

type Choice = { id: string; label: string; description?: string };
const REMEMBER = 'remember';
const RULE_PREFIX = 'rule:';
export type ServerInteraction = PendingInteractionDto;
type Progress = { answers: (string | readonly string[])[] };
type Resolution = { kind: 'next'; interaction: ServerInteraction } | { kind: 'decision'; decision: WireDecision };
const DECLINE = 'User declined to answer.';
const CANCEL = 'User did not provide an answer.';

/** Shared only by HTTP attachments to this server, like any client's unfinished form. A process
 * restart resets an unfinished form to question one; Session still owns the unanswered request.
 * Returning accepted:false never claims a durable answer. Final acceptance is Session-owned.
 */
export class ServerInteractions {
  readonly #progress = new Map<string, Map<string, Progress>>();
  observe(snapshot: WireSnapshot): void {
    const requests = this.#progress.get(snapshot.sessionId);
    if (!requests) return;
    const pending = new Set(snapshot.pendingInteractions.map((request) => request.requestId));
    for (const id of requests.keys()) if (!pending.has(id)) requests.delete(id);
    if (!requests.size) this.#progress.delete(snapshot.sessionId);
  }
  forget(sessionId: string, requestId: string): void {
    const requests = this.#progress.get(sessionId);
    requests?.delete(requestId);
    if (!requests?.size) this.#progress.delete(sessionId);
  }
  project(sessionId: string, interaction: WireInteraction): ServerInteraction {
    const answers = this.#progress.get(sessionId)?.get(interaction.requestId)?.answers ?? [];
    const questions = interaction.kind === 'question' ? interaction.questions : undefined;
    // Keep the existing BFF presentation bounds; the direct-wire opt-in retains the full schema.
    if (
      questions &&
      (questions.length === 0 || questions.length > 32 || questions.some((question) => question.options.length > 32))
    )
      throw new ServerHttpError(503, 'gateway_unavailable', 'question schema exceeds the HTTP presentation contract');
    const index = answers.length;
    const question = questions?.[index];
    const questionKind = interaction.kind === 'question';
    const choices: Choice[] = questionKind
      ? [
          ...(question?.options.map((option, optionIndex) => ({
            id: `option:${optionIndex}`,
            label: safeText(option.label, 512),
          })) ?? []),
          ...(!question || question.allowCustom ? [{ id: 'custom', label: 'Custom answer' }] : []),
          { id: 'decline', label: 'Decline' },
          { id: 'cancel', label: 'Cancel' },
        ]
      : approvalChoices(interaction);
    const renderedQuestions = questions?.map((value, questionIndex) => ({
      index: questionIndex,
      question: safeText(value.prompt, 4_096),
      options: value.options.map((option) => ({
        label: safeText(option.label, 512),
        ...(option.description ? { description: safeText(option.description, 2_048) } : {}),
      })),
      multiSelect: value.multiple,
    })) ?? [{ index: 0, question: safeText(interaction.summary, 4_096), options: [], multiSelect: false }];
    return {
      version: 1,
      interactionId: interaction.requestId,
      kind: questionKind ? 'ask_user' : 'tool_approval',
      variant: approvalVariant(interaction),
      revision: index + 1,
      descriptor: {
        // An external agent's request names it (approval-bridge.ts presentation); everything else is the assistant's.
        agentName:
          typeof interaction.presentation?.agentName === 'string'
            ? safeText(interaction.presentation.agentName, 256)
            : 'assistant',
        toolName: safeText(interaction.toolName, 256),
        argumentsText: safeText(JSON.stringify(interaction.input), 8_192),
        ...approvalAdvisory(interaction),
      },
      choices,
      ...(questionKind
        ? {
            askUser: {
              questions: renderedQuestions,
              answers: answers.map((answer) =>
                typeof answer === 'string' ? safeText(answer, 16_384) : answer.map((value) => safeText(value, 16_384)),
              ),
              currentQuestionIndex: index,
            },
          }
        : {}),
    };
  }
  /** Run-budget checks are non-tool capabilities. They never become a fake tool approval. */
  projectBudget(request: WireBudgetRequest): ServerInteraction {
    return {
      version: 1,
      interactionId: request.requestId,
      kind: 'check_in',
      variant: 'run_budget',
      revision: 1,
      descriptor: {
        agentName: 'assistant',
        toolName: 'run_budget',
        argumentsText: safeText(JSON.stringify(request.evidence), 8_192),
        checkIn: 'run_budget',
        runBudgetEvidence: {
          pricedUsdMicros: request.snapshot.pricedUsdMicros,
          unpricedTokens: request.snapshot.unpricedTokens,
          activeTimeMs: request.snapshot.activeTimeMs,
          turns: request.snapshot.turns,
          extensionsGranted: request.snapshot.extensionsGranted,
          ...(request.evidence.type === 'budget_stage'
            ? {
                used: request.evidence.evidence.used,
                limit: request.evidence.evidence.limit,
                headroom: request.evidence.evidence.headroom,
              }
            : { count: request.evidence.count, threshold: request.evidence.threshold }),
        },
      },
      choices: [
        { id: 'approve', label: 'Continue' },
        { id: 'reject', label: 'Stop' },
      ],
    };
  }
  resolveBudget(request: WireBudgetRequest, body: InteractionResolveBody): WireBudgetDecision {
    if (body.revision !== 1) throw new ServerHttpError(409, 'stale_interaction', 'interaction revision is stale');
    if (body.approvalAnswer !== undefined || body.rejectionReason !== undefined) return invalid();
    if (!this.projectBudget(request).choices.some((choice) => choice.id === body.answer)) return invalid();
    return body.answer === 'approve' ? { kind: 'extend', grantedBy: 'human' } : { kind: 'stop' };
  }
  resolve(sessionId: string, interaction: WireInteraction, body: InteractionResolveBody): Resolution {
    const dto = this.project(sessionId, interaction);
    if (body.revision !== dto.revision)
      throw new ServerHttpError(409, 'stale_interaction', 'interaction revision is stale');
    if (
      body.rejectionReason !== undefined &&
      (dto.kind === 'ask_user' ||
        body.rejectionReason.length > 2_048 ||
        /[\u0000-\u001f\u007f]/.test(body.rejectionReason))
    )
      invalid();
    if (interaction.kind === 'approval') {
      if (body.answer.startsWith(RULE_PREFIX)) invalid();
      if (body.answer === 'approve') {
        if (!dto.choices.some((choice) => choice.id === 'approve')) invalid();
        return { kind: 'decision', decision: { kind: 'allow' } };
      }
      if (body.answer === 'reject') {
        return {
          kind: 'decision',
          decision: { kind: 'deny', ...(body.rejectionReason === undefined ? {} : { reason: body.rejectionReason }) },
        };
      }
      if (body.answer === REMEMBER) {
        if (!dto.choices.some((choice) => choice.id === REMEMBER)) invalid();
        if (typeof body.approvalAnswer !== 'string' || !isDockerRuleGrant(body.approvalAnswer)) invalid();
        return { kind: 'decision', decision: { kind: 'grant', grant: body.approvalAnswer } };
      }
      if (isWireGrant(body.answer) && !isDockerRuleGrant(body.answer)) {
        return { kind: 'decision', decision: { kind: 'grant', grant: body.answer } };
      }
      invalid();
    }
    if (!dto.choices.some((choice) => choice.id === body.answer)) invalid();
    if (body.answer === 'decline') return { kind: 'decision', decision: { kind: 'decline' } };
    if (body.answer === 'cancel')
      return { kind: 'decision', decision: { kind: 'answer', answer: CANCEL, stopAfterApprovalResolution: true } };
    const previous = this.#progress.get(sessionId)?.get(interaction.requestId)?.answers ?? [];
    const question = interaction.questions?.[previous.length];
    const value = questionAnswer(question, body);
    if (!question) return { kind: 'decision', decision: { kind: 'answer', answer: String(value) } };
    const values = [...previous, value];
    if (values.length < interaction.questions!.length) {
      let requests = this.#progress.get(sessionId);
      if (!requests) {
        requests = new Map();
        this.#progress.set(sessionId, requests);
      }
      requests.set(interaction.requestId, { answers: values });
      return { kind: 'next', interaction: this.project(sessionId, interaction) };
    }
    const answers: WireQuestionAnswer[] = interaction.questions!.map((question, index) => ({
      questionId: question.id,
      value: values[index],
    }));
    return { kind: 'decision', decision: { kind: 'answers', answers } };
  }
}
function questionAnswer(question: WireQuestion | undefined, body: InteractionResolveBody): string | readonly string[] {
  if (body.answer.startsWith('option:')) {
    const option = question?.options[Number(body.answer.slice(7))];
    if (!option) return invalid();
    return question!.multiple ? [option.label] : option.label;
  }
  const answer = body.approvalAnswer;
  if (!answer || answer.length > 16_384 || [DECLINE, CANCEL].includes(answer)) return invalid();
  if (!question?.multiple) return answer;
  let values: unknown;
  try {
    values = JSON.parse(answer);
  } catch {
    return invalid();
  }
  if (
    !Array.isArray(values) ||
    values.length > 32 ||
    !values.length ||
    values.some((entry) => !question.options.some((option) => option.label === entry))
  )
    return invalid();
  return values as string[];
}
function invalid(): never {
  throw new ServerHttpError(400, 'validation_error', 'interaction decision is invalid');
}
/**
 * A Docker prompt that can remember subcommands shows a checklist instead of scope buttons: one `rule:` choice per
 * subcommand, and `remember`, which the client answers with the chosen `docker-rule-<scope>:` grant in approvalAnswer.
 * Only Allow once and Reject stay as buttons; the broad cwd-wide session and project grants are not offered.
 */
function approvalVariant(interaction: WireInteraction): PendingInteractionDto['variant'] {
  if (interaction.kind === 'question') return 'ask_user';
  if (interaction.toolName === 'sandbox_network_access') return 'sandbox_network_access';
  if (
    interaction.presentation?.dockerHostControl === true ||
    interaction.supportedGrants.some((grant) => grant.startsWith('docker-'))
  ) {
    return 'docker_host_control';
  }
  if (interaction.presentation?.deniedRead) return 'denied_read';
  if (
    interaction.presentation?.outsideWorkspaceEdit ||
    interaction.supportedGrants.includes('allow-edit-file-session') ||
    interaction.supportedGrants.includes('allow-edit-folder-session')
  ) {
    return 'outside_workspace_edit';
  }
  if (interaction.supportedGrants.includes('allow-folder-session')) return 'folder_read';
  return 'ordinary_tool';
}

function approvalChoices(interaction: WireInteraction): Choice[] {
  const ruleGrants = interaction.supportedGrants.filter(isDockerRuleGrant);
  if (ruleGrants.length) {
    const rules = ruleGrants
      .map((grant) => parseDockerRuleGrant(grant))
      .filter((parsed) => parsed?.scope === 'session' && parsed.rules.length === 1)
      .map((parsed) => parsed!.rules[0]!);
    return [
      ...rules.map((rule) => {
        const caution = dockerRuleCaution(rule);
        return { id: `${RULE_PREFIX}${rule}`, label: rule, ...(caution ? { description: caution } : {}) };
      }),
      { id: 'docker-allow-once', label: 'Allow once' },
      { id: REMEMBER, label: 'Allow & remember' },
      { id: 'reject', label: 'Reject' },
    ];
  }
  return [
    ...(interaction.toolName === 'sandbox_network_access' || interaction.supportedGrants.includes('unsandboxed-once')
      ? []
      : [{ id: 'approve', label: 'Allow' }]),
    ...interaction.supportedGrants.map((grant) => ({ id: grant, label: grantLabel(grant, interaction) })),
    { id: 'reject', label: 'Reject' },
  ];
}
function grantLabel(grant: string, { toolName, input }: WireInteraction): string {
  // Redaction or truncation can make the displayed arguments impossible to parse.
  if (
    grant === 'unsandboxed-once' &&
    toolName === 'shell' &&
    input &&
    typeof input === 'object' &&
    'background' in input &&
    input.background === true
  )
    return 'Run unsandboxed once in background';
  const labels: Record<string, string> = {
    'network-allow-once': 'Allow once',
    'allow-project': 'Allow for project',
    'allow-remember': 'Allow and remember',
    'unsandboxed-once': 'Run unsandboxed once',
    'allow-folder-session': 'Allow folder for session',
    'allow-edit-file-session': 'Allow file for session',
    'allow-edit-folder-session': 'Allow folder for session',
    'docker-allow-once': 'Allow once',
    'docker-allow-session': 'Allow for session',
    'docker-allow-project': 'Allow for project',
  };
  return labels[grant] ?? grant;
}
/**
 * The session's approval review, as the TUI's approval prompt shows it: the reviewer's verdict and
 * reasoning, unless the review asked not to be shown. Pinned agent-wire carries reasoning, verdict,
 * model and risk only, so a system safety block arrives as its reasoning text.
 */
function approvalAdvisory(interaction: WireInteraction): {
  llmAdvisory?: PendingInteractionDto['descriptor']['llmAdvisory'];
} {
  const review = interaction.review;
  if (review?.kind !== 'reviewed' || review.showReview === false) return {};
  const { advisory } = review;
  return {
    llmAdvisory: {
      // Pinned agent-wire text admits no control characters, line breaks included.
      reasoning: sanitizeApprovalReviewText(advisory.reasoning)
        .replace(/\s*\n\s*/g, ' ')
        .slice(0, 2_048),
      approved: advisory.approved,
      model: sanitizeApprovalReviewText(advisory.model)
        .replace(/\s*\n\s*/g, ' ')
        .slice(0, 256),
      ...(advisory.riskLevel ? { riskLevel: advisory.riskLevel } : {}),
    },
  };
}

function safeText(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
    .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[A-Za-z0-9._~@-]+[\\/])+[A-Za-z0-9._~@-]+/g, '<path>')
    .slice(0, max);
}
