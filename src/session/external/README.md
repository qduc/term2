# External agents: session side

A subagent task can be run by an external agent process instead of the native
engine. Session owns the protocol-neutral port and the driver that records such
a run as an ordinary branch; delegation implements the port
(`delegation/external/README.md`). Design:
[docs/plans/subagents/acp-external-agents.md](../../../docs/plans/subagents/acp-external-agents.md) §4.2 and §4.6.

## Port (`external-agent-port.ts`)

Types only; nothing here names a protocol, a sandbox or a vendor.

- `ExternalAgentRunner.start(launch, host): ExternalAgentRun`.
- `ExternalAgentLaunch`: role, prompt, system-prompt append, `cwd`, `write`,
  config options, `resumeSessionId`, `confined`.
- `ExternalAgentHost`: `signal` (abort cancels the run), `approve(ExternalApproval)`,
  `ask(ExternalQuestion)`, and optional `bridge` (`ExternalBridgeHost`:
  `progress(message)` and `searchSession(query, limit)`, what the Term2 bridge's
  tools may show and read; offered to contained runs only).
- `ExternalAgentRun`: `events` (ends after the process exits), `steer`,
  `continueAfterRefusal`, `grantNetwork`, `close()` (resolves after the
  process has exited, with `ExternalAgentExit`: exit code or signal, the
  stderr tail, and `tampering`, one sentence per protected link the contained
  run replaced and Term2 put back).
