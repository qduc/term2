# Session public interface

Session owns a durable conversation and the Term2 policy around its portable
agent harness. `openConversation` in `conversation.ts` accepts conversation
facts and injected dependencies. Its public `Conversation`, `Turn`, request and
answer contracts live in `types.ts`; durable facts live in `facts.ts`.

The Session reader persists engine events before accepting their tokens. Replay,
queue admission, task/branch IDs, approvals, cancellation and completion delivery
stay Session-owned. `harness.ts` composes Term2 pricing and root-only child tool
policy above the portable package, and applies `harness-host/` to every turn:
the host seams through which Term2 keeps its own notice wording and
`[Mode Notice]` prefix, compaction prompts,
background-delivery predicate and OpenAI compaction checkpoint. The package
itself ships neutral defaults for each. `tool-context.ts` binds workspace/settings
and task capabilities to a physical execution.

An optional `ConversationDeps.rootDelivery` binds the current registry for
one root turn. Session checks human origin at admission and runs the normal
goal policy first. When it permits a clean stop and the turn has no pending
background task, delivery can request a reminder through the engine's normal
stop hook. This keeps the extra request in the same turn with ordinary
accounting, cancellation and replay.

`agent-runtime/` contains the existing Term2 model/agent resolution, permission
scopes and execution budgets consumed by Session and delegation. It does not
implement another turn loop or task lifecycle. `completion-verification/` and
`decision-shadow/` supply application stop/verification policy; `prompts/`
contains host prompt composition and notices. `conversation-message-projection.ts`
keeps host presentation separate from provider history.

These host modules moved from `engine/` in #224 with their behavior unchanged.
`src/engine` is now limited to compatibility surfaces for
`@qduc/agent-core`. Session may depend on engine, model, tools and pure
shared/config modules; it does not import delegation or app.

## Main-agent assistant instructions

`SessionStartedFact.assistantInstructions` is the immutable per-session choice.
Older facts without the field mean `inherited`.

`prompts/prompt-refresh.ts` compares enabled local AGENTS.md files, the live
skills catalog and UTC date at accepted human turns. Changed sources appear
as user-role context just before that input, not as human transcript or
authorization. Earlier messages and tool schemas stay fixed. Compaction and
rewind consolidate changes against the live baseline; a fresh surface (including
cold resume) reads current files instead of replaying old updates. Literal
custom prompts, SSH instruction overrides and the startup tree stay static.
Activation-only sessions keep a stable activation tool even when starting empty.

- `{ kind: 'composed', text?, blocks?, features?, statusLine?, presetName? }`:
  `text` replaces only Bare's intro and style rules (absent keeps the default);
  Term2 builds the rest each time it builds the tool surface. `blocks` can omit
  `environment` (with the sandbox and read-only notes), `projectInstructions`
  and `guidance` (tool list, tool rules, model follow-through). The surface gets
  the choice as `ToolSurfaceOptions.promptSelection`, so reconfiguration keeps
  it. With no text and nothing omitted the prompt equals the inherited one.
  `presetName` is a label.
- `{ kind: 'custom', text, features?, statusLine? }`: literal text that replaces
  the whole assembled prompt. The web client no longer writes it. It is a
  separate kind so that saved chats never gain blocks on top of text that
  already contains them.

`features` (absent means on) control goal context and verification (`goals`),
model-initiated rollover and its reminders (`rollover`), and native memory for
legacy `custom` chats (`memory`). For `composed` chats, `runCode: false` withholds
the source `run_code` bridge without changing shell availability; memory and
skills follow the tool toggles. Compaction and helper-agent instructions are
unchanged. `statusLine: true` adds a numbers-only notice before
each request via the milestone hook, even where rollover is not offered; for
`composed` it also appends `STATUS_LINE_GUIDANCE`.

`DirectSessionCreateOptions.initialToolToggles` carries sparse tool overrides
into `session_started` alongside the instruction choice. The tool graph uses
them before the chat is exposed, including on cold reopen with no configuration
fact. A later configuration can edit individual switches and records the
resulting overrides; omitted switches still use their normal settings and host
policy. A preset label never selects tools.

`DirectSession.acceptedSequence()` reports the current durable log head without
consulting a projection. Observation transports use it for advisory replay bounds;
the reader's last applied sequence, not this head, is its reconnect cursor.

