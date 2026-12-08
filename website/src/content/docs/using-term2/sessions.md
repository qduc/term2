---
title: Sessions & Resumption
description: Resuming, rewinding, forking, and inspecting conversation history.
---

term2 saves session events as they happen. You can reopen the conversation after closing the terminal or after a crash. If a tool was interrupted before term2 recorded its result, check what it did before retrying. Git worktrees share the repository’s session history.

## Resuming Sessions

### Resuming the Latest Session

Run this from the project directory to resume its latest session.

```bash
term2 --resume
# or shorthand:
term2 -R
```

In the interactive TUI, run `/resume` to open the interactive session selector.

### Listing Past Sessions

To list saved sessions for the current workspace with timestamps, turn counts, and summaries:

```bash
term2 --resume ls
```

### Resuming a Specific Session

```bash
term2 --resume <conversation-id>
```

## Forking a Session (`--fork`)

Forking creates an independent branch of an existing conversation. Changes and new turns in the forked session will not affect the original session:

```bash
term2 --resume <conversation-id> --fork
```

Or fork the most recent session:

```bash
term2 --resume --fork
```

## Choose what to do next

- **Revisit an earlier point:** Use `/rewind` to inspect earlier turns and affected files before confirming. See the command details below before discarding anything.
- **Retry a response:** Use `/retry` to resend the latest prompt, or `/retry tool` to continue from the last tool result.
- **Get a fresh context without leaving the chat:** Ask the agent to roll over, or choose **Roll over context** in the web command menu where available.
- **Reload the installed CLI:** Use `/restart` to resume the same conversation in a new process. Save or submit drafts first, and see the restrictions below.
- **Keep a longer outcome in view:** Use `/goal set <outcome>` and `/goal` to inspect it later.
- **Continue from a script:** Add a prompt after `term2 --resume <conversation-id>`; examples appear below.

## Rewind or retry

- `/rewind` lets you pick an earlier turn and see what will be discarded. Choose whether to restore its prompt for editing or resend it immediately.
- `/retry` resends the latest prompt immediately.
- `/retry turn` regenerates the latest response from its original prompt.
- `/retry tool` resumes model generation using the last retained tool result.

## Restart the Built CLI

Use `/restart` in the interactive terminal to reload the built CLI and resume the same saved conversation. This reloads the installed build; it does not install an update or compile source changes. Restart restores saved queued text without submitting it again. Submit or save any unsaved drafts before restarting.

- On POSIX, restart replaces the process using Node's `process.execve`. On Windows, the built CLI starts a fresh process in the same console after the old session host closes.
- Node flags, loaders, and non-empty `NODE_OPTIONS` are not supported. Unsupported launch contexts are refused with a manual resume command (PowerShell on Windows).
- Finish a foreground shell command or pending input confirmation before restarting.
- Live background shells and agents block `/restart`. Use `/restart stop` only when you consent to stopping that work; running processes are not transferred to the replacement runtime.
- Active workspace leases reset to their home scope. Model/provider, reasoning, profile, approval/sandbox settings, SSH target, and control-socket attachment are carried into the resume context, but this is not a snapshot of every live attachment or UI state.
- Pending images, skills, or other non-durable queued input cannot be handed off by this restart path; submit, edit, or explicitly discard that input first. Do not assume unsent attachments are preserved just because text is recoverable.

If automatic restart is refused or fails during shutdown, inspect the error and the printed manual resume/recovery command before continuing. Restart does not undo tool effects from the interrupted turn.

## Durable Session Goals

Set an outcome with `--goal` at launch or `/goal set <outcome>` in chat; optional criteria use `--goal-criteria` at launch or `--criteria` with `/goal set`. `/goal` shows the current goal, `/goal achieved` closes it, and `/goal abandon` abandons it. Goals persist across resume and rollover, and `/clear` retains them.

While a goal is active, the agent reports a `goal_check` before ending a turn. A valid `achieved` check that ends the turn closes the goal; blocked, deferred, or incomplete checks keep it active. Reminders are bounded, so an unresolved stop-check notice does not mean the goal was completed.

## Roll Over Context

Rollover starts a fresh context window in the same chat without changing the active model. Ask the agent to roll over and carry forward a short brief of the work so far. For an in-place model change in the terminal, use [`/model`](/term2/reference/slash-commands/#model-model-name).

`/handoff`, which copied the latest assistant response into a new chat, has been retired. If the agent can no longer respond and rollover is unavailable, start a fresh chat with the prior session ID and a short summary of what remains.

## Continue Without the Terminal UI

Add a follow-up prompt after a session ID, or use `last` for the most recent session:

```bash
term2 --resume <conversation-id> "Summarize our progress"
term2 --resume last --json "What should we do next?"
term2 --resume <conversation-id> --fork "Explore an alternative"
```

These commands restore the saved history and append a new headless turn. Resuming preserves the session ID; `--fork` writes to a new session instead. As in any non-interactive run, only what needs no approval runs unless you pass `--auto-approve` or `--approval-mode`. A missing session exits with an error rather than silently starting a new conversation.
