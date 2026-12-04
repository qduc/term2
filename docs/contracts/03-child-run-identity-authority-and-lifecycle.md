# Contract 03 — Child-run identity, authority, and lifecycle

Status: **historical seam record (owner-reviewed 2026-08-14).** In the rewrite and #197, the pre-rewrite subagent runtime (`createSubagentRuntime`, `SubagentAsyncRegistry`, `NestedSubagentRunner`, `ExecutionSubagentRunner`, `MentorRunner`, and `SubagentBridge`) was removed. Child agents now execute as native session branches (`src/session/branches.ts`) started via `startNestedTurn` in `src/session/harness.ts`, which delegates to `@qduc/agent-core`, launched by `createDirectSubagentTools` (`src/delegation/direct/subagent-tools.ts`). Delegation policy (role loader, tool policy, role pools, worker worktrees) lives in `src/delegation/subagents/` (see `src/delegation/README.md`). Memory capability derivation lives in `src/session/memory.ts`. The invariants below record the behavioral contract that governs child runs.

**Native foreground beside background (2026-11-13).** Sessions with background
delegation also run foreground `explorer`/`librarian` children
(`src/delegation/README.md`, "Foreground beside background"). In the native
runtime a foreground child's approval is a task interaction answered by the
client, not the `interrupted` result §5 records for the retired runner; a
user's move to background returns a `running` handle from the original call
(C3.2, C3.5) and the child is detached from the parent signal (C3.4); a caller
that cannot hold a handle (reviewer `run_explorer`, mentor, `agent.run`) gets a
`failed` result naming the run instead. A role call mixed with `agent_spec` is
rewritten only for explorer and librarian and never gains authority (C3.3). Covered
by `tests/cli/subagent-delegation.integration.test.ts` and
`tests/cli/foreground-subagent-transfer.e2e.test.ts`.

**C3.7 extension landed docs-only 2026-08-16** under the remaining-SB slice I
grant; the owner-reviewed 2026-08-14 baseline rows C3.1–C3.6 are unchanged.

## 1. Contract

| # | Invariant | User-visible harm it prevents |
| --- | --- | --- |
| C3.1 | Every child run receives an identity distinct from the parent and stable across its own continuations. | Parent and child traffic/results conflated; a continued role run changes identity mid-session, breaking transcript and provider session attribution. |
| C3.2 | Foreground, background, adopted, mentor, evaluator, and nested-child events reach only their owning sink. | Notifications, approvals, or transcripts leak into the wrong sink; adopted work is shown as background before the transfer actually happened. |
| C3.3 | Global settings intended for children resolve consistently, while permissions and execution budgets may only stay equal or attenuate. | Privilege escalation: a child runs with parent approval powers, unsandboxed shell, or a larger budget than its parent. |
| C3.4 | Parent, turn, conversation, and explicit-user cancellation affect exactly the child scopes they own. | A parent turn abort kills surviving background work; an adopted run is cancelled by its detached old parent; session dispose strands children. |
| C3.5 | Every started child emits a truthful terminal state: completed, failed, cancelled, or interrupted. | The UI reports a cancelled run as completed (or vice versa); stop requests silently lost. |
| C3.6 | Admission failures preserve typed error codes and do not mutate running work. | Callers cannot distinguish failure causes; a failed admission disturbs active runs. |
| C3.7 | A read-access child subject (explorer, worker) receives no mutating memory tool. | A read-access child edits or deletes durable memory entries, corrupting shared persistent facts. |

## 2. Owners

- **Enforcement:**
  - Current native owners: `createDirectSubagentTools` (`src/delegation/direct/subagent-tools.ts`); session branch and task admission in `src/session/branches.ts` and `src/session/conversation-background.ts`; turn execution in `src/session/harness.ts` (`startNestedTurn`); permission and capability attenuation in `src/delegation/subagents/tool-policy.ts`; memory tool derivation in `src/session/memory.ts`.
  - Historical pre-rewrite owners (retired in #197): `SubagentAsyncRegistry` (async identity, admission,
    cancellation, settlement); `NestedSubagentRunner` (foreground identity and
    lease); `SubagentToolPolicy` (permission attenuation); run-budget clamping
    (`nested-runner.ts:408-425`); `SubagentBridge` (historical `source/lib/subagent-bridge.ts`, sink routing); traffic
    context derivation (bridge + registry); `MemoryCapabilityBuilder`
    (historical `source/services/memory/memory-capabilities.ts`) — enforcement owner for the
    memory tool-set slice: a subagent subject's memory tool set is derived from
    its role (C3.7).
