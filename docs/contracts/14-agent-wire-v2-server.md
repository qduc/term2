# Contract 14 — agent-wire v2 server transport

The root and browser/BFF pin `@qduc/agent-wire` 0.2.4 from npm.
`AGENT_WIRE_V2_RUNTIME_AVAILABLE` in [server-wire-v2.ts](../../src/host/server-wire-v2.ts)
enables explicit v2 hydration, events and configuration mutations.

Task descriptors preserve `pendingQuestion`, native tool tracking and the last
activity observation. These fields are validated by the shared package, not
removed or relabeled to fit a parser. Wire 0.2.2 accepted question names but
rejected the tracking carried by real child tool execution; 0.2.3 fixes that
boundary. 0.2.4 adds a live `text_delta` for hosts that do not journal deltas (ChatForge); Term2 is unaffected and
keeps sending accepted `text_delta`. See [wire package ownership](../reference/release-agent-wire.md).

## Access and compatibility

The HTTP host handles transport and access for the native Session.
`createDirectServerHost` in [server.ts](../../src/host/server.ts) is used by both
launch paths. With a [daemon listener lease](15-daemon-session-ownership.md), it
adapts the daemon’s host. Session owns conversation writes, turn admission and
`clientRequestId` replay.

`ASSERTION_PURPOSES` in [server-contracts.ts](../../src/host/server-contracts.ts)
names the assertion vocabulary. `matchPrivateRoute` in
[server-routes.ts](../../src/host/server-routes.ts) binds those purposes to HTTP
methods and paths. The existing RS256 assertion validation, issuer,
audience, expiry, one-use replay ledger, route purpose/session binding, local-owner
checks, native session ownership, canonical workspace admission and read/write
posture remain authorities. Pairing registers the BFF key, not a browser key.
Concurrent first-page requests may share a registration attempt; after a competing
registration, the BFF retries authentication once with a fresh assertion. A retry
never bypasses signature validation or invents a command/admission key.

The compatibility aliases are `POST /` for creation and both GET/POST
`/private/agent/v1/workspaces`. The private session-read route is **POST**
`/private/agent/v1/sessions/:sessionId`, including v2 hydration. The browser's
public GET is translated to that POST by the BFF.

Clients explicitly select the stream format. Configuration mutations
carry the caller’s request key and revision. A result can be pending.

Unqualified events refuse with HTTP 400 `protocol_upgrade_required`,
`retryable:false`, and `details.requiredFormat:'agent-wire-v2'`, after assertion
and route binding checks but before connecting to the Session. This refusal
reveals no session existence or owner. An unkeyed configuration mutation refuses
with the same code after the normal connection/ownership check, before dispatch,
and names `clientRequestId` and `expectedRevision`. Empty `{}` configuration
discovery remains separate. The BFF supplies fixed actionable messages instead
of forwarding arbitrary upstream diagnostics.

## Same-root access conflict

An owner selecting an already-granted root with different access receives the
existing HTTP 403 `workspace_forbidden`, nonretryable, with the existing access
and guidance. Selecting the same access reuses the grant. Ownership is
checked before disclosing access; other-owner and other grant failures retain
their generic errors. The BFF accepts only the `read`/`read_write` access and
`persisted`/`static`/`memory` storage enums and constructs its own message, rather
than forwarding upstream text or paths. The folder selector's existing error
alert displays that message. Write-policy and filesystem checks still precede
the conflict check; a denied write request can therefore retain its generic 403.

### Changing or removing a grant