Cache creation counters survive accepted Usage facts, compaction request records,
replay aggregation and final/legacy JSON projection. Usage facts count all input
(including reads and writes); normalized cost/final records split creation into
`cache_creation_tokens`, with `cache_creation_1h_tokens` its TTL subset. UI input
formatting recombines creation once, while total tokens count each token once.
Old facts without optional creation counters remain readable.

## Editing a retained user admission

`command({ commandId, operation: { kind: 'edit_retry', targetId, content } })`
replaces the selected admission's full text/image content and starts a retry from
that retained input boundary, discarding its reply and later conversation history.
It does not undo physical tool or file effects. Targets come from
`rewindTargets()` and expire when the history/configuration revision changes.
The web host supplies `admission: 'idle'`, so a racing turn rejects the edit
instead of being cancelled by it.

This is one keyed native command, not a client-side rewind followed by submit.
The start receipt durably stores the exact edited content before any history
replacement. Reusing its ID with the same request returns the original receipt;
changing the content or target with that ID is a conflict. The accepted replacement
names `editedMessageId`, so both native and public transcript projections update
the existing user's identity rather than hiding the edit behind an old display
observation. `editedTurnId` assigns that message to its new retry for transcript
grouping, so its reply is not rendered as a separate empty-user turn. It is not
`history_replaced.turnId`: replay requires that field to name an already-open
engine turn, whereas this replacement precedes retry admission. Ordinary retry
and compaction retain their existing behavior.

Journal append groups are not transactions across JSONL lines. A crash may retain
only a prefix of start, replacement, turn admission and finish. Reopen marks an
unfinished command `interrupted` and never automatically replays its effect. The
edited intent remains in the start receipt even if the replacement did not survive;
a surviving replacement remains in history even if turn admission did not survive.
Consumers must inspect the receipt and retained history, not interpret interrupted
as permission to allocate another ID and resend.

## Editing a conversation into a new session

The [web editor](../../docs/plans/web-client/conversation-editor.md) uses
`DirectLocalStore.conversationEditor` on the attached logical session. The
[request contract](../shared/contracts/conversation-editor.ts) accepts a
snapshot, one lazy detail read, a set of changes or an outcome lookup.
The store resolves the current workspace, rechecks the caller and writer,
and handles a new commit synchronously while the source is idle. Targets
expire when either the native command revision or the accepted cursor changes.

[EditableHistory](editor/edit-history.ts) matches retained human input to
public messages. It keeps request notices, cancellation notices and attached
skill instructions separate from the text field. A retained personal memory
snapshot stays bound to its user message so a later edit cannot detach it
and the next send can withdraw it when memory is disabled. Retry uses the
same adjacent input context as the parent. A transcript observation
cannot authorize access to a private item with the same ID. Compacted rows
stay in the source transcript. A retained summary can still refer to them.
Protected context can affect the cache boundary without exposing its text.

[Tool pairing](editor/editor-tools.ts) follows retained result IDs and the
corresponding execution IDs in call order. Even identical calls can finish
in reverse order. Removing a result part rebuilds both the structured output
and its fallback string, which can contain a second copy of the image. The
editor refuses ambiguous pairs. Multi-text user inputs and results with
unsupported structured parts have no direct editing controls. If provider
metadata can attach reasoning to another call, the editor keeps the call and
offers removal of supported result parts or the entire turn.

[Publication](editor/edited-fork.ts) writes the current selection and retained
history as ordinary completed turns in a private file under `conv_locks`.
The child inherits the binding, current workspace grant and assistant
instructions. Physical audit, costs, live queues, tasks, goals, approvals and
model response receipts stay on the source. The editor checks idle replay
and exact history before linking the file into the session directory without
overwriting another log. The filesystem must support hard links within that
directory. No model request or tool execution is part of publication.

The child ID derives from the parent ID and request UUID. Its optional
`session_started.editDigest` binds the revision and ordered changes to that
receipt. Repeating a committed request returns the child even after the
parent advances. A different payload under that key conflicts. Commit and
lookup clean up an interrupted private stage under the source writer.
`editedFrom` identifies the immediate source. An ordinary fork drops the
edit receipt. The original log and any external effects remain intact.

## External agent branches