- **Recovery:** branch cancellation via session abort signals; `DirectSubagentSessions` task cleanup; disposal ordering. Pre-rewrite recovery: bridge abort controllers and `dispose()`; registry `cancelAllRuns`/`disposeAndWaitForAdoptedLeases`; `ForegroundSubagentLease` detach/adopt; session composition disposal ordering (`session-composition.ts:717-754`).

## 3. Execution paths that share the contract

- Foreground runs (`runSubagent`), background async runs
  (`runSubagentAsync`), adopted transfers, mentor consultations, evaluator
  traffic, nested child-of-child runs.
- Memory capability build for subagent subjects: explorer and worker receive
  the read-only memory tool set, librarian receives the write set by design,
  and mentor receives no memory tools (`memory-capabilities.ts` `build()`
  subject role dispatch).
- Continuation of persistent roles (`mentor`, `librarian`, `explorer`;
  `continue_run_id`).
- Cancellation: parent abort, turn abort, explicit stop, session dispose.
- Provider traffic identity for every child segment (launch, continuation,
  steering, nested children).

## 4. Identities and state crossing the boundary

- `runId` is the canonical identity; `name` is an optional active-run alias
  (`types.ts:211-219`). Async IDs are codenames (`calm-otter-42` pattern,
  `codename-run-id.ts:645`, `:681-693`). Foreground nested runs use the root
  tool-call id or a UUID (`nested-runner.ts:569-577`; test asserts
  `agentId === 'parent-call-1'`, `nested-runner.test.ts:419-436`).
- `role` (`explorer|worker|mentor|librarian`, `types.ts:6-10`) travels beside
  `runId` in handles/results/events.
- Session keys: role-scoped `role:${role}` for async mentor/librarian; UUID for
  other fresh runs (`subagent-async-registry.ts:218-223`). Continuations reuse
  the same `runId` + session + traffic context only for completed non-worker
  roles (`:191-217`).
- Traffic context: `providerHistoryKey: ${parentKey}:subagent:${scope}` with
  scope = tool call id / `'mentor'` / runId; nested children compose beneath the
  child key (`session-1:subagent:call-outer:subagent:call-inner`,
  `subagent-bridge.test.ts:340-370`).
- Approval authority: parent `ApprovalLedger` snapshot is replayed into a fresh
  nested ledger (`nested-runner.ts:95-98`, `:623-635`). Only blanket ("always")
  decisions replay; a one-time decision belongs to the parent's call and the
  child's same-id call prompts again.
- Memory tool-set slicing: subject kind/role maps to the memory tool set
  crossing the boundary — `kind: 'main'` and `role: 'librarian'` receive the
  full write set (`memory_create`, `memory_update`, `memory_delete` included);
  `role: 'explorer' | 'worker'` receive exactly
  `memory_list, memory_get, memory_search, memory_retrieve`; any other
  subagent role receives no memory tools.

## 5. Settlement semantics

- **Terminal states:** `SubagentResult.status` =
  `'completed' | 'failed' | 'cancelled'` (`types.ts:155-161`); foreground
  `NestedSubagentResult` additionally `'interrupted' | 'running'` (`:196-209`).
- **Settlement:** registry settles exactly once (`run.settled` guard), removes
  the active name, and emits `subagent_completed` with `async: true`
  (`subagent-async-registry.ts:803-819`). If stop was requested, the terminal
  status is forced to `cancelled` while evidence is retained (`:852-875`).
- **Retry:** retry is an in-flight segment transition, not child settlement.
  `ExecutionSubagentRunner` forwards each retry event with the same `agentId`
  (`execution-runner.ts:354-365`); the async registry records it as a
  `retrying` observation and remains waiting on the provider
  (`subagent-async-registry.ts:490-498`). The run keeps its `runId`, session,
  and traffic context, and emits no `subagent_completed` until a later segment
  succeeds, fails, or is cancelled. A retry that cannot recover becomes the
  ordinary terminal `failed` result (unless the signal was aborted, which is
  `cancelled`), rather than a separately settled retry result.