A persisted or in-memory dynamic grant is changed in place with
`PUT /private/agent/v1/workspaces/:workspaceId/access` or removed with
`DELETE /private/agent/v1/workspaces/:workspaceId`; the web folder picker's
saved-folder menu calls them. After committing an edit,
`serverWorkspaceAdministration` in [workspace-authority.ts](../../src/app/host-config/workspace-authority.ts)
asks the host to close live sessions at that root. An uncommitted edit leaves
the grant in place. [The saved-folder record](13-gateway-web-wire.md#saved-folder-edits-workspace-grants)
explains the original status codes and recovery decisions.

Existing direct sessions record the grant's workspace ID in their
`session_started` binding and its access in `workspaceIdentity`. After an
access change, an older session reopens with the narrower of that access and
the current grant (`bindDirectSessionAccess.resolveStoredRoot` in
`session-access.ts`; the session store refuses anything wider than the
recorded access). A removal stops them for good: re-granting the same root issues a new ID that
does not reauthorize them. Their logs remain on disk.

Startup-supplied `staticGrants` are not in the grant file and both routes refuse
them (`409 workspace_grant_static`); consult the embedding operator's startup
configuration instead. The direct `launchServe` composition supplies no static
grants. An embedded authority without `stateDirectory` has only in-memory
dynamic grants; restarting clears those, not any static inputs.

## Model catalog refresh scope

`GET /private/agent/v1/models` accepts `refresh=1` for a fresh catalog and optional `provider=<id>` to refresh only that provider. The selected provider is refreshed; every other provider is read only from its last-known memory/disk cache and is never fetched. A cold non-target cache contributes no models. Ordinary catalog loads and `refresh=1` without `provider` retain their existing behavior. An empty provider value is rejected as an invalid request. The browser's `GET /term2/models` forwards the same scope through its BFF route.

## Assistant-instruction preview and session selection

`POST /private/agent/v1/workspaces/:workspaceId/assistant-instructions/preview`
uses assertion purpose `assistant_instructions_preview`, bound to that workspace
and no session. Its body contains a validated model selection, optional tool
toggles and an optional `assistantInstructions` value; it never accepts a
workspace path. The gateway resolves the current grant before invoking the app's
read-only prompt composer, which creates no session and dispatches no model
request. It returns `instructions` (the system prompt those choices produce) and
`defaultText` (what the instructions editor starts from).

`POST /private/agent/v1/sessions` accepts the optional tagged
`assistantInstructions` value alongside `workspaceId`. The BFF and gateway both
validate it; omission is interpreted as `{ kind: 'inherited' }` for older
clients. New roots persist the value in `session_started`. The kinds and their
prompt behaviour are described in `src/session/README.md`. A Term2 build that
does not know `composed` cannot open a log that carries it. The `composed`
feature flag `runCode` is optional; a client sending it requires a gateway
that recognizes it, because both validators reject unknown feature keys.

For the Assistant workspace `desk`, `freshDesk: true` requests a separate
conversation on first send. Omitting it preserves the shared resume behavior.
The flag selects a conversation only and is never saved as a session setting.

Creation also accepts `initialToolToggles`, a sparse map of known tool-group
keys to booleans. The gateway persists these overrides in the same start fact
as the instructions, before the chat can be listed or sent to. This does not
change workspace authority or shell approvals. Model, effort, and approval mode
still use the separate configuration path.

The configuration read (`POST .../sessions/:id/config` with an empty body) also
returns `assistantInstructions` and `systemPrompt` (the prompt the next
request starts from, without goal text or per-message notices). Reads with
`include=defaultInstructionText` also return `defaultInstructionText` when the
chat inherits the installed profile's instruction text and that text is available.
Without the selector the response shape is unchanged for strict clients. A
started chat can read these while it runs; no draft preview or configuration
update is needed. The selector does not affect mutations or their receipts.

No choice changes filesystem authority, approval policy or helper-agent
instructions. Provider request bodies and prompt text are not added to
production logs.

## Negotiation

V2 SSE, hydration and configuration use `?format=agent-wire-v2`. An optional
`x-term2-event-format` header must agree with query negotiation. In SSE, this
header also accepts `direct-wire-v2`, `agent-view-v1` and `agent-detail-v1`.
The [remote browser formats](16-remote-agent.md#http-interface) use the same
session assertion and workspace grant. Each attachment starts fresh, without
a replay cursor.
SSE/configuration reject unknown or conflicting formats. `format=direct` remains
the explicit native snapshot/live transport; it is not a browser fallback.
`format=direct-wire-v2` (SSE only) sends native `WireEvent`s unchanged, one
`accepted`/`live`/`snapshot` frame per Session publication, for clients that fold
with the shared fold (`src/protocol/fold/`). The local web transcript uses this stream
(`openDirectEvents` in [term2.ts](../../web-client/lib/api/term2.ts)).
`directWireV2EventStream` in [server-sse.ts](../../src/host/server-sse.ts)
defines its envelope and ordering. In this format, an observation failure sends
the [Client API `session.resync_required` payload](../plans/daemon/spec/client-api.md#62-session-stream-frames)
as a terminal SSE event after the already accepted prefix, with no SSE ID.
The browser reconnects from its last fully folded batch, not the log head
advertised by the control event. Older browser consumers stop with a reload
prompt rather than interpreting the control event as a transcript publication.
Unqualified events are refused, rather than automatically upgraded to v2.
Older gated server builds refuse explicit v2 requests with `503 agent_wire_v2_unavailable`; use matching server and browser builds.

## Atomic events and reconnect

This section describes `agent-wire-v2` events.

An accepted frame is `event: accepted`, with exactly one real accepted FactLine
boundary: `{schemaVersion:2,kind:'accepted',sessionId,seq,occurredAt,changes}`.
Its SSE `id` is that seq. The ordered changes form one atomic batch; an empty
batch is legal and sequences may be sparse. Consumers checkpoint only after the
whole batch succeeds, ignore duplicate accepted batches, and never manufacture
per-change IDs, timestamps, missing history or contiguous sequences.

Input messages from native `turn_started` and queue steering are `message`
changes in their original accepted batch. They keep actual message IDs, content
and turn ownership; message IDs are not replaced with turn IDs. Accepted final
messages keep draft-replacement correlation. Tool calls, starts, results, task
metadata and branch identity preserve native evidence; an unmatched result does
not create an invented tool name, start or turn.

Live frames are `event: live`, have no SSE id, seq or timestamp, and never advance
a checkpoint. They contain only the pinned live vocabulary, including transient
`error`/`turn_failed`. A transient failure settles visible activity without
claiming an accepted terminal. Raw reasoning/progress may be unavailable after
reconnect; accepted summaries/final results remain authority.

V2 SSE has no snapshot frame. The transport flushes headers and an immediate SSE
comment so the BFF/browser can connect to an idle session without waiting for the
next event or heartbeat. Comments carry no cursor or history. Only blank-line
terminated SSE frames dispatch; EOF does not complete a truncated batch.

If the session observation fails, the server can drop the response without a
`session.resync_required` frame or a new cursor. Treat that interruption like
a network drop, not as turn or session completion.

Reconnect to the same session with `format=agent-wire-v2` and send the last
fully applied accepted SSE ID in `Last-Event-ID` (or `?after=<seq>`). If there is
no usable cursor, obtain a fresh hydration cut instead. Native capture supplies
the tail `(fromSeq,toSeq]`, synchronized transient state and then live updates,
in that order; no current snapshot is prepended to the tail. A full socket
buffer makes the stream wait for drain rather than disconnect; a subscriber whose
frame writes stay backpressured for 10 s in total (stopped, or reading slower
than the Session emits) is detached. Disconnect and that detach release only the
subscriber attachment, not the Session. If replay is unavailable (`503 replay_unavailable`
or `410 cursor_compacted`), replace the local view with a [fresh hydration cut](#hydration)
before resubscribing; do not silently fall back to a live-only stream.

## Hydration

Private **POST** `/private/agent/v1/sessions/:id?format=agent-wire-v2` with `{}`
returns `{schemaVersion:2,kind:'snapshot',sessionId,seq,snapshot,interaction,
earliestReplayableSequence}`. It is a current accepted projection, not a replay
event, and has no fabricated occurrence timestamp. Snapshot/envelope cursors
must match. The pending InteractionDTO resolver uses the same snapshot cut.
Open SSE with `after=seq` after installing this snapshot once.

Optional `branches` are native read models at the enclosing root cut. `[]` means
no accepted branches; absence means capability unavailable. Each entry retains
its actual branch/task/turn identity and ancestry, accepted transcript/tool
order, pending interactions/budgets, results and selected request receipts.
`acceptedSeq` is observation provenance, not another reconnect cursor. Branch
`queue:null` means unavailable; the root queue is never copied into it. A
result-only timeline slot remains exact evidence without a guessed tool card.

## Cost evidence

Native aggregate `cost` and physical request receipts are separate contracts.
An aggregate `cost` event is an absolute `{totalUsd,currency:'USD'}` observation,
never an increment. Current native hydration can report `cost:null`; this means
unavailable, not zero. The server/browser must not reconstruct a session bill
from partial usage, task metadata, compaction estimates or selected receipts.

`request_cost_recorded` keeps the complete native request record and real
turn/root/parent ownership. Root receipt state upserts by physical `requestId`;
a correction replaces the earlier record, and duplicate delivery is not another
charge. Branch receipts select the same root charges and are never added again.
The browser's separately labeled known receipt subtotal describes only supplied
receipts, with exact/estimated/partial/unavailable pricing and unknown historical
coverage. It is never added to a native aggregate or presented as a complete bill.

## Interactions and configuration

`host/server-session.ts` dispatches session routes; `host/server-commands.ts`
owns keyed command/configuration admission and native receipt presentation.
Configuration negotiation and its private ingress guards live with that adapter,
so discovery, prepared mutation identity and receipt handling stay together.

**Image bytes at the browser edge.** A `direct-wire-v2` stream opened with
`images=ref` (valid only with that format, like `taskText=delta`) never carries
image data. `host/server-images.ts` rewrites every inline image part in each
frame to `{ type: 'image', mediaType, data: '', ref }`, where `ref` is the first
32 hex characters of the SHA-256 of the base64 text. The bytes are served once
by `GET /private/agent/v1/sessions/:id/images/:ref` (purpose `session_image`),
which finds the image by hashing those in the session's current snapshot, so a
ref survives reconnects and gateway restarts without a server-side store. Only
this subscriber's encoding changes: the core wire, the TUI and the session log
keep inline images. Without the option the stream is unchanged. Reason: an
image sits in the snapshot four times (messages, turn results, both submission
bodies), so four 5 MiB images made a 111 MB snapshot and hundreds of MB per
send.

Native interaction IDs may contain colons, e.g. `turn-7:question:1`. Projection,
BFF requests, native routes and browser response validation accept
`[A-Za-z0-9_:-]{1,256}` for these IDs. Session IDs retain their narrower validation.
Approval and rejection must travel through the native resolver. A settled abort
retains `abortStatus:'terminal_accepted'`; this is evidence of accepted terminal
state, not inferred physical cleanup.

Configuration mutations retain the caller's original `clientRequestId` and
`expectedRevision`, optional idle admission, and selection patch. Responses are
`{schemaVersion:2,sessionId,result:<native configure result>}`, including pending,
finished, rejected/interrupted and non-receipt outcomes. Pending means no installed
outcome yet. Same-key lookup preserves the original receipt/revision and replayed
provenance. Native failure results can arrive on non-2xx HTTP; the BFF preserves
the versioned result while applying safe diagnostic redaction. Neither BFF nor
browser re-keys, rebases or automatically retries an old patch.

Current-state discovery is a separate empty `{}` request and cannot stand in for
a mutation's original outcome. The browser offers Standard/Bare/Lite; retained
aliases resolve to Bare. A captured `pair` label can be displayed without offering
it as a new selection. Removed Plan/Mentor/Orchestrator profiles are not offered.
Native command/replay error codes retain their HTTP status through the BFF with
fixed safe text, instead of being masked as generic gateway failures.

## Conversation editor

The web client posts to `/api/agent/sessions/:id/conversation-editor`. Its
gateway signs `session_conversation_editor` with the resolved workspace and
session IDs for `POST /private/agent/v1/sessions/:id/conversation-editor`.
Both HTTP boundaries accept at most 1 MiB and check the
[request vocabulary](../../src/shared/contracts/conversation-editor.ts).
The host checks the live grant for every operation, including details, and
applies the same write authorization as other session changes to commits.

- `snapshot` returns visible turns and opaque targets bound to a revision.
  Order fields describe model order, including the last protected item
  (`protectedThrough`) where needed for cache feedback. A tool can carry
  `removalBlocked` when its call must stay paired with provider metadata.
  `detail` takes that revision and a target ID to fetch one visible body.
- `commit` takes the revision, a UUID `clientRequestId`, and changes.
  `lookup` uses that UUID to recover the resulting child ID after a lost
  response. Publication refreshes the session list without starting a turn.
- HTTP failures cover access, transport and invalid request shapes. Authorized
  editor responses distinguish stale, busy, conflict, invalid and unavailable
  outcomes from a committed child, a missing operation and successful reads.
  The browser validates that the response matches the requested operation.

Session configuration discovery may include `editedFrom`, the immediate parent
session ID, when the caller can access that parent. Existing message editing
continues to use `edit-retry` and starts a new turn.

## Deleting a chat from web history

The web client posts an empty JSON object to `/api/agent/sessions/:sessionId/delete`.
The gateway signs a `session_delete` assertion bound to the workspace and logical
conversation. Connect allows the same empty request. The host requires a visible
session and write access. Running work, pending interactions, background tasks
and queued input block deletion with HTTP 409.

Success returns `{ sessionId, deleted: true }`. Each serve state directory keeps
its own `web-history-deleted` markers. Web listings exclude those IDs before
pagination. Subscribers receive `session.list.remove` with reason `deleted`.
Subsequent web reads and writes for those IDs return 404. The terminal retains
the original log. This operation does not erase data or revoke workspace access.

## Storage and operator setup

The direct HTTP launcher uses its own state directory and preserves old gateway
and conversation data. The daemon listener also has HTTP state, separate from
the native sessions owned by the daemon. See the
[web gateway setup](../../website/src/content/docs/remote/web-gateway.md) for the
operator topology and [wire package ownership](../reference/release-agent-wire.md) for
updating the pinned version.
