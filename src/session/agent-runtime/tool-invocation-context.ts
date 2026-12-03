import type { NestedApprovalLedger } from '../../tools/nested-run-driver.js';

export interface ToolInvocationContext<T = unknown> {
  /** The run's user context (e.g. SubagentRunContext), from run options. */
  readonly context: T;
  /** This run's approval ledger; decisions made in this run accumulate here. */
  readonly approvals: NestedApprovalLedger;
  readonly signal?: AbortSignal;
  /**
   * Set when the call comes from inside a `run_code` script rather than from
   * the model directly.
   *
   * The distinction that matters is who receives the result. A direct call's
   * result enters model context and is capped to protect it; a scripted
   * call's result goes to the script, which usually reduces it, and only the
   * script's return value reaches context (capped separately by
   * `maxOutputBytes`). Applying the context cap to a scripted read hands the
   * script a partial file and a header that still claims the full length.
   */
  readonly scripted?: boolean;
}
