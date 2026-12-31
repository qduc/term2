/**
 * The model-facing subagent launch and messaging guidance, including which
 * external executors the session offers. In Bare these tool descriptions are
 * the delegation guidance. They are product behavior.
 */
import type { ExternalExecutorId } from './run-subagent.js';

export function getRunSubagentDescription(
  backgroundEnabled: boolean,
  externalExecutors?: readonly ExternalExecutorId[],
  delegateFirst = false,
): string {
  return (
    'Delegate a bounded task to a subagent (agent_spec for a custom agent, role for a preset); it works in its own context and returns a summary. ' +
    (backgroundEnabled
      ? '"foreground" (explorer, librarian) returns the result now; "background" returns a handle and notifies on completion.\n\n'
      : 'It runs in the foreground and returns its result in this turn.\n\n') +
    (delegateFirst && backgroundEnabled
      ? 'Use a background worker for substantial implementation by default. Give each worker a cohesive outcome and exclusive write ownership of its checkout. Verify the results and integrate them yourself.\n\n'
      : 'Do the work yourself by default: investigate, implement and test in one loop, since results change the diagnosis. ' +
        'Delegate only units that start independently, stand alone, and can be judged by shared criteria; give parallel runs the same inputs so reports compare. ' +
        'Use a fresh reviewer for an independent check. Reports are claims: verify the key ones, resolve conflicts, and finish the work yourself.\n\n') +
    'The subagent cannot see this conversation. State one objective, ownership boundary and done condition, plus non-discoverable findings, constraints and acceptance criteria; skip the role, tool, environment, AGENTS.md and skills context it already has.\n' +
    '- explorer: evidence for one bounded question, breadth or depth; never diagnosis, recommendations, or your whole deliverable\n' +
    '- worker: one cohesive implementation unit\n' +
    '- mentor: one decision or challenge\n' +
    '- reviewer: the artifact, the original requirement as criteria, concrete scenarios; label your own reasoning separately\n' +
    '- librarian: one history or memory-maintenance question\n\n' +
    'Isolated worker edits: `git worktree add .worktrees/<slug> -b <slug>`, then pass the basename or branch as `worktree`.' +
    (backgroundEnabled
      ? '\n\n"running" means launched: end the turn and wait for the notification; do not relaunch or call get_subagent_result first.'
      : '\n\nIndependent explorer and librarian calls in one response may run in parallel; keep worker and dependent calls serial.') +
    (externalExecutors?.includes('antigravity')
      ? '\n\n`executor: "antigravity"` runs an explorer, reviewer or worker on Google Antigravity, another coding agent with its own tools and quota. An explorer or reviewer runs in either mode and cannot change files; a worker runs only in the background, in the workspace or a pinned worktree. A background run can be steered with send_message and continued with continue_run_id. Use it when the user asks for Antigravity or to spread work across agents.'
      : '') +
    (externalExecutors?.includes('claude')
      ? '\n\n`executor: "claude"` runs an explorer, reviewer or worker on Claude Code, another coding agent with its own tools and the user’s Claude plan limits. Explorers and reviewers run in either mode and cannot change files; a worker runs only in the background in a pinned worktree. A background run can be steered with send_message and continued with continue_run_id. Use it when the user asks for Claude Code or to spread work across agents.'
      : '')
  );
}

export function getSendMessageDescription(executors: readonly ExternalExecutorId[]): string {
  const names = { antigravity: 'Antigravity', claude: 'Claude Code' } satisfies Record<ExternalExecutorId, string>;
  const external = executors.map((id) => names[id]).join(' or ');
  return (
    'Send a message to an active background run addressed by its active name or canonical runId; this does NOT wait for a result. ' +
    'To answer a waiting ask_orchestrator question, provide its messageId as reply_to; the message then answers that exact question and its tool call continues. ' +
    (external
      ? `Without reply_to, the message steers the run: a run on ${external} receives it at once as a new user message and returns delivery "steered"; a native run cannot be steered and returns unsupported_control. `
      : 'A native run cannot be steered: a message without reply_to returns unsupported_control. ') +
    'While a question is waiting, a message without reply_to is refused with question_pending: inside run_code, answer it with tools.send_message(...) or use tools.cancel_run(...). ' +
    'Do not immediately call tools.get_subagent_result(...) inside run_code after this acknowledgement; the completion notification inlines the full result. ' +
    'Inside run_code, use tools.cancel_run(...) to stop a run instead of sending a correction that must not continue.'
  );
}
