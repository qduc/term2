# Remote access to a personal agent

The unit of work is a task in an existing Term2 conversation. The workstation
admits the request and owns the result. A person on a phone needs to know
whether it is safe to leave, when a decision is needed and how the work ended.
They can return to the same conversation in the TUI.

## Interaction model

| Moment | What crosses the connection | What the person can do |
| --- | --- | --- |
| Open a computer | Granted workspaces and recent chat titles with activity | Pick the right chat or start a draft |
| Send | Prompt, selected execution preferences and an admission receipt | Leave once the workstation accepts it |
| Working | Start time, sampled counts and current activity | Check progress, inspect a step or stop the foreground turn |
| Needs input | The pending decision, its revision and the choices the host offers | Review the actual request and respond once |
| Return | Current state, outstanding decision and a bounded window of prompts and results | Continue from any authorized browser |
| Finished, stopped or interrupted | The recorded outcome and any final answer | Inspect the work, read longer results and send a follow-up |

Keep the composer, chat list and decision panel in their familiar positions.
Put a quiet activity disclosure next to the work it explains. On a phone the
decision and its consequences take precedence over activity. The person can
read a selected detail and return without changing the open conversation.
Mark abbreviated content. An incomplete approval must never look actionable.

## Ownership and delivery

- **Workstation.** The [daemon and session](15-daemon-session-ownership.md)
  own execution, grants, credentials, the queue, decisions, files, tool output
  and accepted history. The gateway reads the existing projection. It creates
  no second task database. A disconnected viewer releases its attachment.
  Pending decisions wait for a person. The host must stay awake and running.
- **Browser.** Hold a replaceable view, draft and pending sends. Identify the
  computer, workspace and logical session separately. A draft creates a
  session on first send. Reuse a submission ID for the identical uncertain
  send. Check admission before offering a retry. A lost creation response is
  different from a lost admission. Reopening an existing chat issues no write.
- **Connect.** Authenticate the account and paired machine, route encrypted
  requests and enforce transport limits. The service needs connection metadata
  and can observe timing and size. It has no work queue or replay copy of
  the conversation. The served browser application and both endpoints must
  be trusted. Encryption does not protect a compromised client.

An attachment takes a fresh cut of the session. Stream changes while it is
open. Replace observation state on reconnect, including an empty set of
pending requests. An observation sequence is evidence of a cut, never a
receipt for a write. Check the current turn ID on Stop and preserve queued
messages. If Stop arrives too late, tell the person and leave any newer
turn running. If the receipt is lost, read current state before another
explicit Stop. A failed refresh must show the error and a way to reload.
Check the interaction identity, revision and offered decision
on every answer. Refresh an uncertain or stale decision. Never resend it
automatically. A daemon restart can interrupt a turn. Display the recorded
interruption and discard obsolete actions. Idle alone cannot prove success.

## Delivery choice

Use a separately negotiated `agent-view-v1` on the existing authorized
session event stream. Derive it on the workstation **before** bridge
serialization. Send the visible conversation and decisions when they change.
Sample tool activity separately. Read individual details by explicit action.
Keep tool arguments, bodies, scratch paths, reasoning, provider traces, image
bytes and background transcripts out of the default activity feed. A command
requiring approval is a deliberate disclosure to its decision maker. User
prompts and public messages can themselves quote files or output.

Assistant opens the most recently updated desk chat by default. Explicit
**New chat** starts a local draft. Its first send adds `freshDesk: true` to
session creation for the `desk` workspace. This asks the workstation to
create a distinct chat without a handoff or changes to earlier chats.
An unsupported request must fail and keep the draft. Never retry the
creation without the flag, which could append the message to the old chat.

Publish accepted Assistant `tell_user` messages and host acknowledgements immediately, retaining the same
row on settlement and reconnect. Never infer delivery from tool inputs or draft
text. Ordinary model messages and older unmarked history remain final-only.

The sidebar observes changes a person can act on. It does not need every
change of log position. Keep authorization changes, removals and liveness
signals. Leave the local browser, TUI and native cursor replay contracts
intact. An incompatible host must reject the new format. Never recover by
silently opening a full transcript.

Personal servers advertise `x-term2-agent-view: 1` on their authenticated
Connect WebSocket handshake, including when the owner requires direct
connections. This lets Connect select the matching browser build before
the chat opens. The header describes the host's supported format and grants
no access. Older hosts can keep using their existing browser build.

This design uses the existing outbound Connect path and end-to-end
encryption. With encrypted WebSocket routing enabled, the benchmark must
work with **zero** successful direct connections. A direct path may reduce
cost. Retain the direct-only choice, grant checks and relay limits. A host
that forbids relaying still requires a direct path. A network that denies
all supported outbound transports cannot reach the service.

For accounts that allow encrypted WebSocket routing, give each preferred
path a short head start. A blocked path must not make someone wait for
every negotiation timeout before a decision appears. Only the first
authenticated connection receives the browser's requests. Cancel the
other negotiations. Slow networks may consume a fallback start even if
a direct connection wins. Keep fallback admission and byte limits in
force. Direct-only machines never start another path.