`external/` holds the port an external agent process (Antigravity) implements
and the driver that records its run as an ordinary branch, chosen in
`conversation-background.nested()` when the nested authority has `external`.
Its one new fact, `branch_external_session`, keeps each task's external
session so a continuation after a restart can resume it; the task port's
`externalSessions()` exposes it, and a task the log shows settled before this
process opened it can be continued (the background sink's `settled()`), which
only an external continuation reaches. Interface: `external/README.md`.

## A log changed by another program

`log.ts` writes each log in append mode and only extends bytes it wrote or read.
Before every append it checks (an `fstat` of its descriptor and a `stat` of the
path) that the path still names the file it opened and that the file ends where
its own last write ended. If not, it throws `ConversationLogChangedError` naming
the file, writes nothing, and is dead from then on, so the Session latches as for
any failed append. `openLog` refuses a file that changed between its read and its
open. `FileConversationLog.unwritable()` reports, without writing, why a writer
can no longer extend its file; `DirectSessionStore.unwritable(id)` exposes it for
a live Session, and the host uses it to reopen that Session from disk once
nothing uses it. It also reads back the file's last 64 bytes before appending, so
a rewrite to the same length is refused unless it keeps them; one that changes only
earlier bytes is not detected. `rolling-log.ts` checks `unwritable()` before a
rollover creates the successor.
See [D013](../../docs/plans/daemon/decisions.md).

## Approval review before a request opens

`approval/approval-arbiter.ts` owns automatic approval for root and task
requests. When the app's `approvalReview` port routes a request to review
(the shared table in `approval/approval-route.ts`), the request stays unopened:
nothing is durable, and a process that dies here reopens the turn as
interrupted with the call unanswered. Clients see only the live
`approval_review` transient. The first of review result, a person's answer,
`takeOverReview`, or cancellation wins. A settled review commits
`interaction_opened` (or `task_interaction_opened`) with its `review`; an
approved review commits the policy close in the same step and answers with the
request's one-time grant when it offers one. Only this path records
`automaticApproval: true`; `answer` rejects it from any caller.

The shared table has four policies: `off` uses no automatic reviewer and asks a
person; `auto` reviews then asks; `unattended` reviews then refuses; `always`
bypasses eligible requests without a model call. `shell.showReview` requests
advisory-only review in `off` and controls assessment visibility in human prompts;
it does not grant authority or remove durable review evidence. Saved `advisory`
settings migrate to `off` plus `showReview: true` before validation. Mode changes
preserve `sandbox.enabled`.

The `bypass` route handles requests raised during execution, including scoped
network access and supported ACP shell sandbox escapes. It returns
`{ kind: 'bypassed', approved: true, grant? }`; settlement records the policy
approval and uses the exact scoped grant (`unsandboxed-once` or
`network-allow-once`) when offered. Questions and hard gates do not route to
bypass: `propose_goal` is explicitly human-only. Docker host-control
escapes are rejected before this route. Existing tool
approval checks can also bypass eligible calls before an interaction is needed.

### Unattended refusals

In `shell.autoApproveMode: unattended` the port's route (`ApprovalRoute` in
`approval/approval-route.ts`) is `judge` where `auto` would be `decide`, and
`refuse` for what `auto` would send to a person: hard gates other than a
question, tools the reviewer may not grant, and an outside-sandbox escape unless
`shell.unattendedEscapeReview` is on. An escape is a request offering
`unsandboxed-once` (ACP) or, through the app's `isSandboxEscape`, a shell call
with `sandbox: 'unsandboxed'` while the sandbox is on and not known to be
unavailable (decision 5 hands an unavailable sandbox's escapes to the reviewer): the TUI and headless ask
for those with no grant, and a plain allow runs them outside the sandbox. A question still opens for a person (or the
headless stop marker). The owner asks `ApprovalReviews.refusal(request)` when
`begin` declines, and a review that does not approve goes to `owner.refuse`
instead of `settle` when the generation is unattended at settle time, so a
mode change during the review follows the current mode. A refusal commits
`interaction_opened` (or `task_interaction_opened`) with the review marked
`refused: true` and the policy close `{ kind: 'deny', reason }` in one step; the
wire projection publishes neither as an open request, so no client is asked, and
a reopened session sees the request closed. The reason
(`unattended-refusals.ts`) names the request and why, and asks the model to take
another approach. `UnattendedRefusals` counts per turn and per task; the refusal
that reaches 3 consecutive or 10 total carries `stopAfterApprovalResolution`,
and the turn's `turn_ended` gets `terminalCause: 'approval_refusal_limit'` and a
notice listing every refusal. A nested task includes the list in its completion
report and tracks refusals independently. An
unattended turn declines every run check-in (`budget_closed` stop, source
`system`). Failure to read the route or mode refuses rather than waits, as do a
review that routed but could not start and an approval whose decision the
request does not accept. A nested (run_code) refusal marks its parent execution,
so that parent finishing preserves the streak. An unrelated tool execution that
finishes resets the consecutive count for the turn or task that owns it.

An unattended root turn (not a compaction) also takes a workspace snapshot
through the app's `workspaceSnapshot` port (`WorkspaceSnapshotPort` in
`types.ts`; the implementation is `tools/workspace/workspace-snapshot.ts`, a
shadow git repository per work tree under the sandbox user state root, with the
project's object store as an alternate and its index as the seed). Each capture
and report has a private index. Snapshot operations leave the project intact.
`approval/unattended-snapshot.ts` holds it per turn: the turn's
`prepareRequest` awaits `take()` when the arbiter reports unattended, so the
snapshot precedes the first model request and therefore every tool call, and is
taken at most once. `take` never rejects: an SSH workspace, the size bound, a
deadline or a git failure is `{ kind: 'none', reason }`. At settlement the turn
owner appends `describe(snapshot)` (bounded and synchronous) to the
`turn_ended` notice, after the refusal list. Headless plain output writes a
completed turn's notice to stderr.

## Background notices across reopen

A background notice (a child's or shell job's completion, a "moved to
background" or stop notice, a check-in, a question, a shell watch firing) is two
facts: `background_notice_enqueued`, then `background_notices_delivered`, which
either owns a silent turn whose input is the notice text or, with `injected`,
puts that text into a running turn at a request boundary (or, on reopen, ahead
of the turn about to start; see below). Replay places the message in history at
that position, like any other input.

**A resumed session replays history as the live session sent it.** Reopen once
rewrote it in three ways (legacy reload parity), each of which changed the
request prefix against the live session's, a prompt-cache miss from the first
changed message on:

- every notice message and `[Mode Notice]` reminder from an earlier process was
  dropped (and with them a finished child's findings);
- a tool call's `rawArguments` were re-serialized as compact JSON;
- a user message's request-notice decoration (`requestNotice` on its
  `turn_started`) applied only to turns of the current process.

None of that remains: `replay-fold.ts` returns items as recorded, and
`conversation-notice.ts` re-applies the recorded decoration of an earlier
process's turn when that turn ran in the mode the session is in now (a notice
for a mode that is no longer on, such as a dropped profile reopened as Bare, is
not resent; `dropped-profile-restart.blackbox.ts` holds that). A call logged
without `rawArguments` (older logs) still renders from its parsed input, as
before. Headless to headless, the resumed request's prefix is byte-identical to
the live session's last request, system prompt included. What can still differ:
a resume in the other mode (TUI to headless or back) sends the other mode's
system prompt; a changed model, mode, profile, tool set or settings changes the
request as it would in a live session; compaction and rollover replace history
by design; and a pending notice (below) or recovery notice is new content, not
a difference from the live session.

Replayed notices are not bounded or truncated. Only compaction bounds them: a
session with many background completions carries them on resume exactly as the
live session did (measured at roughly 800 tokens per 2.5 KB result).

What reopen adds, all through the log:

- **Pending notices.** A notice enqueued but not delivered when the process
  died stays pending. Interactive launch enables automatic delivery in Session,
  which can admit a silent turn before the next human input. The scheduler wakes
  on accepted notices and after foreground/queue dispatch becomes idle; it does
  not depend on a projection, an attached reader, or client retries. It never
  jumps a pending or paused queue. A headless
  run has no such moment, so the first human turn of a resumed session delivers
  the notices enqueued before the reopen (`journal.reopenedAt`) *ahead of* its
  user message (`ConversationBackground.deliverReopened`, committed before the
  turn's admission, replayed as an `injected` delivery with no open turn). The
  new instruction therefore stays the last thing the model reads, and the
  notice costs no extra request. Notices of the live process are still drained
  after the turn, or injected at a request boundary in an interactive app.
- **Lost background tasks.** `recover()` already closed a task the process lost
  as `interrupted` / `outcome_unobserved`. It now enqueues a completion notice
  (`recoverDirectBackgroundNotices`). For a subagent it says the run was
  interrupted when the session ended, its outcome was not observed, no result is
  available and it should be started again if still needed; it omits the
  completion boilerplate that tells the model to assess an inlined result. A
  lost shell job is reported the same way. A foreground task is its parent's tool
  result and gets no notice, as live.

A log cut between `background_notices_delivered` and its silent `turn_started`
makes replay fail (`background notice delivery has no silent turn`). The two are
one buffer in one write, so only a torn write across lines (power loss, a full
disk) could split them; the writer does not.
