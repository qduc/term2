import { sanitizeApprovalReviewText, type ApprovalReviewResult } from '../../shared/contracts/approval-review.js';
import type { Fact } from '../facts.js';
import { scratchDirectoryHint } from '../../shared/utils/shell/temp-dir.js';

/**
 * Unattended approval: a request nobody may answer is refused to the model, and
 * repeated refusals end the turn. See
 * docs/plans/approvals-and-sandbox/unattended-approval.md (decision 3) and
 * docs/plans/approvals-and-sandbox/guard-ledger.md for the limit.
 *
 * Guard: refusal limit. It stops a run that keeps hitting the same wall with no
 * person to notice. Values are the build brief's starting points (Codex ships 3
 * consecutive; Claude Code 3 consecutive), not calibrated on Term2 runs. A false
 * positive ends the turn early with every refusal listed; the user resubmits.
 */
const UNATTENDED_REFUSAL_LIMIT = { consecutive: 3, total: 10 } as const;

type UnattendedRefusal = {
  readonly toolName: string;
  readonly summary: string;
  readonly reason: string;
  /** Refused by a policy that applies in every mode (an external agent's floor), not for want of a person. */
  readonly byPolicy?: true;
};

/** Why a request was refused, from the review that ran (or the route that skipped it). */
function refusalCause(review: ApprovalReviewResult | undefined, unreviewed?: string): string {
  if (unreviewed) return unreviewed;
  if (!review || review.kind === 'not_reviewed') return 'it was not reviewed';
  if (review.kind === 'unavailable') return 'the approval review was unavailable, so it could not be approved';
  if (review.kind === 'bypassed') return 'the approval mode changed before the bypass could be applied';
  const reasoning = sanitizeApprovalReviewText(review.advisory.reasoning).trim();
  return `the approval reviewer did not approve it${reasoning ? `: ${reasoning}` : ''}`;
}

/**
 * What was asked, so a person reading the list can tell calls apart: a shell call's command, else the request's
 * detail. The detail of a shell request is its JSON arguments, which read worse than the command.
 */
function describeRequest(request: {
  readonly summary: string;
  readonly detail?: string;
  readonly input?: unknown;
}): string {
  const command =
    request.input &&
    typeof request.input === 'object' &&
    typeof (request.input as { command?: unknown }).command === 'string'
      ? (request.input as { command: string }).command
      : undefined;
  const detail = sanitizeApprovalReviewText(command ?? request.detail ?? '').trim();
  if (!detail || request.summary.includes(detail)) return request.summary;
  return `${request.summary}: ${detail.length > 200 ? `${detail.slice(0, 200)}…` : detail}`;
}

/** The text the model receives as the refused call's result. */
function refusalMessage(refusal: UnattendedRefusal, limitReached: boolean): string {
  const scratch =
    refusal.toolName === 'shell' || refusal.toolName === 'bash' ? scratchDirectoryHint(refusal.summary) : undefined;
  const by = refusal.byPolicy
    ? "Refused by Term2's approval policy"
    : 'Refused by unattended approval (no person is available to approve)';
  const head = `${by}: ${refusal.summary}. Reason: ${refusal.reason}.${scratch ? ` ${scratch}` : ''}`;
  return limitReached
    ? `${head} The refusal limit for this run was reached, so the run stops here.`
    : `${head} Do not retry it or route around it. Take a different approach that needs no approval, or finish and report what you could not do.`;
}

/** Counts one turn's (or one task's) refusals; consecutive resets on any result that is not a refusal. */
export class UnattendedRefusals {
  #consecutive = 0;
  readonly #refusals: UnattendedRefusal[] = [];
  #limited = false;

  /**
   * Count one refusal and build its policy denial and the review its open fact records. The refusal that
   * reaches the limit stops the run; `listAtLimit` puts the run's refusal list in that denial (a task has
   * no terminal notice of its own).
   */
  refuse(
    request: {
      readonly toolName: string;
      readonly summary: string;
      readonly detail?: string;
      readonly input?: unknown;
    },
    review: ApprovalReviewResult,
    unreviewed?: string,
    listAtLimit = false,
    byPolicy = false,
  ): { readonly denial: RefusalDenial; readonly review: ApprovalReviewResult } {
    const refusal = {
      toolName: request.toolName,
      summary: describeRequest(request),
      reason: refusalCause(review, unreviewed),
      ...(byPolicy ? { byPolicy: true as const } : {}),
    };
    const limited = this.#record(refusal);
    const message = refusalMessage(refusal, limited);
    return {
      denial: {
        kind: 'deny',
        reason: limited && listAtLimit ? `${message}\n\n${this.report()}` : message,
        ...(limited ? { stopAfterApprovalResolution: true as const } : {}),
      },
      review: { ...review, approved: false, refused: true } as ApprovalReviewResult,
    };
  }

  #record(refusal: UnattendedRefusal): boolean {
    this.#refusals.push(refusal);
    this.#consecutive += 1;
    if (
      this.#consecutive >= UNATTENDED_REFUSAL_LIMIT.consecutive ||
      this.#refusals.length >= UNATTENDED_REFUSAL_LIMIT.total
    )
      this.#limited = true;
    return this.#limited;
  }

  get limited(): boolean {
    return this.#limited;
  }

  /** A result that was not a refusal. */
  reset(): void {
    this.#consecutive = 0;
  }

  /** The end-of-run listing of every refusal and its reason; empty when nothing was refused. */
  report(): string {
    if (this.#refusals.length === 0) return '';
    const lines = this.#refusals.map((r, index) => `${index + 1}. ${r.summary} — ${r.reason}`);
    const n = `${this.#refusals.length} request${this.#refusals.length === 1 ? '' : 's'}`;
    const who = this.#refusals.every((r) => r.byPolicy) ? "Term2's approval policy" : 'Unattended approval';
    return [
      this.#limited
        ? `${who} stopped this run after refusing ${n} (limit: ${UNATTENDED_REFUSAL_LIMIT.consecutive} in a row or ${UNATTENDED_REFUSAL_LIMIT.total} in total).`
        : `${who} refused ${n} in this run.`,
      ...lines,
    ].join('\n');
  }
}

/** A refusal as the interaction's decision. */
type RefusalDenial = { readonly kind: 'deny'; readonly reason: string; readonly stopAfterApprovalResolution?: true };

/** A turn's refusals and its snapshot report reach its end as one notice; the refusal limit is a blocked terminal cause. */
export function withUnattendedReport(
  ended: Extract<Fact, { type: 'turn_ended' }>,
  refusals: UnattendedRefusals,
  snapshot: string | undefined,
): Extract<Fact, { type: 'turn_ended' }> {
  const report = [refusals.report(), snapshot].filter(Boolean).join('\n\n');
  if (!report) return ended;
  return {
    ...ended,
    ...(refusals.limited && ended.outcome === 'completed' && !ended.terminalCause
      ? { terminalCause: 'approval_refusal_limit' as const }
      : {}),
    notice: ended.notice ? `${ended.notice}\n\n${report}` : report,
  };
}
