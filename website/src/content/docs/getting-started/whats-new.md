---
title: What's New
description: Published release highlights and changes available only on main.
---

## Preview: Term2 Connect

[Open a web chat from your phone](/term2/remote/connect/) using `term2 --server`. Confirm your computer once, then sign in to the same account to follow progress, review approvals and send prompts. You can also run the server at login on Linux or macOS. This preview shipped in 2.8.0; check `term2 --help` for `--server`.

Also in 2.8.0: [pair browsers on a trusted LAN](/term2/remote/web-gateway/) or [transfer saved API-key providers](/term2/providers/authentication/#move-saved-providers-to-another-computer) between computers with an encrypted string. Fixes cover Vietnamese input in the terminal prompt and OAuth account actions in web settings.

## Published releases

Use `term2 --version` to check your installation and `npm view @qduc/term2 version` for the latest published release.

## 2.15.0 - December 27, 2026

- [Edit a conversation](/term2/remote/web-gateway/#edit-a-conversation) in the browser and continue in a new chat. You can remove a screenshot from a tool result while keeping the rest of the result and later replies.
- [Switch to a text-only model](/term2/providers/model-catalog/#image-input) even if earlier messages or tool results contain images. Term2 keeps the originals in the saved chat.
- The web model picker preserves names with parentheses and reports refresh failures. Live token speed handles streamed reasoning, and retrying a turn clears superseded tool activity.

## 2.14.0 - December 25, 2026

- In the web UI, every tool's inputs and outputs now render in a structured, readable form instead of raw JSON or plain text where they previously fell back to it: web search and fetch, code outlines and context search, `run_code`, subagent launches, shell jobs, memory and session tools, goal tools, worktrees, skills, rollover, Discord messages, the model list, and check-ins. `apply_patch` inputs split into one card per file, and `apply_patch`, `search_replace`, and `create_file` outputs show as status cards.
- The web UI shows token speed like the terminal: a live rate on the status line while a reply streams, and the last request's speed in the usage details.
- Tool arguments are now described to models in input mode, so fields with defaults are not listed as required. Providers that validate generated arguments against the schema no longer reject minimal calls that omit them, such as a shell call with only `command`.

See the [2.14.0 changelog](https://github.com/qduc/term2/blob/v2.14.0/CHANGELOG.md) for details.

## 2.13.0 - December 24, 2026

- Term2 no longer refuses a request because it estimated that the request would not fit the model. It uses the token counts providers report, and compacts once and resends when a provider rejects a request as too long. See [Context limit pauses](/term2/troubleshooting/#6-context-limit-pauses-after-upgrading).
- The confirmation prompts for large uncached input and input surges are gone; Enter always sends.
- Replies are no longer cut off at 100,000 characters. `agent.maxStreamOutputChars` is removed and a saved value is ignored; `agent.maxOutputTokens` still limits a reply.
- A refused send returns your text and pasted images to the terminal prompt.

See the [2.13.0 changelog](https://github.com/qduc/term2/blob/v2.13.0/CHANGELOG.md) for details.

## 2.12.0 - December 23, 2026

- Edits to `AGENTS.md` (project and global), changes to the skills catalog and a new UTC date reach a running session with your next message, without rewriting earlier messages. See [Project instructions and skills](/term2/getting-started/#project-instructions-and-skills).
- The web model picker refreshes the current provider or all providers, opens on Favorites when you have some, and scrolls its provider tabs with the mouse wheel.
- The web sidebar's Folders tab pages chats per folder with its own **Load older chats** button.
- Web chats open with less data: earlier rolled-over context and subagent transcripts load on demand, and event streams are gzip-compressed.

See the [2.12.0 changelog](https://github.com/qduc/term2/blob/v2.12.0/CHANGELOG.md) for details.

## 2.11.0 - December 21, 2026

- Models are sized from the provider's reported context window ahead of the vendored catalogue across Codex, Grok, OpenRouter, the OpenAI catalogue, and OpenAI-compatible custom gateways. Precedence is now your `contextWindows` declaration, then the provider-reported window, then the built-in catalogue, then the 500,000-token assumption; the model-list cache bumps to v4 so cached entries refetch. See [Custom Configured Providers](/term2/providers/#custom-configured-providers-anthropic-gemini-local-models).
- Chat context estimation now uses replayed chat messages (counting readable reasoning and its wire payload once) and carries completed input usage across resume, avoiding premature context compaction. Codex excludes legacy chat payloads via shared opaque lane selection.
- Local daemon launch checks ignore `TMPDIR`, `TEMP`, and `TMP` differences.
- The web UI shows the normal working indicator while waiting for a retry response, opens model picker tooltips clear of the favorite star column, defaults a fresh open's folder to the most recently used chat's saved folder, and windows the sidebar Recent chat list to 10 rows with lazy scroll reveal and pagination.

See the [2.11.0 changelog](https://github.com/qduc/term2/blob/v2.11.0/CHANGELOG.md) for details.

## 2.10.0 - December 20, 2026

- Mermaid diagrams in agent replies render directly in the web UI with a source toggle, copy button, and light/dark theming matching the app. Mermaid loads lazily only when a diagram is present, and invalid fences keep their source with a parse-error note.
- Term2 keeps the computer awake while a turn or background task is active (`caffeinate` on macOS, `systemd-inhibit` on Linux, PowerShell on Windows), controlled by `app.keepAwake` (default on, `TERM2_KEEP_AWAKE`). Waiting for user input does not hold the sleep lock.
- Stale conversation and queue edits from another attached UI are rejected instead of overwriting newer shared state.
- `/mcp` and `/mcp-login` are restored in the terminal slash-command menu, and daemon sessions complete the MCP OAuth sign-in URL handoff while preserving server status fields.

See the [2.10.0 changelog](https://github.com/qduc/term2/blob/v2.10.0/CHANGELOG.md) for details.

## 2.9.0 - December 20, 2026

- Default `agent.retryAttempts` is `6` (about 30 seconds of retries with backoff), up from `2`. Dropped, cut-off, and malformed model streams can recover; billing and quota errors stay terminal.
- `always` approval can bypass permission gates, and the web UI shows the Docker approval prompt variant.
- An unusable shell sandbox is detected once per process and reported up front.
- `max_tokens` tool-call stops can recover, and `match_all` is optional on `search_replace`.
- The Bare prompt includes a shallow project tree and steers the model to batch independent tool calls.
- Dead web session streams reconnect after 45 seconds without bytes.
- The Connect composer again keeps per-chat model and effort selection.

See the [2.9.0 changelog](https://github.com/qduc/term2/blob/v2.9.0/CHANGELOG.md) for details.

## 2.8.0 - December 16, 2026

- [Term2 Connect](/term2/remote/connect/) preview: run `term2 --server`, opt in to remote access, and scan the account QR code to open web chats on your phone. `term2 --server install` can keep a registered computer available after the terminal closes.
- Pair a browser on a trusted local network with `term2-web --lan`.
- Move saved API-key providers between computers with password-encrypted export and import. OAuth sign-ins and model preferences stay on the original computer.
- Fixes: web provider OAuth account IDs, and Vietnamese input method replacements in the terminal prompt.

See the [2.8.0 changelog](https://github.com/qduc/term2/blob/v2.8.0/CHANGELOG.md) for details.

## 2.7.0 - December 15, 2026

- Web provider setup is a guided two-step flow: connect, then pick a model.
- A custom provider can declare model context windows with `contextWindows`; see [Custom Configured Providers](/term2/providers/#custom-configured-providers-anthropic-gemini-local-models).
- Chats are titled by your request instead of the raw first line, and keep the title through a context rollover.
- Web folders have one control per job, and every web settings section uses one-click summary rows.

See the [2.7.0 changelog](https://github.com/qduc/term2/blob/v2.7.0/CHANGELOG.md) for details.

## 2.6.0 - December 10, 2026

- Detach from a running daemon session with `/detach` (or by closing the terminal) without stopping its turn or background tasks. `term2 --resume ls` and `/resume` list live daemon sessions first.
- The web chat's instructions, tool toggles and presets live in one Context panel, with a token-impact estimate on each toggle.
- Refresh provider model catalogs from the web model picker, edit model nicknames in the terminal pickers, and see a warning when the web UI and daemon versions differ.
- **Breaking:** session handoff (`/handoff`) is retired in favour of context rollover.

See the [2.6.0 changelog](https://github.com/qduc/term2/blob/v2.6.0/CHANGELOG.md) for details.

## 2.5.0 - December 6, 2026

- New web chats can edit their assistant instructions, pick enabled tool groups per chat, and start in Freehand mode from the new-chat menu. Set a durable goal from the composer with `/goal <your goal>`.
- Web composer drafts survive folder switches, thread switches and reloads, and both web sidebars can be resized.
- Better best-effort native Windows support (WSL2 is still recommended).

See the [2.5.0 changelog](https://github.com/qduc/term2/blob/v2.5.0/CHANGELOG.md) for details.

## 2.4.0 - December 4, 2026

- Explorer, reviewer and worker subagents can run on Claude Code or Google Antigravity. Both are off by default and need Linux; see [Run subagents on Claude Code or Antigravity](/term2/modes/subagents/#run-subagents-on-claude-code-or-antigravity-optional).
- `web_search` works with no setup: with no search key set it uses Exa's hosted endpoint. See [Web Research](/term2/safety/tools/#web-research).
- **Breaking:** run budgets are retired. The `agent.runBudget.*` settings are ignored, and term2 no longer warns, pauses or stops a run on cost, time, tokens or stalls.
- Log in to Codex and Grok from `/providers` inside the terminal UI.
- The web interface sorts the sidebar by your last message, shows status dots, picks skills from the keyboard, and shows the finished reply in desktop notifications.

See the [2.4.0 changelog](https://github.com/qduc/term2/blob/v2.4.0/CHANGELOG.md) for details.

## 2.3.0 - November 30, 2026

- Every client now runs through a shared per-user daemon that starts on demand and exits after 10 idle minutes: the terminal UI, headless runs, `term2 serve`, ACP and the control socket. `--in-process` or `TERM2_IN_PROCESS=1` keeps the old in-process runtime. See [`term2 daemon`](/term2/reference/cli-flags/#daemon-term2-daemon) and [when the daemon refuses a launch](/term2/troubleshooting/#7-the-daemon-refuses-a-launch).
- Public hooks and OSC 7501 terminal status keep working in daemon mode, and headless JSON output stays free of terminal control sequences.
- The web interface gains a "This machine (~)" workspace and per-chat SSH workspaces, durable goals, live approval reviews you can take over, run-budget controls, session search and context rollover.
- Streaming web replies appear at a steady pace, and the chat page no longer jumps while replies, tools and dialogs arrive.
- GPT-6.2 and later get follow-through guidance and cache the system prompt instead of re-billing it every turn.
- Fixes for Codex over HTTP, mid-conversation notices rejected by Google and Anthropic models, steers sent as a turn ends, and settings edits a running daemon missed.

See the [2.3.0 changelog](https://github.com/qduc/term2/blob/v2.3.0/CHANGELOG.md) for details.

## 2.2.0 - November 26, 2026

- The web model picker supports arrow keys, provider tabs and the same search ranking as the terminal picker.
- Live and reloaded web chats show one transcript, and attached images appear in it.
- Approvals report sandbox denials, and `term2 serve` fails fast when another server owns the state directory.

See the [2.2.0 changelog](https://github.com/qduc/term2/blob/v2.2.0/CHANGELOG.md) for details.

## 2.1.1 - November 25, 2026

- First-run provider setup is guided in the web interface, and both interfaces ask for an explicit model when one is needed.
- The web interface uses less CPU during running sessions and shows provider errors when a turn fails.

See the [2.1.1 changelog](https://github.com/qduc/term2/blob/v2.1.1/CHANGELOG.md) for details.

## 2.1.0 - November 24, 2026

- `term2-web` runs the bundled local web interface and its private gateway together. See [Start the browser interface](/term2/remote/web-gateway/#start-the-browser-interface).
- Configure providers, models, permissions, tools, context and saved folders from the web interface; pick a model and reasoning effort per chat, edit messages and retry replies.
- Read-access sessions always run shell commands in the sandbox, and Docker host control always needs approval.

See the [2.1.0 changelog](https://github.com/qduc/term2/blob/v2.1.0/CHANGELOG.md) for details.

## 2.0.1 - November 23, 2026

- A smaller fixed request prefix: shorter tool descriptions and a bounded skill catalog.
- Menu text fields show the cursor and support `Ctrl+A` / `Ctrl+E` and word jumps.

See the [2.0.1 changelog](https://github.com/qduc/term2/blob/v2.0.1/CHANGELOG.md) for details.

## 2.0.0 - November 22, 2026

- **Breaking:** headless runs no longer need `--auto-approve` to use tools; the flag now selects reviewer-backed approval. Read [Upgrading from 1.x](/term2/using-term2/non-interactive/#upgrading-from-1x) before upgrading scripts.
- **Breaking:** the `advisory` approval mode is replaced by `off` with `--show-review`. Saved settings migrate automatically.
- A new [unattended mode](/term2/safety/approvals/#unattended-mode) reviews eligible requests without live prompts, refuses what it cannot approve, and takes a workspace snapshot as a recovery point.
- `tools.maxOutputChars` caps every model-facing tool result. Sandboxed shell scratch files go to `$TMPDIR`; direct writes to `/tmp` are refused.

See the [2.0.0 changelog](https://github.com/qduc/term2/blob/v2.0.0/CHANGELOG.md) for upgrade steps and the full list of fixes.

## 1.4.0 - November 19, 2026

- Terminals that speak the OSC 7501 program-status protocol (Ghostty, Rex, hc) can show whether term2 is idle, working or waiting for a person without screen scraping. Piped headless runs emit no escape bytes.
- While a reply streams, `Page Up` / `Ctrl+↑` snapshots the live transcript so new tokens cannot move your reading position; `Page Down` / `Ctrl+↓` or `Escape` returns to live output.
- Retry, compaction and memory notices appear in the transcript where they were said instead of a pinned live line.
- Provider streams no longer end at Node's fixed 300-second transport timeout before the configured stream-idle watchdog can report the stall.
- Approval fixes: `--auto-approve` honours a review that rejected a command, an empty reason in the TUI denies without a reason, and advisory-mode reviews say the review is advisory.

See the [1.4.0 changelog](https://github.com/qduc/term2/blob/v1.4.0/CHANGELOG.md) for details.

## 1.3.0 - November 15, 2026

- The composer footer shows session cost and, when reported, Codex five-hour and seven-day quota usage. Subscription reference cost is shown separately from spend; it is a catalog comparison, not a billed charge.
- Assisted approval reviews use a shared decision path across terminal, ACP and non-interactive sessions, including review of outside-workspace edits.
- Fixes for `apply_patch` approval previews, session path grants for symlinked and home-relative paths, completed-task notice timing and the development watcher with TypeScript 7.

See the [1.3.0 changelog](https://github.com/qduc/term2/blob/v1.3.0/CHANGELOG.md) for details.

## 1.2.0 - November 12, 2026

- Bare offers the native file tools directly alongside `run_code`, with a prompt that matches the tools available.
- OpenRouter runs on the OpenAI chat-completions client. Upstream error detail is shown, and conversations saved by earlier versions still replay.
- Cost estimates include cache writes and long-context price tiers.
- Models missing from the catalog are assumed to have a 500,000-token context window for automatic compaction, up from 128,000.
- Native Claude Haiku 5.5 accepts a named reasoning effort, and GPT-6 Luna uses its native conversation input.
- A shell sandbox that cannot start says the command was not run and why. See [Shell Sandbox](/term2/safety/sandbox/).
- ACP editors show the conversation title instead of its id.

See the [1.2.0 changelog](https://github.com/qduc/term2/blob/v1.2.0/CHANGELOG.md) for details.

## 1.1.0 - November 10, 2026

- `term2 acp` now serves stable [ACP v1](/term2/reference/acp-v2/#jetbrains-air-and-stable-acp-v1) editors such as JetBrains Air and Zed, alongside experimental v2. The protocol version comes from the editor; no flag is needed.
- ACP v1 sessions have Model, Thinking level and Approval mode selectors. Model and thinking level persist across load/resume for that session only; approval mode resets to Ask when the runtime reopens.
- ACP turn failures return a readable error with `kind` and `retryable` fields, and sessions open even when a configured MCP server is unavailable.
- The task panel shows the model each subagent is running.

See the [1.1.0 changelog](https://github.com/qduc/term2/blob/v1.1.0/CHANGELOG.md) for details.

## 1.0.0 - November 8, 2026

- **Breaking:** Node.js 24 or newer is required.
- **Breaking:** term2 runs on a rewritten runtime and saves conversations in a new `conversations-next` directory. Conversations from 0.40.0 and earlier are not shown by `term2 --resume ls`; back up your data directory before upgrading.
- **Breaking:** the Plan, Pair, Mentor and Orchestrator profiles, `/plan` and the `Shift+Tab` plan toggle were removed. Saved settings and sessions naming a removed profile fall back to Bare.
- Startup reaches an idle composer about 35% sooner.

See the [1.0.0 changelog](https://github.com/qduc/term2/blob/v1.0.0/CHANGELOG.md) for upgrade steps and the full list of fixes.

## 0.40.0 - October 29, 2026

- Bare now supports subagent delegation while retaining its minimal shell-led prompt.
- [Interactive restart](/term2/using-term2/sessions/#restart-the-built-cli) reloads a supported built CLI and resumes saved conversation and input text. `/restart stop` explicitly consents to stopping background work; POSIX Node with `process.execve` support is required.
- The Discord bridge uses Gateway push to wake cursor-based REST delivery, with a 30-second connected safety poll and polling-only opt-out. Ingress stays in Discord while the default coordinator is unavailable; live Discord/mobile validation remains outstanding.
- Gateway read-only grants work on writable folders without becoming write grants. Read-only sessions refuse shell execution outside the sandbox. Session reload/reconnect restores more recorded tool and reply state and forwards all multi-question answers.
- Publication checks reject dirty, untagged, stale, or mismatched build identity. This protects future releases; it does not repair the immutable 0.39.0 artifact.

See the [0.40.0 changelog](https://github.com/qduc/term2/blob/v0.40.0/CHANGELOG.md) for details.

## 0.39.0 - October 27, 2026

Published on npm as `@qduc/term2@0.39.0`. A recovery publish built from untagged `main`, so this package reports `0.39.0-dev+3789257` in `term2 --version` and records a development build identity. Fresh installation and CLI help checks passed; this does not establish live Discord/mobile acceptance.

- Opt existing terminal sessions into the [Discord bridge](/term2/remote/discord/) with runtime attachment, allowlisted input, private token enrollment, and explicit channel sends. Approvals and questions remain local; live Discord/mobile acceptance is still outstanding.
- Model and subagent-pool pickers share catalog loading and isolate provider discovery failures. First-run provider setup proceeds to model selection.
- Active-task menus keep labels compact and support transferring foreground work to the background. Model-waiting and reasoning phases have distinct labels.
- Session identity and creation time survive internal context rollover; queued input and repeated tool-call occurrences retain their ownership through recovery.
- Bare includes project instructions and image reading while retaining its minimal shell-led prompt. Lite remains an alias for Bare.

## 0.38.0 - October 24, 2026

- Continue saved conversations non-interactively with an explicit session ID or `last`, including JSON output and forked continuations.
- Lite is a compatibility alias for Bare; targeted session reads avoid refreshing the full project search index.
- Empty paused queues release their pause, and headless commands defer loading the terminal renderer.

See the [0.38.0 changelog](https://github.com/qduc/term2/blob/v0.38.0/CHANGELOG.md) for details.

## 0.37.0 - October 24, 2026

- Local context compaction prefers a one-shot summary over the live request prefix when the conversation fits the input window, preserving prompt-cache and transport affinity on Codex, Grok, and OpenCode while keeping the serialized chunk reducer as the fallback for larger histories.
- Local context compaction caps the verbatim hot tail at 16,000 tokens (keeping at least the newest settled round when a single round exceeds the budget) and renders up to 40 recent tool receipts as a one-line digest outside `<summary>`.
- The Bare profile advertises a foreground-only `shell` schema and batching guidance while keeping the full canonical schema for runtime normalization and approval checks.
- The interactive banner and status bar read profile labels (`Bare`, `Pair`, etc.) directly from the built-in profile registry instead of falling back to `Standard`.
- Native Codex freeform `apply_patch` tool calls pass `{ patch }` to match the canonical tool schema instead of failing validation before writing.
- `/resume` and `term2 --resume` sort session files by modification time before reading and stop full log parsing once the requested limit is filled.

See the [0.37.0 changelog](https://github.com/qduc/term2/blob/v0.37.0/CHANGELOG.md) for details.

## 0.36.0 - October 23, 2026

- The Bare profile now includes the skills catalog (`activate_skill`) and environment context.
- Logging survives disk failures: a full or unwritable log disk produces one warning instead of crashing, and startup prunes application and provider-traffic logs older than 7 days or beyond 512 MiB per directory.
- Sandbox blocked-read approval prompts (deny, allow once, Escape) resolve correctly instead of erroring.
- Session rollover no longer runs while a queued submission owns the queue; a failed rollover preserves its handoff brief.

See the [0.36.0 changelog](https://github.com/qduc/term2/blob/v0.36.0/CHANGELOG.md) for details.

## 0.35.0 - October 22, 2026

- Opt-in Bare profile (`--profile bare`, `/profile bare`) with a minimal system prompt that keeps codebase tools and completion verification.
- `--profile <name>` selects an operating profile at startup.
- `agent.backgroundWaitTimeoutMs` bounds how long headless runs wait for background tasks (default 1 hour).
- `verifier.model` designates an independent completion-verification model.
- Headless runs with durable goals stop cleanly once completion verification passes.

See the [0.35.0 changelog](https://github.com/qduc/term2/blob/v0.35.0/CHANGELOG.md) for details.

## 0.34.0 - October 19, 2026

- Adaptive independent verification for durable goals: `goal_check` proposals can be gated by an independent verifier before goals are closed (`agent.completionVerification`).
- `/settings` groups options by category. You can edit budgets in dollars and toggle settings directly. API keys appear masked.
- Provider setup offers presets.
- Runtime agent model discovery: agents and `run_code` scripts can query models and providers via `list_models` with filtering, pagination, and credential readiness.
- Grok client version resolution: resolves the CLI client version dynamically to avoid API version floor rejections.

See the [0.34.0 changelog](https://github.com/qduc/term2/blob/v0.34.0/CHANGELOG.md) for details.

## 0.33.0 - October 18, 2026

- `tools.shell` is available inside `run_code` scripts with shared sandbox enforcement, approvals, timeouts, monitors, and job tracking.
- The interactive model picker shows providers in a grouped leading column across unified and favorites views.
- Custom catalogs (including OrcaRouter) isolate catalog adapters and filter unsupported generation models.
- Provider policies are kept in owning adapters, and the conversation engine consolidates turns and submissions under a single loop runner and session projection.

See the [0.33.0 changelog](https://github.com/qduc/term2/blob/v0.33.0/CHANGELOG.md) for details.

## 0.32.2 - October 17, 2026

- Gemini tool continuations preserve thought signatures during replay, and rate-limit retries honor supported provider delays within the retry policy's bounds.
- Model filtering prioritizes whole-word matches and resets selection when results change.
- Working indicators end tool steps when results arrive, show "Waiting for model", and count down retry backoff.
- `run_code` tool entries include return-shape guidance, with declared return contracts required for scriptable tools.

See the [0.32.2 changelog](https://github.com/qduc/term2/blob/v0.32.2/CHANGELOG.md) for details.

## 0.32.1 - October 10, 2026

- Codex sessions retain reusable WebSocket connections across turns.
- Shift+Enter inserts a newline again in terminals that send the Alt+Enter sequence while idle.
- Goal proposals show labelled outcome and success criteria, and background timers remain visible in narrow panels.

See the [0.32.1 changelog](https://github.com/qduc/term2/blob/v0.32.1/CHANGELOG.md) for details.

## 0.32.0 - October 8, 2026

- Durable goals have an agent stop check, and a valid achieved check closes the goal when the turn ends.
- Requests that cannot fit a known model context window pause before sending. Non-interactive context and budget pauses exit with code 2 and resume guidance.
- The opt-in `contain` budget escalation pauses at exhaustion; `warn` remains the default. `--auto-approve` never grants more budget.
- New installs enable local context compaction and use adaptive output allocation. Existing saved settings are retained: enable compaction explicitly and remove a saved `agent.maxOutputTokens` to opt into the adaptive cap.
- One-time approvals are bound to the answered call, and interrupted tool outcomes are marked unobserved on resume.
- `/retry-turn` regenerates the latest user turn from its original prompt.

See the [0.32.0 changelog](https://github.com/qduc/term2/blob/v0.32.0/CHANGELOG.md), including upgrade and downgrade compatibility notes.

## 0.31.1 - October 4, 2026

- Model selections retain their provider binding across settings, model menus, sessions, and subagent tier pools, so ambiguous model names no longer select the wrong provider.
- Existing persisted model selections are migrated before strict settings validation, so older settings remain usable on startup.
- Failed `run_code` scripts expose results from nested tools that already completed, allowing recovery without repeating their effects.

See the [0.31.1 changelog](https://github.com/qduc/term2/blob/v0.31.1/CHANGELOG.md) for details.

## 0.31.0 - October 3, 2026

- **Themes and skins:** configurable colour themes with automatic terminal-background detection through `ui.theme`, and classic, rail, cards, ledger, and zen layout skins through `ui.skin`.
- **Interactive input:** queued input and drafts survive approval prompts and queued-message editing.
- **Web sessions:** live turn status is exposed on reconnect, local errors are preserved, and active chat-completions streams cancel correctly.
- **Background work:** shell watches report matching output before older output is discarded, and completed background agents release their pending approvals.

See the [0.31.0 changelog](https://github.com/qduc/term2/blob/v0.31.0/CHANGELOG.md) for details.

## 0.30.0 - September 29, 2026

Highlights from 0.30.0:

- **Subagent task settings.** Each call can specify a goal, context, tools, constraints, completion criterion, model policy, and budget. Existing roles are available as presets.
- **Compose child agents in `run_code`:** scripts can start, inspect, collect, and cancel child agents. Child permissions are narrowed to the parent's authority, and approval requests use the session's normal prompt.
- **Session goal proposals:** the agent can suggest a goal with `propose_goal`; the user must approve it.
- **More web search options:** Firecrawl and SearXNG join the configurable search providers.

The release also improves provider-pool failover, gateway session lifecycle handling, and web search configuration. See the [0.30.0 changelog](https://github.com/qduc/term2/blob/v0.30.0/CHANGELOG.md) for details.

## Documentation and application scope

This documentation site builds from `main`, so it can describe work ahead of the published package.

The `web-client/` application is separate from this documentation site and connects through the private `term2 serve` gateway. Follow [gateway setup](/term2/remote/web-gateway/) for integration requirements.

For the complete release history, see the [repository changelog](https://github.com/qduc/term2/blob/main/CHANGELOG.md). For changes on main since 2.9.0, see the [tag-to-main comparison](https://github.com/qduc/term2/compare/v2.9.0...main).