| Alternative | Consequence for this task |
| --- | --- |
| Direct connectivity as a prerequisite | A restrictive network can prevent a time-sensitive approval |
| Mirror the local transcript, then compress it | The service still pays for unrelated work and reconnection history |
| Run or queue work in the cloud | Adds another authority for grants, secrets, cancellation and recovery |
| Project task state at the source | Work continues locally, and a returning browser can skip missed tool output |

## HTTP interface

The [browser gateway](14-agent-wire-v2-server.md) signs the existing
`events_connect` request to the owner's local gateway. A reference selects
data **inside** that authorization. Possessing a reference grants nothing.
The response is SSE. Its `x-term2-event-format` must match the request and
`x-term2-replay` is `unavailable`. The browser refuses an unexpected format.
Cursor parameters, `Last-Event-ID` and the native history, task and image
options are invalid for either remote format.

| Browser request | Result |
| --- | --- |
| `GET /api/agent/sessions/events?limit=20&view=agent` | A signed list subscription. Skip changes to just the timestamp or sequence, and task-count churn during a running turn. Keep meaningful changes, removals and heartbeats. |
| `GET /api/agent/sessions/:id/events?format=agent-view-v1` | One self-contained snapshot followed by sparse section replacements. Start from a new snapshot after a disconnect. |
| `GET /api/agent/sessions/:id/events?format=agent-detail-v1&ref=<ref>&offset=0` | One selected page followed by EOF. A missing or withdrawn selection gives `detail: null`. |

[Frame types](../../src/shared/contracts/remote-agent.ts) define the sections.
Each view names its logical session and the observed sequence. Only the first
frame must include every section. Omission on an update preserves the previous
section. A null decision explicitly clears it. Processing a conversation
update keeps exactly the IDs in `order`, joining changed rows by ID. Forget
rows that leave the window. A fresh attachment cannot refer to previous rows.
The workstation samples activity at three-second intervals when events arrive.
Turn boundaries, work admission, decisions and history changes bypass the timer.
No tool polling runs while the browser is away.

| Section | Selection |
| --- | --- |
| Conversation | At most eight recent turns and 24 visible messages in the current segment. Up to 4 KiB per prompt and 64 KiB per public assistant message within 96 KiB of UTF-8 text, newest first for space allocation. An earlier-history notice and individual detail links mark omissions. |
| State | Model, active turn, timing, status, the latest 16 admission receipts, first eight queued previews of up to 256 characters, recent outcomes and sanitized errors. Token counts travel separately. |
| Activity | Foreground tool counts and current tool, active background work, pending decision count and a reference to the steps. Completed answers keep a step reference for later inspection. |
| Decision | One answerable HTTP interaction, at most 24 KiB serialized. Check the complete approval arguments and all question prompts, options and descriptions. If no pending request can be represented safely, direct the person to the workstation. |

The sizes above bound selected content, distinct from JSON, framing and
encryption overhead. A settled turn's audit record survives a rewind. Only
an answer still present in the visible transcript can be sent or expanded.
Explicit reads take an opaque 32-character lowercase hex reference. For a
tool list they return up to 20 names, short descriptions and statuses. For
a selected message or tool they return up to 8 KiB of UTF-8 text. Pass
`next` back as the next offset without arithmetic. Tool detail is public
input and output from the session, which may already be abbreviated. It
never opens an arbitrary file or follows a path to a saved artifact.

Edits, rewinds and full local history remain workstation operations. The
phone can send a new message, stop a running turn, answer an offered request
and inspect selected details. A first remote send waits for a readable
view. The answer can appear before the send receipt arrives. While the
receipt is pending, keep the next draft editable and disable new sends
from that attachment. A fresh attachment that sees the accepted request
can continue immediately. A delayed receipt cannot clear newer text,
attachments or a different skill selected for the next message.

If delivery is uncertain, switching chats and returning in the same
page preserves the message and its request ID. Retrying checks for admission
and uses the same ID. Returning it to the composer makes it editable and a
future send is a new request. A steer for an ended turn cannot be retried
against a different turn. After reloading or closing a page with an uncertain
send, check the conversation before issuing new work. There is no persistent
offline outbox.

## Capacity and acceptance

Use **256 KiB** of bidirectional encrypted application traffic as a first
engineering budget for the whole reference journey over a relay. Count the
three browser attachments, including their initial application reads. Count
explicit detail reads separately. This is a test budget for a short prompt,
one ordinary approval and a short result. It is neither a billing quota nor
a cap on user-authored answers.

At ten such tasks per day for 30 days this allows 75 MiB per active user,
about 732 GiB for 10,000 active users. Each payload byte forwarded once
counts once for relay egress and once for ingress. Add account and static UI
delivery, signaling, connection overhead, idle traffic, optional details,
retries, storage and peak concurrent connections separately. Multiply by the
operator's actual unit prices. Before broad rollout measure idle workstation
cost, active connection time, task traffic percentiles and peak capacity.
A synthetic task cannot establish production margins.

The acceptance run uses a stock browser and a disposable workstation agent.
Read 200 files with 100 tools producing 50,000,000 bytes of output over 30
minutes. Close the browser, return twice, handle an approval and review the
result. Verify continued execution while away, a single gated effect and
the local output. Inspect decoded responses at the receiving endpoint with
synthetic markers as well as encrypted byte counts. A ciphertext search
alone cannot establish what the browser was sent. Exercise interruption,
denial, stale decisions and explicit inspection separately.
