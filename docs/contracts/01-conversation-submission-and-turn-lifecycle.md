# Contract 01 — Conversation submission and turn lifecycle

Status: **Historical pre-rewrite baseline at commit fbec9bb6 (tag `unit-suite-baseline`).**
Historical verification: **owner-reviewed 2026-08-14; focused command all-green 2026-08-15 after the SB-01 repair (B1 flipped).**
During the native single-log rewrite in #87/#88 and the legacy runtime retirement in #197, the pre-rewrite queue orchestration and adapter stack (`QueueController`, `ConversationAdapter`, `TurnCoordinator`, `TurnStatusMachine`, `TurnWorkflow`, `ConversationOrchestrator`, `TurnInputMailbox`) was retired. Current queue state is derived directly from the single session log via `src/session/facts.ts`, `src/session/log.ts`, `src/session/queue.ts`, `src/session/queue-state.ts`, and `src/session/queue-replay.ts`. Current turn submission, execution, and projection are owned by `src/session/conversation-turn.ts`, `src/engine/turn.ts`, `src/session/conversation-journal.ts`, and `src/protocol/projection.ts`. Pre-rewrite unit test suites cited below are preserved at tag `unit-suite-baseline`.

## 1. Contract

| # | Invariant | User-visible harm it prevents |
| --- | --- | --- |
| C1.1 | A submission has stable identity from admission through terminal settlement. | Lost or misattributed requests: a turn settles under a different identity than the user submitted, or two submissions collide and one is silently overwritten. |
| C1.2 | Queued, activating, active, awaiting-approval, continuing, and terminal states cannot be mistaken for one another. | UI shows a running turn as queued (or vice versa); approvals are routed to the wrong turn; a stale holder mutates a newer turn's status. |
| C1.3 | Every accepted request promise settles exactly once on success, rejection, removal, cancellation, recovery, or failure. | Callers (UI submit flows) hang forever on a promise that never settles, or double-settle corrupting the store. |
| C1.4 | UI pending and active projections follow domain events and cannot keep a settled request visible as queued or running. | Ghost pending rows: a request that settled still appears queued/running, so the user believes work is outstanding when it is not. |
| C1.5 | A steer belongs to a declared turn until its next request boundary, or is truthfully admitted as a separate queued turn; stream-segment gaps cannot silently drop it. | User input typed during gaps (before first request, retry backoff, approval pause, compaction) vanishes, or the caller waits forever on a steer the run never reached. |

## 2. Owners

- **Enforcement:** `src/session/queue.ts` (steer admission, queue state machine, and pending items), `src/session/conversation-turn.ts` (turn submission and lease boundary), `src/session/harness.ts` (Term2 adapter over the `@qduc/agent-core` turn loop), `src/session/conversation-journal.ts` (event logging and terminal settlement), and `src/protocol/projection.ts` (UI projections).
  Historical pre-rewrite enforcement was split across: `QueueController` (queue admission and queue-item state);
  `ConversationAdapter` (request identity, executable payload routing, promise
  settlement); `TurnStatusMachine` (turn status legality); `TurnCoordinator`
  (turn admission and delegation); `ApplicationRunLoop` (request-boundary
  timing); `TurnInputMailbox` (historical baseline at `source/services/agent-runtime/turn-input-mailbox.ts`,
  pending steer admission, FIFO/edit/retract, and turn/segment settlement);
  `ConversationOrchestrator` (projection onto UI) — all retired in #87/#88 and #197.
- **Recovery:** In the current engine: `src/engine/recovery-continuity.ts`, `src/session/tool-execution-ledger.ts`, and queue retraction via `src/session/queue.ts`.
  Historically: `ConversationAdapter` settlement paths (`retractSubmission`,
  `discardQueue`, cancel); `TurnCoordinator.abort` (+ `providerContinuity.clear`);
  `TurnInputMailbox` releases pending steers on turn abort/close and preserves
  them across segment abort;
  `ConversationOrchestrator` pending-row retirement when start observers are
  skipped.

## 3. Execution paths that share the contract

- Immediate execution (queue idle, no turn in flight) — direct append and
  immediate start.
- Deferred queue execution (turn busy) — enqueue, queued-start observer, turn
  start.
- Steer during an active turn — held as pending steer until the request
  boundary or released at turn end.
- Repeated approval continuations (`awaiting_approval -> continuing -> ...`).
- Retry/recovery — retry before stream start; recovery after partial stream
  output.
- UI projection — start callbacks delayed, skipped, or replayed.

## 4. Identities and state crossing the boundary

- `requestId` (adapter, generated from `preferredMessageId` or a counter) is
  also the queue `ItemId` and the display id of the pending row
  (`conversation-adapter.ts:492-496`, `:86-89`).
- Queue snapshot carries only `{ requestId, recovered? }`; the adapter resolves
  the executable payload from `#submissions` at start (`:227-235`).
- Branded identities `ItemId`, `ExecutionId`, `ActionId`
  (`queue-controller.ts:1-3`).