- **Ambiguous outcome:** no child-result `unknown`/`ambiguous` terminal state
  exists. Provider and in-loop retry refuse `AmbiguousModelOutcomeError`. The shared
  session classifier admits only the authorized immediate typed first-frame,
  zero-frame watchdog timeout within configured retries
  (`getZeroFrameAmbiguousTimeout`, `DefaultRetryClassifier`); other outcomes
  retain their existing recovery/termination classification. This is shared-owner
  policy, not a separately
  verified child-runtime journey. The child runner receives the resulting terminal error and
  settles the child as `failed` (or `cancelled` for an abort-like error);
  effect-level `unknown` settlement for dispatched-but-unobserved tool calls
  remains the child session's tool-ledger responsibility, not a child lifecycle
  status (`recovery-executor.ts:60-80`). A child-specific ambiguous settlement
  policy is therefore **N/A** in the current result union.
- **Cancellation scopes:** foreground work aborts with the turn
  (`subagent-bridge.ts:209-235`); background work survives ordinary turn abort
  via `backgroundSignal` (`:347-371`); parent-signal abort cancels the run
  (`subagent-async-registry.ts:271-277`, `:639-645`); adoption detaches the
  parent abort listener (`foreground-subagent-lease.ts:68-87`, `:109-118`);
  session dispose cancels background, then awaits adopted settlements before
  detaching sinks (`session-composition.ts:717-754`).
- **Admission:** typed `SubagentRegistryErrorCode` =
  `'not_found' | 'role_mismatch' | 'not_continuable' | 'already_active' |
  'worker_blocked' | 'evicted' | 'invalid_name' | 'name_in_use'`
  (`subagent-async-registry.ts:36-53`); validation happens before
  `lease.adopt()` so a rejected adoption leaves foreground ownership intact
  (`:300-324`).
- **Interrupted (foreground only):** a nested run paused at an approval
  boundary emits `subagent_interrupted` and no completion; the async path cannot
  produce `interrupted` (`nested-runner.ts:729-742`).

## 6. Observability

- Child lifecycle events: `subagent_started`, `subagent_tool_started`,
  `subagent_text_turn`, `subagent_streaming_text`, `subagent_command_message`,
  `subagent_approval_required`, `subagent_completed`, `subagent_interrupted`,
  `subagent_transferred`, `subagent_question`, `subagent_run_budget`
  (`conversation-events.ts:11-43`, payloads `:185-277`).
- Registry progress state: `startedAt`, `lastToolName/At`, bounded
  `turnHistory`, `currentText`, `lastActivityAt`, `lastObservation`, activity
  reasons, model/usage (`subagent-async-registry.ts:80-104`).
- Observer failures: `subagent.task_observer_failed`,
  `subagent.notification_observer_failed` with event type/category/session/error
  (`session-composition.ts:474-493`).
- Evaluator diagnostics: `evaluator.response.received`
  (`shell-auto-approval-evaluator.ts:498-506`).
- Diagnosis: a run whose events arrive in the wrong sink (C3.2), an
  identity that changes across continuations (C3.1), or a `cancelled` run
  reported as `completed` (C3.5) is visible in the event stream and traffic
  `providerHistoryKey`.

## 7. Public boundary under test

- `SubagentAsyncRegistry` (launch, continue, cancel, adopt, dispose, errors) —
  `subagent-async-registry.test.ts`.
- `SubagentBridge` (sink routing, buffering, abort scope, traffic context) —
- `SubagentBridge` (sink routing, buffering, abort scope, traffic context) —
  historical `source/lib/subagent-bridge.test.ts`, `.background-sink.test.ts`,
  `.abort-scope.test.ts`.
- `NestedSubagentRunner` (foreground identity, approvals, terminal emission) —
  `nested-runner.test.ts`.
- `SubagentToolPolicy` (capability attenuation) — `tool-policy.test.ts`.
- `ExecutionSubagentRunner` / `MentorRunner` — `execution-runner.test.ts`,
  `mentor-runner.test.ts`.
