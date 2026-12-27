Status: in progress. The [web conversation editor](conversation-editor.md) is implemented pending review and merge.

# Implement the conversation editor

## Resume here

The [editor](../../../web-client/components/term2/editor/ConversationMenu.tsx) uses the [private HTTP contract](../../contracts/14-agent-wire-v2-server.md#conversation-editor) and [edited fork](../../../src/session/editor/edited-fork.ts). Review the [persistence](../../../tests/session/conversation-editor.integration.test.ts), [gateway](../../../tests/host/gateway/serve.integration.test.ts) and [browser](../../../tests/web-client/browser/conversation-editor.flow.ts) journeys alongside the changes. Record the merge commit here when shipped.

Start with a persisted fork that can survive reopen and send the correct next request. Then build the editor around that capability. A convincing transcript alone would miss the original failure.

## Existing boundaries

- [Session editing](../../../src/session/README.md) uses keyed `edit_retry` to replace an admission and start another turn. [SessionEdits](../../../web-client/lib/term2/shell/session-edits.ts) handles browser recovery for that intent. Keep this path separate. Calling it would discard the replies the editor must preserve.
- [Display observations](../../../src/session/transcript.md) can diverge from provider replay. A visible block may be absent from active history after compaction. A display-only edit could leave an image in the next request.
- [DirectHistoryFact](../../../src/session/facts.ts) currently describes retry, rewind and compaction. The [session projection](../../../src/session/state.ts) and [wire fold](../../../src/protocol/fold/lifecycle.ts) prune tools from superseded turns. A retained turn ID alone cannot tell which of several tools was removed.
- [forkDirectConversation](../../../src/session/fork.ts) copies accepted facts, including queue and task state, and records `forkedFrom`. Reuse its authority and lineage rules. Publishing an ordinary fork and patching it later could expose a recoverable, unedited child.

## Delivery sequence

Each step has an observable exit condition. Keep the web entry point unavailable until the complete flow works.

### 1. Define editable history and prove the mapping

Build a disposable session with two calls in one turn, interleaved results, a text-plus-image result, and a later reply that refers to it. Include variants after retry, compaction and log rotation. Inspect provider replay, native and wire timelines and the web grouping. Find the stable identity of each admission, call, result and content part. Include repeated identical images and parallel calls.

Have the session owner derive an authorized, revision-bound view from existing replay and projection. Group by actual admission and ownership, including continuations. Use opaque targets scoped to that snapshot. Expose only permitted display data and stable references for lazy details. Never serialize hidden prompts, private reasoning, credentials or raw log envelopes to the browser. Distinguish editable content, read-only historical display and protected context.

**Exit** — the fixture can target exactly one image or one parallel interaction. Ambiguous, hidden and summary-only content has no unsafe edit target. Document the mapping and any unsupported history shapes before choosing the persistence representation.

### 2. Resolve edits and validate the resulting history

Define a small request vocabulary for replacing user text, dropping turns, dropping interactions and removing content parts. A range expands to turn IDs. The browser submits final changes against the source revision, never a replacement transcript. Keep offsets and provider-specific structures out of the public API.

Derive preview membership and counts from session-defined groups. Resolve targets again server-side. Normalize overlapping removals, preserve ordering and unrelated parts, remove empty wrappers where legal, and preserve call/result IDs and error status on placeholder results. Reject unknown targets, conflicting edits, invalid roles, unmatched calls or results, and unsupported provider constraints with actionable locations. Check provider-specific continuation metadata and signed or opaque blocks before permitting edits. Preserve protected instructions separately from user-editable text.

Derive the cache boundary from the first changed active content part and retained suffix. Recompute from the net changes after every operation. Use the same rule for placeholders. Provide affected counts when precise token data is unavailable. Keep cache feedback separate from validation.

**Exit** — compare exact resulting item sequences and visible groups on the fixture. Removing one interaction leaves its sibling intact. A forged cross-session ID cannot change history. Undoing a middle removal while retaining a tail deletion clears the warning.

### 3. Persist a complete edited child

Prefer a new child initialized with validated retained history and corresponding display records. Preserve immediate parent identity, workspace grant, binding and applicable configuration. Leave physical audit and accounting on the source. Avoid copying removed payloads, live goals, queued work, approval grants, pending tasks or provider response IDs into an executable child. Reuse existing replay and projection boundaries. If a new fact is needed, specify its schema, version compatibility, recovery and both folds together. Do not disguise it as retry or compaction.

Serialize commit with the authoritative session owner. For a fresh operation recheck workspace access, binding, revision and idle status under ownership. Cover an already attached source without acquiring a competing writer lock. Stage out of discovery, replay and validate, then publish a complete idle child. Make the operation ID and request identity recoverable with the child. On retry after reauthorization, return that child for the same request even if the source has advanced. Reject key reuse with different edits. Recover incomplete staging safely.

**Exit** — interrupt before publication and after publication before acknowledgement. Restart and retry. At most one complete child is discoverable. Source bytes stay unchanged by editing. Reopen both sessions, check projections, then capture a loopback provider request after an explicit send. No stale image, old response chain, restored tool row or automatic work survives. Test that subsequent rewind or retry cannot resurrect discarded content.

### 4. Expose the operation through the web host

Carry snapshot, scoped detail reads, commit and outcome lookup through application ownership, remote daemon and web host. Follow [server routing](../../../src/host/server-routes.ts), [session handling](../../../src/host/server-session.ts) and the [web API client](../../../web-client/lib/api/term2.ts). Keep filesystem access in the session layer. Enforce authorization and request limits on every route, including attachment reads. Cover idle races, unsupported versions, stale snapshots, conflicts and typed validation errors. If shared wire changes are required, follow the [agent-wire release process](../../reference/release-agent-wire.md) before consuming them here.

**Exit** — exercise direct and daemon-backed gateway flows with a second client starting work or changing history during editing. Neither source nor active work is disturbed. A lost response can be reconciled by ID without persisting the entire draft in browser storage.

### 5. Build the web editing workspace

Use the existing chat menu, web tokens, disclosure controls and attachment rendering. Separate the in-memory draft and its undo stack from chat state, selection and expansion. Keep only pending commit recovery identifiers across reload. Implement the screenshot journey first, then range selection, nested restore, user text editing, cache feedback and recovery. Preserve the composer draft and anchor scroll by turn identity. Make commit the sole primary action. Keep focus visible, provide keyboard range selection and announce affected counts without relying on color.

**Exit** — inspect the running app at narrow and wide widths, both themes and reduced motion. Exercise mouse, keyboard and touch. Check long results, collapsed parents, offscreen selection, changing presets, cancellation, failed commits, return focus and the parent link after reload. Confirm the ordinary Edit & Retry still discards later messages and sends once.

## Release evidence

Treat implementation as high risk because it crosses persistence, authorization and provider replay. Use disposable data and an independent verifier with the screenshot journey and adversarial fixtures. Keep durable coverage at real boundaries under the [testing policy](../../experiments/evidence-driven-development/README.md).

| Boundary | Evidence to retain |
| --- | --- |
| Session and store | Source comparison, reopen after interrupted writes, empty child, compacted history, nested edits, repeated forks and removed sibling tools. Compare with [edit-retry coverage](../../../tests/session/conversation/edit-retry.integration.test.ts). |
| Gateway | Authorized and refused reads and commits, busy and stale state, duplicate keys, missing parent access and reply loss. Preserve [existing edit behavior](../../../tests/host/edit-retry.integration.test.ts). |
| Model request | Capture the first explicit send from a reopened child with a loopback provider. Assert retained text, matching tool IDs and no removed image. Retain the independent [automatic recovery cases](../../../tests/cli/image-capability.integration.test.ts). |
| Browser | Extend [transcript](../../../tests/web-client/browser/transcript.flow.ts) and [image](../../../tests/web-client/browser/images.flow.ts) journeys. Check preview equals removal, range undo, warning movement, recovery, child navigation and unchanged normal chat. |

Update the session, host and web interface documentation with each contract change. Run repository guards, typecheck, lint and affected integration, browser and provider lanes against the final build. Inspect actual requests as well as renders. Verify no model or tool activity between entry and the first deliberate send, including after recovery.
