# Lifecycle audit (reconstructed)

The lifecycle projection program moved every outcome a client shows onto one
accepted, append-only log (`src/session/`). Every client folds that log the
same way (`src/protocol/`, `WireSnapshot`). An audit of real failures drove
it: places where a client showed something that didn't match what had happened.
The audit counted 33 cases. Its document, `.handoff/lifecycle-projection-architecture.md`
("Staged migration and exit criteria"), was lost before it reached git or an issue.

This page is a **reconstruction** made on 2026-12-01 at `0a90c0137`. It draws on
the PR bodies (#522 to #557), the workstream briefs, reports and reviews under
`.handoff/`, commit messages and the code. It found 42 cases, not 33. Some of
the original 33 may be split or merged differently here. Don't treat the
numbering as the original's.

## How to read the table

**Source** says how sure we are that the case was in the original audit:

- **cited**: a workstream brief or PR names it as an audited item;
- **inferred**: a program PR fixed it, but nothing names it as an audit case;
- **adjacent**: found along the way, in a review or a PR's known limits.

The source cell also says whether the failure was ever shown on `main`. A
case marked **held** or **hardening** was checked and found not to fail, or not
shown to be reachable. Its test guards the guarantee, but it isn't a fixed bug.

**Classification** is exactly one of:

- **construction**: an invariant in the code prevents the failure;
- **test**: a boundary check (integration, e2e, browser or provider black-box)
  would catch the old failure;
- **limitation**: not prevented, with an open issue.

**Red-on-base** for a test:

- **shown**: a run on the pre-fix commit failed, cited from the PR or a log;
- **mutation**: the failure was shown by reverting the fix on a later tree, not on the old commit;
- **implied**: the base's own test asserted the buggy output, and the fix changed that expectation;
- **claimed**: the PR says so, but no run is cited;
- **n/a**: held on base;
- **none**: no failing run on a pre-fix commit exists.

Test files are under `tests/` unless a path says otherwise.

## Cases

| # | What the user saw (what actually happened) | Source | Classification | Evidence |
|---|---|---|---|---|
| 1 | A stop sent from a second attachment during a late steer didn't stick: the agent started again (the TUI re-sent an unpinned command, so two provider requests followed the cancel). | inferred (#523) | test | `cli/daemon-tui.e2e.test.ts` "resolves a delayed steer after the target ends by %s across daemon attachments". Red shown on `b8193cd89` (#523: two requests instead of one). |
| 2 | Retrying an interrupted turn marked an unrelated earlier failure as retried (supersession was guessed from the last result). | cited (#546 brief) + inferred (#524) | test | `host/canonical-snapshots.integration.test.ts` "retry supersession survives live, cursor reattach and cold reopen (%s)", explicit and legacy logs. Red: claimed by #524. The test passed on `8b806939d`, after #524. The old-log rule lives only in `src/protocol/fold/lifecycle.ts`. |
| 3 | After a reattach or sync, a settled turn or task result could come from a stale native copy instead of the accepted fold. The value depended on how the client arrived. | inferred (#524, finished by #546) | test | `scripts/generated-verification/wire.mjs` property `wire.snapshot-is-fold` (`pnpm verify:generated`). It checks that `synchronize` leaves the folded snapshot unchanged, with a stale capture injected (`terminal: null`, `tasks: []`). It is needed because `snapshotDirectState` (`src/protocol/state.ts`) is still a second producer: it starts from the fold, which carries `turnResults`, `terminal` and accepted task results, but rebuilds `messages`, `tools`, `commands` and `timeline` from the session state. A drift in those rebuilt fields belongs to this case too. The property doesn't inject a stale message list. Red: none shown on a pre-fix commit. #524's user-visible symptom is the least documented of all the cases. |
| 4 | A stalled browser stream could be dropped early, or kept too long, after a system clock change (the SSE backpressure budget used wall-clock time). | inferred (#525) | test | `host/gateway/sse.integration.test.ts` "detaches a live reader that stops reading only after the drain timeout". Mutation: fails with the wall clock and passes with the monotonic clock (Darwin, #525). |
| 5 | A background completion reached the model only while a TUI or projection was attached. A paused session could be woken by it, and cleanup could admit it early (wake-up lived in the clients). | inferred (#526) | test | `session/notification-delivery.integration.test.ts` "delivers a background completion without a host projection (%s)", plus the daemon headless drain in `host/remote-direct-host.integration.test.ts` "drains headless background work into a %s turn" (#532 reshaped #526's case). Red: mutation (#526's independent verifier). |
| 6 | Closing a local session cut the transcript short (a trusted reader lost accepted batches 2 to 8 on close). | inferred (#527) | test | `host/observation-close.integration.test.ts` "retains accepted backlog only for trusted local close ($via, $end)". Red shown (#527: base lost batches 2 to 8). |
| 7 | A nested subagent's live tool arguments could show under the wrong turn (the owner was inferred in the mapper). | inferred (#528, #397); hardening | test | `host/gateway/argument-owner.integration.test.ts` "streams root and nested argument progress with the accepted producer identity over agent-wire v2". Red: negative control on the predecessor. #528 says the base doesn't reproduce the original symptom. |
| 8 | Task lifecycle frames grew with the task's streamed output (accumulated `progress` was resent). | inferred (#529, #399); hardening | test | `host/gateway/direct-wire-v2.integration.test.ts` "a background subagent folds and settles (compact task text: %s)": 192 KiB streamed. Both the compact and the legacy paths omit `progress` from task lifecycle frames. Only the compact lifecycle batches are under 2 KiB: the same test requires the legacy backgrounded frame to exceed 96 KiB, because it still carries the task text (case 13). Red: mutation (typecheck, then the runtime assertion). |
| 9 | The web settings page showed two "Shell and tools" headings (groups were matched by label and adjacency). | inferred (#530, #465) | test | `web-client/browser/settings.flow.ts` "settings groups span catalog sources and keep consistent search labels". Red: adjacency-only mutation on the predecessor. |
| 10 | An HTTP 400 that used the same wording as a dropped stream was retried, and the run exited 0 (incomplete streams were classified from prose). | inferred (#531) | test | `scripts/provider-black-box/provider-session-chat-terminal-errors.blackbox.ts` "retries actual missing terminal evidence, not a provider rejection with the same text". Red shown on `bd3831e6` (#531). |
| 11 | A failed headless run returned an earlier intermediate assistant message as its final answer. | inferred (#532) | test | `host/remote-direct-host.integration.test.ts` "drains headless background work into a %s turn" (completed, failed). Red shown (#532: the intermediate text leaked after a tool call and HTTP 400). |
| 12 | A running task's text vanished when an active lifecycle update omitted it. | inferred (#533) | test | `host/gateway/direct-wire-v2.integration.test.ts` "a background subagent folds and settles (compact task text: %s)". Red shown (#533: the old reducer drops the text). |
| 13 | Every active-task update resent the whole task text: 96 KiB+ per browser frame and 140 KB per TUI frame. | inferred (#534, #549) | test | `host/gateway/direct-wire-v2.integration.test.ts` "Unix IPC keeps full active task text without an explicit opt-in" and the compact cases (frames under 2,048 bytes); `web-client/browser/shell-hazards.flow.ts` asserts that the browser opts in with `taskText=delta`. Red: base had no opt-in, so this shows the feature was missing rather than a failure. |
| 14 | After a rollover, old "Background … finished" cards piled up after the newest reply, so the session looked frozen (`session_rotated` carried notices already delivered to predecessor turns). | inferred (#535, #536) | test | **Added by this audit:** `host/rollover-notifications.integration.test.ts` "a rollover drops delivered background completions and keeps the pending one on every route". On the live fold, a fresh attach and a cold reopen, the delivered completion is gone and the one still waiting for delivery stays. Red shown on `4628eb411`: `live fold after rollover: expected [ …(2) ] to deeply equal [ 'task:…:finished' ]`. The keep-pending half was checked by mutation: clearing every notice in `settledNotifications` fails with `expected [] to deeply equal [ 'task:…:finished' ]`. |
| 15 | A mid-turn "retrying (attempt 1/2)" line stayed at the bottom of the web transcript after the retry succeeded (the web ignored each notice's `after` anchor). | inferred (#535, #536) | test | `host/gateway/direct-wire-v2.integration.test.ts` "a client that connects mid-turn folds the opening snapshot and every later frame into the server snapshot": the notice renders inside its turn, after `exec-2`, through `present()`. Red: implied (#536 changed this expectation). It checks the shared `placeNotices` rule on a tool-result notice, not a retry notice. |
| 16 | A daemon stream that failed looked like a clean close, and the client kept a transcript with a silent gap (iterator failure sent `session.closed`). Scope: Unix attach and `direct-wire-v2` SSE. | cited (WS1, #538) | test | `host/observation-close.integration.test.ts` "distinguishes a failed observation from ordinary EOF over Unix attach". Red shown on `8b5bba04d`. Recovery: "recovers from %s on a backpressured Unix socket" and "the browser resumes the HTTP SSE observation after the last applied batch, including a cursor-only batch". The legacy SSE formats are case 42. |
| 17 | An accepted frame over 16 MiB on the Unix daemon is dropped without telling the reader, so the transcript silently skips it. | adjacent (#538 review) | limitation | Open: #537. |
| 18 | Live token usage lost cache-write counters at sync, while reattach and cold reopen showed them. | cited (WS2, #546) | test | `host/canonical-snapshots.integration.test.ts` "root usage is fresh and includes cache writes at the live, replay-tail and reopened cuts". Red shown on `8b806939d`. |
| 19 | Approval advice disappeared from an open approval after reattach. | cited (WS2, #546) | test | `host/canonical-snapshots.integration.test.ts` "approval advice comes from the accepted open; review progress and wait availability are overlays". Red shown on `8b806939d`. |
| 20 | A log-writer fault showed as a failed turn that never happened (a synthetic null-seq `turn_ended`). | cited (WS2, #546) | test | `host/canonical-snapshots.integration.test.ts` "writer fault is a session interruption, never a turn result, while an accepted failed turn survives reopen". Red shown on `8b806939d`. |
| 21 | The sidebar showed a session idle when its dormant background task was interrupted. | cited (WS2, #546) | test | `host/canonical-snapshots.integration.test.ts` "sidebar activity and dormant task recovery agree after %s" (rewind, configure). Red shown on `8b806939d` by #546's independent review (`.handoff/canonical-snapshots/review.md`, criterion 1): the dormant task row was `idle`, not `interrupted`. The builder hadn't run it on base. |
| 22 | After a crash and a cold reopen, the session says `interrupted` while its queue still says `running`. | adjacent (#546 review N3); confirmed on `0a90c0137` | limitation | Open: #558, filed by this audit with the probe's output. |
| 23 | A browser that reconnected mid-task kept 12 bytes of a 139,300-byte task text (compact task text didn't survive resume). | cited (WS3, #549) | test | `host/gateway/direct-wire-v2.integration.test.ts` "compact HTTP SSE resumes task text after a cursor-only batch (%s)" and "the opted-in TUI Unix host resumes active task text (%s)". Red shown on `9de4e3539`. |
| 24 | A running shell's "Output:" line, last activity and last observation reset after a client resumes mid-task. | adjacent (#549 review) | limitation | Open: #548. |
| 25 | A failed or cancelled headless run exited while its background tasks were still running; in-process, a child shell could outlive the CLI. | cited (WS4, #551) | test | `host/lifecycle-receipts.integration.test.ts` "headless waits for the background task it started before returning (%s)" (deadline, abort). Red shown on `76af90a5b`. |
| 26 | A completed headless run waited on background work other clients had started. | adjacent (#551) | test | `host/lifecycle-receipts.integration.test.ts` "headless returns on its own turn settlement while a follow-up it did not start is still running" and "leaves another client's background task running when this run fails". Red: claimed for `main`; shown only on the branch's first cut, `3ccc62018`. |
| 27 | Hypothesis: a queue edit that races the item starting could apply to a running turn, or clients could disagree on the queue. | cited (WS4, #551); held | test | `host/lifecycle-receipts.integration.test.ts`: "keeps a queued edit and refuses one that loses the race with the item starting", "retracts a queued item…", "refuses a queue edit that arrives after a cancel discarded the item", "applies an edit of a still-queued follow-up while a retry waits…". Red: n/a. |
| 28 | Hypothesis: a shell command that waits for the sandbox lease gets its full timeout after the wait. | cited (WS4, #551); held | test | `tools/system/run-code/shell.integration.test.ts` "charges a partial sandbox wait against the command deadline instead of starting the full timeout after the wait". Red: mutation (`remainingMs = timeoutMs` gives `exit 0, Runtime: 1028ms`). |
| 29 | Background shell tasks keep running after the term2 process that started them exits or is killed. | adjacent (found 2026-12-01) | limitation | Open: #539. #551 covers headless runs that end normally, not host exit or SIGKILL. |
| 30 | A tool that was only called, never started, stayed queued or active forever after an interrupt or reopen. | cited (WS5, #555) | test | `cli/transcript-status.e2e.test.ts` "a killed approval prompt resumes as a settled row, not a queued one". Red shown on `a4ac3bc1e` (`(queued)`). Fold: `host/gateway/direct-wire-v2.integration.test.ts` "a called tool stops counting as active once the turn is gone, including a cold reopen" (mutation). |
| 31 | A shell killed mid-run came back after resume drawn as a success (✓). | cited (WS5, #555) | test | `cli/transcript-status.e2e.test.ts` "a shell killed while running resumes as unknown, not completed". Red shown on `a4ac3bc1e` (`✓ sleep 30`). |
| 32 | Parallel calls swapped order: a call held for approval was drawn after a later call. | cited (WS5, #555) | test | `cli/transcript-status.e2e.test.ts` "an earlier approval and a later auto-approved call keep accepted order". Red shown on `a4ac3bc1e` (reviewer: the trailing row was wrong). |
| 33 | Hypothesis: attachments, steers (including late ones) and task completions could duplicate, vanish or reorder across live, reattach and cold reopen. | cited (WS5, #555); held | test | `host/gateway/direct-wire-v2.integration.test.ts` "an image attachment and a finished task keep one identity across reattach and reopen", "a steer and a late follow-up each keep one row, in accepted order, across reattach", "a running task counts until it finishes, and a reopen no longer calls it running". Red: n/a. |
| 34 | Stopping a running shell records it as completed; every client outside the concise TUI shows it that way. | adjacent (#555 review) | limitation | Open: #554. The stop flow in `web-client/browser/transcript.flow.ts` leaves out the outcome assertion until it's fixed. |
| 35 | A model catalog where every provider failed said "No models available." | cited (WS6, #557) | test | `cli/cli.integration.scenarios.ts` (`--list-models`) expects "The model catalog could not be loaded."; `model/typed-diagnostics.integration.test.ts` "does not call a failed model catalog empty, or an empty catalog a failure". Red: implied (the base scenario asserted "No models available." for a failing provider). |
| 36 | Hypothesis: an unreadable conversation directory lists as "no saved conversations". | cited (WS6, #557); held | test | `model/typed-diagnostics.integration.test.ts` "does not describe an unreadable conversation directory as having no saved conversations". Red: n/a. |
| 37 | A provider error lost its remedy, or got the wrong one: quota or balance on HTTP 429 was treated as a retryable rate limit, and the model-id and retry-after hints were missing. Clients chose the hint by regex over the message. | cited (WS6, #557) | test | `model/typed-diagnostics.integration.test.ts` "keeps a re-login sentence, a quota hint, a model-id hint and a retry-after through to ACP" and "treats quota and balance on HTTP 429 as billing, and prefers a known code on the cause"; ACP matrix in `clients/acp/v1.integration.test.ts` "ACP status %s is a fixed sentence and does not leak the provider body". Red: claimed for `main`. The 7-case red run was on the branch's first cut, `3bab86270`, not `main`. |
| 38 | Hypothesis: a sandbox refusal report could describe another command that shares its first 100 characters. | cited (WS6, #557); hardening, not shown reachable on `main` | construction | Each invocation gets its own `commandId` (`randomUUID()` in the sandbox runner's `wrap`, `src/tools/shell/sandbox/shell-sandbox-runner.ts`), and the report looks that id up. Supporting test: `tools/system/sandbox-command-report.integration.test.ts`. |
| 39 | An authentication failure was stored twice: as a retries-exhausted notice and as the turn error. | cited (WS6, #557) | test | `model/typed-diagnostics.integration.test.ts` "stores an authentication failure once, without the retries-exhausted notice". Red: claimed. #557 says the nested-label `(cause:)` case was synthetic. |
| 40 | Hypothesis: the TUI decided whether to show a cancel notice from the message prefix "Cancellation requested". | cited (WS6 brief); hardening | construction | `cancelForegroundWithSteers` returns a typed `routine` flag, and `src/clients/tui/session-composer.ts` reads `result.routine`, not the message text. |
| 41 | For one frame, the TUI drew the final answer above stale live reasoning and restarted the "Thinking · 0s" clock. | adjacent (#522, #516; in the PR range but not in the program's slice list) | test | `cli/tool-output.e2e.test.ts` "the direct terminal UI shows shell output once, …". Red is only probabilistic. #522's 60-run probe at 150 ms jitter painted the glitch frame 7 times and failed this assertion once on `main`, and 0 times on the fix. |
| 42 | When the session observation behind a legacy `direct-wire-v1` or `agent-wire-v2` SSE stream fails, the server drops the response. The reader can't tell this from a network drop, and gets no recovery cursor. | adjacent (#538 known limits) | limitation | Open: #559. `observationFailed` in `src/host/server-sse.ts` sends the resync frame only for `direct-wire-v2`, and calls `disconnect()` for the other formats. |

## Totals

| Classification | Cases |
|---|---|
| Prevented by construction | 2 (38, 40) |
| Demonstrated by a test | 34 |
| Explicit limitation | 6 (17, 22, 24, 29, 34, 42) |
| **All cases** | **42** |

By source: 20 cited (case 2 is both cited and inferred, and counts as cited), 14 inferred, 8 adjacent.

- **Unaudited** (adjacent, not confirmed part of the original audit): 8 (17, 22, 24, 26, 29, 34, 41, 42).
  - The six limitations among them are open bugs with issues. The audit didn't count them, and this page claims nothing about whether the original did.
- **Not confirmed failures:** held or hardening, never shown failing on `main`. 8 cases (7, 8, 27, 28, 33, 36, 38, 40). They count above under their checks, not as fixed bugs.
- **Red-on-base** among the 34 tests:
  - shown on the pre-fix commit: 16;
  - shown only probabilistically: 1 (case 41);
  - mutation or negative control only: 6 (4, 5, 7, 8, 9, 28);
  - implied by a changed expectation: 2 (15, 35);
  - claimed: 4 (2, 26, 37, 39);
  - n/a (held): 3 (27, 33, 36);
  - missing-feature only: 1 (case 13);
  - none shown: 1 (case 3, a generated property with no pre-fix run).

## Not counted as cases

These were failures, but they never shipped on `main`, or they aren't lifecycle mismatches:

- Regressions caught in a workstream's own review before merge:
  - #546's first head left a session stuck `interrupted` after rewind or configure (now covered by case 21's test);
  - #551's first cut cancelled every task in the session;
  - #557's first cut leaked provider bodies to ACP.
- The TUI task panel's new "Cancelling" label (#555). It is a label added for a foreground task, not a reported failure, and no PTY or browser run has painted it.
- `runApprovalBatch` asks for the same call twice (qduc/agent-runtime#21). It's an approval UX defect in the runtime repository.

## Maintaining this page

When a limitation's issue closes, move the case to **test** or **construction**
and cite the check. When a test named here is renamed, update the name; the
names are given so that a grep finds them.