- `ForegroundSubagentLease` (adopt/detach) — `foreground-subagent-lease.test.ts`.
- Provider session identity — `subagent-provider-session.integration.test.ts`.

## 8. Deterministic contract matrix

| ROADMAP minimum-matrix cell | Evidence (file:title) | Status |
| --- | --- | --- |
| Foreground run | `nested-runner.test.ts` "runs a nested role tool, executes a tool, and returns a parseable SubagentResult with filesChanged and toolsUsed (F1 pin)"; `subagent-bridge.background-sink.test.ts` "keeps synchronous events on the turn sink and async lifecycle events on the background sink" | covered |
| Background run | `subagent-async-registry.test.ts` "returns the exact running launch handle and executes with its owned session"; `subagent-bridge.background-sink.test.ts` "delivers events to the background sink when no per-turn sink is attached" | covered |
| Nested child-of-child run | `subagent-bridge.test.ts` "a nested subagent run scopes under its parent subagent"; `subagent-async-registry.test.ts` "gives concurrent runs their own keys and nests under the launching context" | covered |
| Evaluator traffic | `opencode.provider.test.ts` "createOpencodeSessionInjector gives the auto-approval evaluator its own session ID"; `fetch/composer.test.ts` "createLoggingMiddleware uses evaluator event prefix when traffic context has evaluator flag" | covered |
| Continuation of persistent roles | `subagent-async-registry.test.ts` "reuses the same run id and session for a completed %s continuation"; `mentor-runner.test.ts` "keeps the persistent session when sampling is not configured" | covered |
| Provider session identity | `subagent-provider-session.integration.test.ts` ("foreground subagent requests carry an OpenCode session distinct from the parent conversation", "the same subagent run keeps one OpenCode session across its requests", "a background run keeps one OpenCode session from launch through continuation"); `subagent-async-registry.test.ts` ("keeps one provider history key across launch and continuation of the same run", "gives concurrent runs their own keys and nests under the launching context") | covered |
| Inherited approval settings | `nested-runner.test.ts` "honors a parent-approved tool inside the nested run (F5 through the runner)"; `tool-policy.test.ts` "does not pause a foreground nested worker shell command in always mode", "preserves the underlying shell approval decision outside always mode" | covered |
| Attenuated capabilities | `tool-policy.test.ts` "fails closed when $name" ("finite filesystem scope disables shell", "empty network scope denies network", "finite non-wildcard host scope rejects web_fetch"); coarse policy modes covered by the "SubagentToolFactory memory authority", "SubagentToolFactory reviewer role", and "SubagentToolFactory agent tool wrapping" describe blocks | covered |
| Parent abort | `subagent-async-registry.test.ts` "cancels a run when its parent signal aborts", "runs an already-aborted parent segment so it can settle as cancelled"; `subagent-bridge.abort-scope.test.ts` "cancelBackgroundRuns aborts the background signal and cancels live async runs" | covered |
| Turn abort | `subagent-bridge.abort-scope.test.ts` ("an ordinary per-turn abort does not cancel background runs", "an ordinary per-turn abort still cancels a foreground mentor run", "an ordinary per-turn abort still cancels a foreground run_subagent run") | covered |
| Adopted transfer | `subagent-async-registry.test.ts` ("adopts the exact stable lease without starting the async runner and settles from one terminal event", "leaves foreground ownership intact when adoption is rejected and cancels an adopted lease"); `subagent-bridge.background-sink.test.ts` "delivers a transfer event to the turn sink before the async start pins later events"; `nested-runner.test.ts` "reports a background-transferred run that later hits its run budget, instead of settling silently" | covered |
| Explicit stop | `subagent-async-registry.test.ts` "cancelAllRuns returns before a late successful runner result settles as cancelled"; `nested-runner.test.ts` "emits one async cancellation when an adopted approval pause is stopped" | covered |
| Session dispose | `subagent-async-registry.test.ts` ("keeps an adopted settlement awaitable through disposal without emitting a late lifecycle event", "dispose signals active work, lets obtained result promises settle, and emits no late lifecycle event"); `subagent-bridge.test.ts` "dispose cancels session work and clears manager-owned state once" | covered |
| Duplicate role/name admission | `subagent-async-registry.test.ts` ("rejects invalid and already active run names with typed registry errors", "rejects a fresh run targeting an active shared session", "rejects continuation of a %s run") | covered |
| Structured error round-trip | `subagent-async-registry.test.ts` ("rejects invalid and already active run names with typed registry errors", "reports typed not-found, active, worker, and evicted errors", "returns typed errors for invalid, inactive, and mentor steering targets"); `subagent-bridge.test.ts` "runSubagentAsync preserves a typed duplicate-name rejection without disturbing the active run" | covered |
| Read-access child memory authority | historical `source/services/memory/memory-capabilities.test.ts` (at tag `unit-suite-baseline`) "grants %s the expected enabled-memory access" — explorer and worker rows assert `capability.tools` equals exactly `memory_list, memory_get, memory_search, memory_retrieve` (no `memory_create`/`memory_update`/`memory_delete`); "gives %s on-demand read access without injecting memory context" (explorer/worker) | covered |