- Turn lease: `beginTurn` returns a lease; only the owning lease may
  `requestApproval`/`complete`; stale leases are no-ops
  (`turn-status-machine.ts:46-84`, test `turn-status-machine.test.ts:140-151`).
- Approval decisions cross the adapter to turn boundary with staleness/epoch
  checks (`conversation-adapter.test.ts:124`, `:168`, `:212`).
- Durable identity: `assistant_turn` and journal items carry `turnId` with a
  per-turn `seq` (`conversation-log-events.ts:157-186`, `:276-289`).

## 5. Settlement semantics

- **Success:** `#runQueuedTurn` emits queue `completed` and resolves the
  `sendMessage` promise via `#settleSuccess` (`conversation-adapter.ts:616-648`).
- **Rejection:** admission reject or command exception -> `#settleFailure` and
  map entry removed (`:517-529`); typed `QueueCommandResult` rejection reasons
  `'capacity' | 'invalid' | 'not_queued' | 'stale' | 'inapplicable'`
  (`queue-controller.ts:147-150`).
- **Removal:** `retractSubmission` -> `AbortError("Queued message was removed")`;
  `discardQueue` -> `AbortError("Queued message was discarded")` per queued id
  (`:402-409`, `:540-549`).
- **Cancellation:** active cancel -> `AbortError("Active turn was cancelled")`
  when the adapter still retains the request (`:552-579`); queue controller
  ignores late terminal events after cancellation
  (`queue-controller.test.ts:215`).
- **Retry/recovery:** before stream start -> `retry_fresh` with full history
  (`recovery-policy.test.ts:39`); after partial stream output -> retry without
  committing failed stream history (`conversation-session.stream.test.ts:103`,
  `:279`).
- **Ambiguous/stale:** stale approval decision after a later continuation is
  ignored (`conversation-orchestrator.test.ts:523`); `TurnOutcome.kind: 'stale'`
  emits nothing and does not call `complete()`
  (`turn-status-machine.ts:86-101`; `docs/plans/agent-runtime/turn_coordinator_refactor.md:459-464`).

## 6. Observability

- Structured logs: `"Submission routing decided"` (`conversation-orchestrator.ts:572-586`),
  `"Steer attempt resolved"` (`:599-627`), `"Steer released at run end"`
  (`application-run-loop.ts:506-514`), `"Steer admitted at request boundary"`
  (`:523-539`), `"queuedTurnStartObserver threw"` (`conversation-adapter.ts:587-599`),
  `"sendMessage received final event"` (`:735-757`).
- Durable events: `user_message` (with UI message id), `tool_started`,
  `tool_result` (status `completed|failed|aborted|unknown`), `approval_required`
  / `approval_resolved`, `assistant_turn` (`conversation-log-events.ts:69-113`,
  `:276-289`).
- Diagnosis: a stuck request is visible as a pending row with no matching
  `user_message`/`assistant_turn` settlement, or a promise pending past turn
  end; the adapter logs mark the routing decision and final-event return.

## 7. Public boundary under test

- `QueueController.command()/state()` — `queue-controller.test.ts`.
- `ConversationAdapter` public ops — `sendMessage`, `retractSubmission`,
  `editSubmission`, `steerActiveTurn`, `handleApprovalDecision`, observer
  registration — `conversation-adapter.test.ts`.
- `ConversationOrchestrator` via UI callbacks — `conversation-orchestrator.test.ts`.
- `ApplicationRunLoop.steer/retractSteer/editSteer/openTurn/closeTurn/abort` —
  `application-run-loop.test.ts`.
- `TurnCoordinator.start/continueAfterApproval` and `TurnStatusMachine`
  transitions — `turn-coordinator.test.ts`, `turn-status-machine.test.ts`.
- `TurnWorkflow.executeContinuation` post-execute settlement and the public
  `TurnCoordinator` hook projection — B1,
  `turn-workflow.outcome-contract.test.ts:190` "settles a post-execute resume
  whose completed stream auto-approves a shell interruption" (initial-path
  parity proof); A1, `turn-outcome-boundary.test.ts:125` "emits a
  hook-contract-valid turn.end for every modeled outcome"; A2,
  `turn-outcome-boundary.test.ts:157` "keeps one hook turn id across an
  approval pause and its continuation".

## 8. Deterministic contract matrix

