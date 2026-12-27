Status: in progress. The [implementation plan](conversation-editor-implementation.md) tracks delivery.

# Web conversation editor

## Resume here

The web workspace and edited fork are implemented pending review and merge. See the [web interface](../../../web-client/SOURCE.md#conversation-editor) and [session behavior](../../../src/session/README.md#editing-a-conversation-into-a-new-session) for supported history shapes and recovery. Record the merge commit here when shipped.

Keep the useful parts of a conversation, change what the model will see next, and continue in a new thread. The original stays available. Editing never calls a model, runs a tool, or rolls back changes to files or external systems.

## The first task the editor must handle

A screenshot tool returned text and an image. Several useful exchanges followed. After switching to a text-only model, the user wants to keep the investigation and remove just the image. [PR #739](https://github.com/qduc/term2/pull/739) addressed automatic recovery. The editor gives the user deliberate control even when no provider error occurs.

1. Open **⋯ → Edit conversation** on an idle web chat. Find the image badge in Outline.
2. Expand the turn and the screenshot interaction. Inspect its arguments and result. Hover over **Remove image** to see that only the image will go.
3. Remove it. Check the remaining text, the cost warning and the later replies. Restore or undo if needed.
4. Choose **Commit & fork**. The child opens with an empty, focused composer and a link to the original. Nothing has been sent.
5. Send the next message. The model receives the retained interaction and later history without the removed image. Reopening either thread preserves that distinction.

## Two different editing intents

| Where | Action | What happens to the existing reply and later turns? |
| --- | --- | --- |
| Normal chat | Existing Edit & Retry | Discards them from the continuation and starts a retry. Keep this behavior unchanged. |
| Editor | Edit → Apply edit | Keeps them. Show “Later replies will be preserved” next to the text field. Mark the message Modified and offer Revert. |
| Editor | Remove on a user message | Drops its whole turn through the last response before the next user turn. |

Preserved replies can refer to old wording or missing evidence. The user decides whether they still make sense. Term2 enforces valid structure and never regenerates replies to make them agree.

## One workspace

Replace the composer with a persistent change summary. Keep the chat's typography and existing web components. The conversation is the focus. Reserve space for actions so hover never shifts text.

```text
Edit conversation   3 turns                      Cancel  Commit & fork
Outline  Conversation  Full                                 Undo  Redo

□ ▸ 01  Locate the dashboard code                      2 tools
□ ▾ 02  Investigate the layout                  1 tool · Modified
        I’ll check the rendered page.
        ▾ screenshot                                    Remove
          Arguments    Dashboard URL
          Result       Capture succeeded.
          ┄ Image removed ┄                            Restore
        The sidebar overlaps the chart.
□ ▸ 03  Keep the sidebar and adjust the chart

1 image removed   Token impact unavailable
Prompt cache may need rebuilding from turn 2 (2 turns affected)
```

- **Outline** opens by default. Each turn shows its user text preview, tool and attachment counts, changes and available token information. Keep removed attachments discoverable through the change indicators.
- **Conversation** opens turns with tool interactions collapsed. **Full** opens turns and tools, including arguments, results and attachments. Load large bodies near the viewport. Expanding never executes a tool.
- Each preset sets all expansion states once. Local chevrons work afterward. Preserve the visible turn and selection across changes. Removed blocks stay compact in every view.
- **Select** with turn checkboxes. Shift-click selects the inclusive range from the last directly selected turn, including collapsed turns. Skip already removed turns. Keep **Clear** and **Remove** beside the change summary so selecting the first turn leaves the next checkbox in place. **Remove** shows the number of selected turns. Removing the selection is one undo step.

## Removal rules

| Target | Preview and removal scope | What stays |
| --- | --- | --- |
| User message or selected turns | Entire affected turns, including every tool and reply | Other turns in their original order |
| Tool interaction | Call and all corresponding results, even when separated in the transcript | Other calls in the same batch, their results and surrounding assistant text |
| Tool result content | Selected text block or attachment | Call and remaining result parts. If empty, keep a valid text result saying “[Result content removed]”. |
| User attachment | Only that attachment | Remaining user content and all replies. If no valid input would remain, offer Edit or Remove turn explicitly. |

A necessary empty wrapper can disappear with its last child. Include it in the preview. Never silently widen a removal to another turn. If dependencies cannot be resolved, explain the specific conflict and prevent committing it.

Some providers attach private state to a group of tool calls. Dropping a call can cause a later call to receive the wrong state, especially when IDs repeat. In that case the editor explains why the call must stay. Supported result parts and the whole turn can still be removed.

Hover or keyboard focus briefly pulses the affected region, then leaves a steady highlight until exit. Respect reduced motion. Include an accessible scope summary with counts for collapsed and offscreen items. Touch users can inspect the scope before applying it. Use the same affected IDs for preview and removal. No per-removal dialog.

Replace removed content with a compact **Restore** row. Move focus there after removal and back to the restored item on restore. Restoring a turn returns it to its state just before removal, including earlier edits. Undo and redo cover content changes, including restores. Navigation and selection stay out of that history. A new edit after undo clears redo.

## Context and cache feedback

Compare the original model history to the **current draft**, ignoring display changes. Mark the earliest difference that has surviving content after it. For a removed middle range, put the marker at the gap. Undoing an earlier change moves the marker forward or clears it.

| Draft relative to source | Feedback |
| --- | --- |
| Unchanged or only a contiguous suffix removed | No edit-related cache warning |
| Earlier text changed, image removed, or middle turns dropped with later context retained | Show “Prompt cache may need rebuilding from here” and the affected span in the summary |
| Only the tail changed, with no retained content following the change | No earlier-context warning |

Pure suffix removal leaves a prefix even when several turns disappear. A tail deletion combined with a middle edit still warns at the middle edit. Silence promises no cache hit. Model, provider, configuration and fork identity can independently affect reuse. Cache feedback never blocks commit.

Keep counts of edits and removals visible. The desired token display includes turn sizes, before/after context and potential reprocessing. Follow the [token accounting decision](../../decisions.md) when data is missing. Use comparable provider counts only when attributable to the exact content. Historical request usage includes earlier context and cannot stand in for a single turn. Show the affected turn count and “Token impact unavailable” when necessary. Do not invent a byte conversion, send a counting request or present estimates as billed usage.

## Commit, cancellation and recovery

- **Cancel** discards the draft and returns to the source at the prior position with its composer draft intact. Warn before accidental navigation with pending edits.
- **Commit & fork** requires a real change and a structurally valid draft. Identify invalid blocks inline and let the user fix or restore them. Keep the editor available on failure.
- Recheck authority, idle state and source revision at commit. If another client changed the source, keep the draft visible, explain why it cannot apply, and offer to reload after confirming discard. Never cancel another client's turn.
- Prevent duplicate forks on double-click or lost replies. If the fork succeeded but opening it failed, offer **Open edited conversation** again.
- Label the child **Edited from** with a link to the immediate parent when accessible. Context removal is not secure erasure. The original and its audit records remain.

## Scope and defaults

V1 is web only. No arbitrary insertion, reordering, assistant or tool rewriting, independent deletion of assistant prose, AI summaries, diff viewer or branch graph. Existing retry, rewind, ordinary fork and automatic image recovery remain available.

Drafts live in memory. Only a pending commit identifier survives reload in the same tab. Removing all editable turns can produce an empty child. Compacted or display-only messages that cannot be mapped safely stay read-only. Existing summaries and protected context can remain in the child and may still mention earlier content.
