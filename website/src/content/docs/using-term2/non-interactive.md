---
title: Non-Interactive Mode
description: Using term2 in scripts, automated pipelines, and CI/CD.
---

Use `--prompt` to send one request and exit without opening the terminal UI:

```bash
term2 [options] --prompt "request"
```

## Basic Non-Interactive Queries

Quote the request as one argument. Bare words are reserved for commands: `term2 assistant` opens your Assistant, while `term2 --prompt "assistant"` sends that word to a coding session. Use `term2 -- --remote` to send a literal flag. For an interactive session with an initial message, use `term2 -i "request"`.

```bash
term2 --prompt "Explain the purpose of package.json in this project"
```

A non-interactive run never asks: whatever would wait for a person is refused with a reason, and the model continues. The approval mode decides how much runs without asking:

- **`--approval-mode off`** (the default unless you saved another mode): only what needs no approval runs, such as eligible file edits inside the workspace and shell commands the sandbox contains.
- **`--auto-approve`** (`auto`): the approval reviewer decides what `off` would have asked about, such as an edit outside the workspace or an unsandboxed command. What it does not approve is refused.
- **`--approval-mode always`**: bypasses eligible permission prompts without review. It does not override [human-only decisions or sandbox restrictions](/term2/safety/approvals/).

An explicit `--approval-mode` wins over `--auto-approve`, and `--auto-approve` never lowers a saved `unattended` or `always`. `--show-review` controls assessment display. `always` keeps your sandbox preference. See [approvals](/term2/safety/approvals/) for human-only decisions and unsupported escapes.

Replies stream to stdout. Diagnostic logs go to stderr.

### Upgrading from 1.x

In 1.4, leaving out `--auto-approve` disabled tools. Starting in 2.0, leaving it out uses your configured approval mode (default `off`), which still permits tool calls that do not require approval. Do not rely on omitting the flag to make a script text-only. Scripts that pass `--auto-approve` now use the approval reviewer rather than the old shell risk heuristic, unless an explicit or stronger saved mode takes precedence. Pass `--approval-mode off` to keep review from granting permissions; this does not disable tools.

## Letting the reviewer decide (`--auto-approve`)

To let the approval reviewer decide requests beyond the workspace and the sandbox, pass `--auto-approve`:

```bash
term2 --auto-approve --prompt "Run pnpm typecheck and fix any trivial lint errors"
```

## Output Formatting & Scripting

### Quiet Mode (`-q`, `--quiet`)

Use `-q` to suppress non-error diagnostics on stderr.

```bash
SUMMARY=$(term2 -q --prompt "Explain what a TODO comment is")
```

### JSON Mode (`--json`)

Use `--json` to write one JSON event per line to stdout.

```bash
term2 --json --prompt "Explain common authentication security risks"
```

The conversation event stream can emit these `type` values: `approval_required`, `background_check_in_due`, `background_shell_completed`, `background_shell_output`, `background_shell_started`, `codex_rate_limits`, `command_message`, `context_compaction_completed`, `context_compaction_failed`, `context_compaction_started`, `cost_update`, `error`, `final`, `reasoning_delta`, `retry`, `retry_exhausted`, `subagent_approval_required`, `subagent_command_message`, `subagent_completed`, `subagent_interrupted`, `subagent_question`, `subagent_retry`, `subagent_started`, `subagent_streaming_text`, `subagent_streaming_tool`, `subagent_text_turn`, `subagent_tool_started`, `subagent_transferred`, `subagent_usage_update`, `text_delta`, `tool_call_streaming_delta`, `tool_dispatched`, `tool_recovery`, `tool_started`, `usage_update`, and `user_message_consumed_for_abort`. Non-interactive JSON also emits `approval_rejected` for a refusal and `completed` after success.

A failed turn still emits `final` before its `error`, so its `usage` and `costRecords` stay readable, but it carries no answer: `finalText` is empty and `turnItems` hold only accepted items, not text a step streamed before it failed. Text a stream delivered before it was cut off arrives only as `text_delta` events; it is never presented as the answer.

The headless run emits a `run_summary` record (version `1`) with `sessionId` and `outcome`. On success it precedes the final `completed` record; on other reported outcomes it is the last record. The summary covers the turns driven by that run, including observed subagent request spend, rather than the entire resumed session. It includes `turnIds`, `cost`, `requests`, `tokens`, `cacheHitRatio`, `contextGrowth`, `agents`, and `tools`. Costs use recorded pricing and may be partial or unknown; token values can be `null` when usage was not reported. For more than 64 root non-compaction requests, `contextGrowth.inputTokens` is omitted while the aggregate fields remain.

Summary measurement does not change the run outcome. If measurement fails, the record instead contains `type`, `version`, `sessionId`, `outcome`, and `error`, without partial measurements. A failure before the headless run starts may not produce a summary.

### Streaming Reasoning Deltas (`--show-reasoning`)

Stream thinking/reasoning deltas from reasoning-capable models (e.g. o1, o3, Grok, Claude with thinking) to standard error:

```bash
term2 --show-reasoning --prompt "Solve this mathematical recurrence relation"
```

## Pauses and Exit Codes

- **0**: Successful completion.
- **1**: Failure. A tool refusal can still be followed by successful completion; inspect stderr or JSON `approval_rejected` rather than relying only on the exit code.
- **2**: A recoverable context-limit pause, or a blocked turn (for example an unresolved goal check). Completed work and session history are retained; use the printed `--resume <session>` hint after reviewing the limit.

With `--json`, context-limit pauses emit `context_paused` with a `code` of `request_input_limit`, `context_compaction_hard_fit`, or `provider_context_overflow`. Term2 no longer enforces a run budget and does not pause runs for one; it records usage only. A `run_budget_paused` event (exit 2) appears only when an older daemon reports a pending budget check-in.