| ROADMAP minimum-matrix cell | Evidence (file:title) | Status |
| --- | --- | --- |
| Immediate execution | `queue-controller.test.ts:13` "admits FIFO work with an immutable dispatch snapshot and starts only one execution"; `conversation-orchestrator.test.ts:615` "appends directly when queue is wired up but no turn is in flight" | covered |
| Deferred queue execution | `conversation-orchestrator.test.ts:658` "does not begin an owned turn for deferred queue work until the queue starts it"; `queue-controller.test.ts:60` "holds completion admission while submissions enqueue, then dispatches the next item exactly once" | covered |
| Remove before start | `conversation-adapter.test.ts:1384` "retractSubmission removes a queued item by id and settles its sendMessage promise"; `conversation-orchestrator.test.ts:693` "does not end a turn when deferred queue work is removed before it starts" | covered |
| Edit before start | `conversation-adapter.test.ts:1267` "editSubmission on a queued item sends the edited text"; `:1193` "rolls back #messagesById when the controller rejects the edit" | covered |
| Cancel with zero retained items | `queue-controller.test.ts:291` "manual cancel with no retained queue returns to idle"; `:1015` (cancel from awaiting action, zero retained) | covered |
| Cancel with one retained item | `queue-controller.test.ts:215` "awaits cancellation cleanup, ignores late terminal events, and retains queued items paused manually" | covered |
| Cancel with multiple retained items | `queue-controller.test.ts:250` "manual cancel retains multiple queued items and resumes them FIFO" | covered |
| Repeated approval continuations | `turn-coordinator.test.ts:237` "awaiting_approval -> continuing -> awaiting_approval"; `conversation-session.characterization.test.ts:1117` "multiple sequential interruptions preserve approval and tool-start ordering" | covered |
| Stale approval identity | `conversation-orchestrator.test.ts:526` "ignores a late approval A decision after continuation presents approval B"; adapter epoch/stale tests `conversation-adapter.test.ts:124`, `:168`, `:212` | covered |
| Retry before stream start | `conversation-session.characterization.test.ts:1326` "fresh start execution recovers from transient error with successful re-drive"; `recovery-policy.test.ts:39` "transient failure without stream produces retry_fresh with full_history" | covered |
| Recovery after partial stream output | `conversation-session.stream.test.ts:103` "run() retries streamed recoverable errors without committing failed stream history"; `:279` "emits tool_recovery before error when a streamed turn fails after tool activity" | covered |
| UI projection — start callbacks delayed | `conversation-orchestrator.test.ts:636` (unresolved `sendMessage`, manual observer dispatch; no `onTurnStart` before callback) | covered |
| UI projection — start callbacks skipped | `conversation-orchestrator.test.ts:750` "clears a delivered queue row even when the queue-start observer never fires" (regression for commit `80a48390`) | covered |
| UI projection — start callbacks replayed | `conversation-orchestrator.test.ts:835` "does not double-append when the observer fires for an already-directly-appended message" | covered |
| Post-execute pause followed by an auto-approvable shell interruption | `turn-workflow.outcome-contract.test.ts:190` "settles a post-execute resume whose completed stream auto-approves a shell interruption" | covered (initial-path parity) |
| Modeled outcomes project hook-contract-valid `turn.end` events and retain correlation across approval continuation | `turn-outcome-boundary.test.ts:125` "emits a hook-contract-valid turn.end for every modeled outcome"; `:157` "keeps one hook turn id across an approval pause and its continuation" | covered |

## 9. Verification commands

Focused (verified 2026-08-14, all green; re-verified 2026-08-15 with the SB-01 files — 1 retained-red expected fail; re-verified 2026-08-15 after the SB-01 repair — all green):

Historical pre-rewrite verification command (at tag `unit-suite-baseline`):

```sh
# Historical pre-rewrite baseline command:
NODE_ENV=test pnpm test \
  source/services/queue/queue-controller.test.ts \
  source/services/conversation/conversation-adapter.test.ts \
  source/services/conversation/conversation-orchestrator.test.ts \
  source/services/conversation/conversation-service.test.ts \
  source/services/agent-runtime/application-run-loop.test.ts \
  source/services/session/turn-coordinator.test.ts \
  source/services/session/turn-status-machine.test.ts \
  source/services/session/conversation-session.characterization.test.ts \
  source/services/retry/recovery-policy.test.ts \
  source/services/session/conversation-session.stream.test.ts \
  source/services/session/turn-outcome-boundary.test.ts \
  source/services/session/turn-workflow.outcome-contract.test.ts
```

Result: **12 files / 346 tests passed, all green** (verified 2026-08-15 after
flipping the retained B1 proof through the SB-01 initial-path parity repair).
The Phase 0 baseline command had five
valid paths, but under-covered this matrix. This command adds the turn
coordinator, status machine, continuation characterization, recovery-policy,
partial-stream recovery boundaries, and the SB-01 outcome/continuation
characterizations; the former §8 B1 gap is now covered.

Broader gates: `NODE_ENV=test pnpm test` (full suite, 6,205 tests green at
baseline commit), `pnpm typecheck`, and — for any provider/bridge/run-loop
change — `NODE_ENV=test pnpm test:provider-black-box`.

## 10. Known gaps and classification

All minimum-matrix cells are covered, including the former B1 gap: a real
post-execute approval pause whose resumed stream completes with an
auto-approvable shell interruption now settles with initial-path parity
(historical unit-suite proof at `turn-workflow.outcome-contract.test.ts:190`,
tag `unit-suite-baseline`). The current `ApplicationRunLoop.#runTurn` remains
alive through post-execute gates; `SessionTurnAdapter.continuePostExecute`
observes that task and its interruption callback supplies any later approval
decision. There is no `TurnWorkflow` execution owner.

The Phase 0 Seam 1 command named only valid paths but under-covered this
contract; that historical scope limitation is not a product or coverage gap.