- `ExternalAgentEvent`: `text`, `thought`, `tool_seen` (a repeat is an update),
  `tool_done`, `usage` (each prompt's, superseded ones included, with its
  prompt index), `sandbox_violation` (`kind`, grant `target`, and for a
  refused connection its `destination`), `waiting` (the run has not started and
  waits on something outside it; shown as progress), `session`, and
  `prompt_ended` (the newest prompt's `ExternalStop`, with its index).
- `ExternalNestedAuthority`, the `external` field of `DirectNestedAuthority`:
  `runner`, `launch`, `approve` (the approval seam, given the branch's
  `interact`, `refuse` and whether it runs in the background), and optional
  `ask` (given `interact` and, in the background, `askOrchestrator`;
  questions are declined without it), and optional `network`
  (`ExternalNetworkGrants`: whether a refused destination is granted, given an
  approval context). `ExternalStop`'s `quota_exhausted` carries agy's
  `message` and `resetsInMs`.
- Steering goes through the task, not the authority: the driver installs a
  handler with `DirectTaskContext.steer` once the run starts; `background.ts`
  `message()` hands it text sent without `reply_to` (no question pending).
  An accepted steer returns `delivery: "steered"`; a run shutting down or
  already settled returns `not_active`.

## Driver (`external-branch.ts`)

`conversation-background.nested()` builds `createExternalBranchDriver` instead
of the native driver when the authority has `external`. The driver runs no
model loop; it turns events into the native branch vocabulary:

- `branch_started`, then `branch_external_session` once the agent's session is
  open. That fact feeds `ReplayedConversation.externalSessions` and the task
  port's `externalSessions()`, which `DirectSubagentSessions.prior()` reads to
  continue a run after a restart. A fork copies it with `copied: true`, which
  carries no right to resume.
- Each agent call ID gets one execution ID (`<turnId>:x<n>`) and call ID
  (`agent:<id>`) on first sight: `item{tool_call}` then `tool_started`; its end
  is `tool_finished` then `item{tool_result}`, output capped at
  `tools.maxOutputChars`. Repeats are checked, not recorded; unknown IDs and
  duplicate ends are dropped.
- Text and thought share one model step with the assistant and reasoning items
  that close it; each step ends with `model_response_completed`.
- A steer or a refusal continuation is a user item without a model step,
  inside the one branch turn (a branch never logs `turn_started`). The
  shared agent-token redactor covers initial prompts, role framing, steers,
  and refusal continuations before dispatch, as well as the branch's initial
  input and additional user items. It does not change parent tool-call args.
- The run settles only on the newest prompt's end: the driver counts the
  prompts it has sent and skips a `prompt_ended` for an older one, which a
  steer sent after that prompt ended but before the driver read its end
  leaves queued. Once it has read the newest prompt's end it refuses further
  steers (`not_active`), even while the event stream closes; a steer sent
  after a policy refusal resumes the agent itself, so that refusal gets no
  continuation prompt of its own.
- Usage: when `openBudget(turnId)` opens the branch's run budget under its
  parent's (`conversation-background.nested()`), each `usage` event becomes
  one `request_cost_recorded` through `acceptCost`, request ID
  `<branchId>:<prompt>`, unpriced (`external-outcome.ts` `usageCost`). The
  model is the launch's configured model; `antigravity` is a subscription
  provider, so its tokens never count toward `maxUnpricedTokens`.
- Every exit writes failed results for open calls, replay's recovery facts,
  then exactly one `turn_ended`, and only after `run.close()` has resolved.

Binding canary: a call whose input changes after approval, or an edit,
delete, move or execute that completes without approval, fails the run.
Approvals are kept by agent call ID, because a permission request can reach
the host before the event announcing its call is read. For the same reason the
call's execution ID is minted at whichever comes first, and the approval
interaction carries it: `UnattendedRefusals` counts a refusal against that
call, and the driver reports every settled call through `toolFinished`, so a
call that ran ends a streak of refusals while a refused one does not.

`refuse(request, reason)` is the floor's seam (design §4.4 step 1): it raises
the request through `DirectTaskContext.interact(request, background, reason)`,
which records it opened and closed by policy without a review and counts it as
a refusal in every mode. Its decision carries `stopAfterApprovalResolution`
when that refusal reached the limit.

On `session` the driver also reports a progress line (agent, version, session
ID, tier, and "supervised" when the run is not contained).

Refusals: a person's reject ends the run (`completed`, with a notice). A
policy or reviewer reject that ends the agent's turn gets one continuation
prompt, unless the refusal limit is reached or `approve` returned `stop`. A
background run whose approval cannot be answered fails with the native
"a background run can't ask" error.

Outcome mapping is `runOutcome()` (its last case `stopOutcome`); it follows the design's table. A quota
failure says the pools run on their native models until the reset. Whatever
the outcome, an exit's `tampering` lines are appended to the turn's notice as
`Warning: …`, so the task result and report carry them.

Network grants (`network-requests.ts`): each violation target is shown once
per run; a network one with a destination goes to `authority.external.network`
with an approval context whose unanswerable interaction ends the run like any
approval (`settledOnInteraction` in the background). A grant is written to the
run (`grantNetwork`) at once; once the containment has applied it, it is
announced in the continuation prompt when the prompt ends (a grant srt did not
apply is shown as progress and never announced) (`networkGrantNotice`, before any refusal continuation), never as
a steer; a person's reject or the refusal limit resumes nothing. The run
settles only after every open decision is in.

The bridge host (`parent-search.ts` `bridgeHost`): `progress` shows a line
(C0 and C1 control characters stripped, at most 500 characters);
`searchSession` ranks by distinct terms matched (at most 20 terms,
500-character query, 10 results, 300-character snippets, newest first) over
`searchableHistory`: messages a person typed and the parent model's replies.
It redacts known token shapes in the full message before matching terms or
clipping snippets, so a truncated token cannot escape shape matching.
A user item counts when a queue record admitted it whose origin is on an
explicit allow-list: `tui`, `cli`, `acp`, `api`, or a Discord human. These do
not count: `control` (a rollover brief, an orchestrator, the control socket),
a Discord agent or reaction, and a record with no origin. User-role items Term2 writes
itself (background completions with their tool output, the personal-memory
snapshot) are never searched. `conversation-background.ts` passes
`searchableHistory(liveReplay())` as `parentHistory`.
The same host serves Antigravity's FIFO bridge and Claude's in-process SDK MCP
bridge. Supervised runs and runs without parent history receive no bridge.

## Tests

`tests/session/external/external-branch.integration.test.ts`: every fixture
scenario through a real Session, reopened from its log by a fresh store.
`tests/cli/antigravity-executor.e2e.test.ts`: the approval bridge and the
refusal limit through the built CLI. `tests/cli/antigravity-routing.e2e.test.ts`:
network grants and the bridge host through the built CLI.