## 9. Verification commands

Focused (historical pre-rewrite baseline at tag `unit-suite-baseline`, verified 2026-08-14, all green):

```sh
NODE_ENV=test pnpm test \
  source/services/subagents/subagent-async-registry.test.ts \
  source/services/subagents/tool-policy.test.ts \
  source/services/subagents/nested-runner.test.ts \
  source/lib/subagent-bridge.test.ts \
  source/lib/subagent-bridge.background-sink.test.ts \
  source/lib/subagent-bridge.abort-scope.test.ts \
  source/services/subagents/execution-runner.test.ts \
  source/services/subagents/mentor-runner.test.ts \
  source/services/subagents/foreground-subagent-lease.test.ts \
  source/lib/subagent-provider-session.integration.test.ts \
  source/providers/opencode.provider.test.ts \
  source/providers/fetch/composer.test.ts
```

Result: **12 files / 262 tests passed.** This command corrects the Phase 0
baseline Seam 3 command: three of its paths do not exist
(historical `source/services/subagents/runtime.test.ts`, `subagent-bridge.test.ts`,
`subagent-event-bus.test.ts` — the bridge lived at `source/lib/subagent-bridge.ts`
and there is no `subagent-event-bus` module), so Vitest silently ran only 2 of
5 files. The real runtime tests live in `subagent-async-registry.test.ts`,
`nested-runner.test.ts`, `execution-runner.test.ts`, `mentor-runner.test.ts`.
The evaluator-traffic boundaries cited in the matrix are included as well.
Classification: **test defect in the baseline record, not a product defect.**

Note on test tiers: with the subsequent test-suite tier split (`slow-test-suite.md` / `33e5e6f2`), integration tests run in their own tier. Historical `source/lib/subagent-provider-session.integration.test.ts` was verified via `NODE_ENV=test pnpm test:integration` (3 passing tests), while the remaining 11 unit files were verified via `NODE_ENV=test pnpm test` (314 passing tests).

Broader gates: `NODE_ENV=test pnpm test`, `pnpm typecheck`, and — for any
bridge/run-loop/registry change — `NODE_ENV=test pnpm test:provider-black-box`.

## 10. Known gaps and classification

All minimum-matrix cells are covered.

**C3.7 classified coverage note (updated 2026-08-16):** the stricter
on-main-vs-child comparison — `gives %s a strict read-only subset of main
memory tools` — **is on main** in
historical `source/services/memory/memory-capabilities.test.ts` (at tag `unit-suite-baseline`, test "gives %s a strict read-only subset of main memory tools", it.each over
`explorer`/`worker`), merged with the `sb08-memory-local-disposition`
worktree. The on-main tests pin the exact read tool set for explorer and
worker and prove strict subset membership against the main subject's set.
**Classification: covered; the formerly drafted gap is closed.**

The current child-result union has no `unknown` or `ambiguous` terminal state;
as recorded in §5, ambiguous external-effect settlement remains the child
session's tool-ledger responsibility. This is a non-matrix result-union
limitation, not a product defect or uncharacterized matrix cell.

> **Status-line note (2026-08-16):** C3.7 landed docs-only under the
> remaining-SB slice I grant; the owner-reviewed 2026-08-14 baseline rows are
> unchanged.
