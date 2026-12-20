---
title: Settings Reference
description: term2 settings, default values, and environment variable overrides.
---

## Modifying Settings

Run `/settings` to browse settings or `/settings <key> <value>` to change one.
In the settings menu, press `Ctrl+D` to reset the selected setting.

You can also edit `settings.json` in your platform’s application state directory.
The tables list environment variables where available. An environment variable overrides the saved value,
except for API keys: a key saved in `settings.json` wins, and the variable is used only when none is saved.
Settings marked as
**Runtime Modifiable** can take effect during a session. Restart term2 to apply
other changes.

The file's top-level `version` records its format; term2 migrates an older file
on load and refuses to start with a file from a newer term2, leaving it unchanged.
`memory.directory` is written only when you set it, so a copied file uses the
new machine's default memory directory.

Legacy profile fields remain in the schema for [compatibility](https://github.com/qduc/term2/blob/main/docs/profiles/README.md).
See [session defaults](/term2/modes/) for the controls available in the terminal.

This page is generated from `src/config/settings/` by `pnpm --dir website build`.

---

## Agent & Models

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `agent.backgroundWaitTimeoutMs` | `number` | `3600000` | No | — | Overall headless background-work wait limit in milliseconds (default one hour; unfinished work is cancelled and named) |
| `agent.modelSelection` | `object` | `{"model":"gpt-5.1","provider":"openai"}` | ✓ Yes | — | Bound provider and model selection for the main agent |
| `agent.smartModel` | `array` | — | ✓ Yes | — | Models for smart-tier helper agents (the hardest side tasks); subagent spawns round-robin the pool, other consumers use the first native entry. Falls back to agent.modelSelection when unset. Entries with provider "antigravity" or "claude" only route eligible explorer, reviewer and worker spawns to their enabled executor. |
| `agent.smartReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort for smart-tier helper agents (the hardest side tasks). Falls back to agent.reasoningEffort when unset. |
| `agent.balancedModel` | `array` | — | ✓ Yes | — | Models for balanced-tier helper agents (everyday side tasks); subagent spawns round-robin the pool, other consumers use the first native entry. Falls back to agent.modelSelection when unset. Entries with provider "antigravity" or "claude" only route eligible explorer, reviewer and worker spawns to their enabled executor. |
| `agent.balancedReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort for balanced-tier helper agents (everyday side tasks). Falls back to agent.reasoningEffort when unset. |
| `agent.cheapModel` | `array` | — | ✓ Yes | — | Models for cheap-tier helper agents (simple, high-volume side tasks); subagent spawns round-robin the pool, other consumers use the first native entry. Falls back to agent.modelSelection when unset. Entries with provider "antigravity" or "claude" only route eligible explorer, reviewer and worker spawns to their enabled executor. |
| `agent.cheapReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort for cheap-tier helper agents (simple, high-volume side tasks). Falls back to agent.reasoningEffort when unset. |
| `agent.choreModel` | `array` | — | ✓ Yes | — | Models for small background jobs like reviewing shell auto-approvals. Falls back to agent.modelSelection when unset. |
| `agent.reasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | `"default"` | ✓ Yes | — | Reasoning effort (none\|minimal\|low\|medium\|high\|xhigh\|default) |
| `agent.cachePreservingEffort` | `off \\| first-party \\| any-endpoint` | `"off"` | ✓ Yes | — | Keep prompt cache on /effort changes. Off by default: endpoints unverified. Turns off for the session if a request with it is rejected as invalid. |
| `agent.temperature` | `number` | — | ✓ Yes | — | Model temperature (0-2, controls randomness) |
| `agent.favoriteModels` | `array` | `[]` | ✓ Yes | — | Ordered list of favorited models as "provider/modelId" strings; matched before any provider catalog loads |
| `agent.modelNicknames` | `map of string to string` | `{}` | ✓ Yes | — | Map of nickname -> "provider/modelId" (with optional ":effort" suffix); an exact nickname match wins for --model before any provider catalog loads. Browse them on the model picker Nicknames tab |
| `agent.disabledProviders` | `array` | `[]` | ✓ Yes | — | Provider ids hidden from model pickers and catalogs; managed and reversible in provider management |
| `agent.maxTurns` | `number` | `100` | No | — | Turn cap for run_code script agents only |
| `agent.maxRequestInputTokens` | `number` | `null` | ✓ Yes | — | Per-request estimated or last-observed input cost/latency ceiling; retains work on refusal (null uses known model capacity) |
| `agent.maxOutputTokens` | `number` | `32000` | ✓ Yes | — | Maximum tokens generated by one model request |
| `agent.maxStreamOutputChars` | `number` | `100000` | ✓ Yes | — | Maximum streamed text or tool-argument characters per model request; reasoning above this is truncated, not aborted |
| `agent.maxModelRequestDurationMs` | `number` | `0` | ✓ Yes | — | Optional total wall-clock ceiling for one model request, in milliseconds (0 disables; opt-in backstop) |
| `agent.maxModelStreamIdleMs` | `number` | `600000` | No | — | Abort a request that streams no output for this many milliseconds; re-arms on each streamed delta so long reasoning survives (0 disables) |
| `agent.retryAttempts` | `number` | `6` | ✓ Yes | — | Number of retry attempts for failed requests |
| `agent.transport` | `websocket \\| http` | `"websocket"` | ✓ Yes | — | How term2 connects to model providers: a persistent WebSocket or plain HTTP requests (websocket\|http) |
| `agent.maxParallelToolCalls` | `number` | `3` | ✓ Yes | — | Maximum number of tool calls allowed to run at the same time |
| `agent.backgroundCheckIn.enabled` | `boolean` | `true` | ✓ Yes | — | Wake the agent periodically to check on a still-running background shell job or subagent while idle |
| `agent.backgroundCheckIn.intervalMs` | `number` | `300000` | ✓ Yes | — | How often to check in on a still-running background task |
| `agent.openrouter.apiKey` | `string` | — | ✓ Yes | `OPENROUTER_API_KEY` | OpenRouter API key |
| `agent.openai.apiKey` | `string` | — | ✓ Yes | `OPENAI_API_KEY` | OpenAI API key |
| `agent.openrouter.baseUrl` | `string` | — | No | `OPENROUTER_BASE_URL` | OpenRouter base URL |
| `agent.openrouter.referrer` | `string` | — | No | `OPENROUTER_REFERRER` | OpenRouter HTTP Referer header |
| `agent.openrouter.title` | `string` | — | No | `OPENROUTER_TITLE` | OpenRouter X-Title header |
| `agent.codex.websocketFirstFrameTimeoutMs` | `number` | `90000` | No | — | Codex WebSocket timeout before the first response frame, in milliseconds |
| `agent.codex.websocketInterFrameTimeoutMs` | `number` | `600000` | No | — | Codex WebSocket timeout between response frames, in milliseconds |
| `agent.mentorReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | `"default"` | ✓ Yes | — | Reasoning effort for the mentor model |
| `agent.mentorSamples` | `number` | `1` | No | — | Number of independent mentor answers to gather per consultation (1 = single answer) |
| `agent.mentorPool` | `array` | `[]` | ✓ Yes | — | Models consulted per mentor question, one answer each. When set, overrides agent.mentorSamples |
| `agent.useFlexServiceTier` | `boolean` | `false` | ✓ Yes | — | Use OpenAI Flex Service Tier to reduce costs (OpenAI only) |
| `agent.autoApproveReasoningEffort` | `none \\| minimal \\| low \\| medium \\| high \\| xhigh` | `"low"` | ✓ Yes | — | Reasoning effort for risky shell auto-approval reviews |
| `agent.decisionModel` | `string` | — | ✓ Yes | — | OpenRouter Decisions model shared by the approval fast path and failure-triage comparisons. For approval, only low/medium-risk, explicit/implied decisions at confidence 0.8 or higher can authorize execution; every other outcome falls back to the chore reviewer. Sends approval context plus failure evidence. Adds API charges |
| `agent.completionVerification` | `boolean` | `true` | ✓ Yes | — | Verify durable-goal completion before marking achieved (true\|false). Disable for operational rollback; applies at the next completion boundary. |
| `agent.verificationMaxRepairs` | `number` | `3` | ✓ Yes | — | Maximum autonomous completion-verification repairs per new task (0-10). Existing persisted tasks retain their original budget. |

## Subagents & Roles

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `agent.subagentExplorerReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort override for the explorer subagent. Falls back to agent.reasoningEffort when unset. |
| `agent.subagentWorkerReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort override for the worker subagent. Falls back to agent.reasoningEffort when unset. |
| `agent.subagentLibrarianReasoningEffort` | `default \\| none \\| minimal \\| low \\| medium \\| high \\| xhigh` | — | ✓ Yes | — | Reasoning effort override for the librarian subagent. Falls back to agent.reasoningEffort when unset. |
| `subagent.asyncSessionTtlMs` | `number` | `1800000` | ✓ Yes | — | How long completed async subagent sessions are retained in memory before eviction, in milliseconds |
| `subagent.asyncMessageCap` | `number` | `50` | ✓ Yes | — | Maximum number of user turns to retain in a persisted async subagent session |

## Shell & Sandbox

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `shell.timeout` | `number` | `120000` | ✓ Yes | — | Shell command timeout in milliseconds |
| `shell.backgroundTimeout` | `number` | `1800000` | ✓ Yes | — | Timeout for background shell jobs, in milliseconds. Capped: 0 or unbounded values are rejected. |
| `shell.maxOutputLines` | `number` | `1000` | ✓ Yes | — | Maximum lines of shell output to capture |
| `shell.autoApproveMode` | `off \\| auto \\| unattended \\| always` | `"off"` | ✓ Yes | `SHELL_AUTO_APPROVE_MODE` | Mode for tool approval; unattended never asks a person and refuses what the reviewer does not approve; always bypasses eligible permission prompts while preserving sandbox settings |
| `shell.showReview` | `boolean` | `false` | ✓ Yes | `TERM2_SHOW_REVIEW` | Show the reviewer assessment when asking for permission; does not grant permission |
| `shell.unattendedEscapeReview` | `boolean` | `false` | ✓ Yes | — | In unattended approval, let the reviewer approve running a command outside the sandbox. Off: such requests are refused |
| `sandbox.enabled` | `boolean` | `true` | ✓ Yes | `SANDBOX_ENABLED` | Enable sandbox mode for safer command execution (true\|false) |
| `sandbox.readPolicy` | `standard \\| strict` | `"standard"` | ✓ Yes | — | File read policy for sandbox (standard\|strict) |
| `sandbox.allowReadExtra` | `array` | `[]` | ✓ Yes | — | Additional paths allowed for sandbox file reads (comma-separated) |
| `sandbox.dockerHostControlProjects` | `array` | `[]` | ✓ Yes | — | Projects you allowed to control Docker on the host; remove a path to revoke its access (JSON array) |
| `sandbox.dockerHostControlRules` | `array` | `[]` | ✓ Yes | — | Docker subcommands you allowed for a project, as `docker exec @ /path`; remove an entry to ask again (JSON array) |
| `sandbox.allowNetworking` | `boolean` | `true` | ✓ Yes | — | Offer approval for new sandbox network destinations (true\|false) |

## Context & Compaction

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `agent.sessionRollover.enabled` | `boolean` | `true` | ✓ Yes | — | Remind the agent when context reaches milestones so it can plan a session rollover (true\|false) |
| `agent.sessionRollover.milestones` | `array` | `[200000,300000,400000]` | ✓ Yes | — | Context token milestones that trigger session rollover reminders (e.g. 200000, 300000, 400000) |
| `agent.sessionRollover.autoBrief` | `boolean` | `true` | ✓ Yes | — | Automatically pass the handoff brief into the new session upon rollover (true\|false) |
| `agent.contextCompaction.enabled` | `boolean` | `true` | ✓ Yes | — | Enable context compaction (true\|false) |
| `agent.contextCompaction.mode` | `native \\| auto \\| local` | `"auto"` | ✓ Yes | — | Context compaction strategy: native uses provider support only; auto prefers native then falls back to local; local always uses the application summarizer (native\|auto\|local; default auto) |
| `agent.contextCompaction.compactThreshold` | `number` | `0.8` | ✓ Yes | — | Context-window ratio for automatic context compaction (0-1, 0%-100%) |
| `agent.contextCompaction.compactThresholdTokens` | `number` | `null` | ✓ Yes | — | Optional raw-token ceiling for automatic context compaction (null or integer >=1000) |

## Tools & Permissions

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `tools.maxOutputChars` | `number` | `20000` | ✓ Yes | — | Maximum characters of one tool result that enters model context (at least 1000); larger results keep the start and end, and the full output is saved to a file |
| `tools.logFileOperations` | `boolean` | `true` | No | `LOG_FILE_OPERATIONS` | Log file operations to disk (true\|false) |
| `tools.shell.enabled` | `boolean` | `true` | ✓ Yes | — | Enable shell tools for the main agent (true\|false). Does not restrict subagents; applies on the next model request. |
| `tools.web.enabled` | `boolean` | `true` | ✓ Yes | — | Enable web_search and web_fetch tools for the main agent (true\|false). Does not restrict subagents; applies on the next model request. |
| `tools.fileRead.enabled` | `boolean` | `true` | ✓ Yes | — | Enable file read tools for the main agent (true\|false); applies on the next model request. |
| `tools.fileWrite.enabled` | `boolean` | `true` | ✓ Yes | — | Enable file edit tools for the main agent (true\|false). Does not restrict subagents; applies on the next model request. |
| `tools.memory.enabled` | `boolean` | `true` | ✓ Yes | — | Enable memory tools for the main agent (true\|false). Does not restrict subagents; applies on the next model request. |
| `tools.sessions.enabled` | `boolean` | `true` | ✓ Yes | — | Enable prior-session tools for the main agent (true\|false). Applies on the next model request. |
| `tools.skills.enabled` | `boolean` | `true` | ✓ Yes | — | Enable the activate_skill tool and skill catalog for the main agent (true\|false). Applies on the next model request. |
| `tools.mentor.enabled` | `boolean` | `true` | ✓ Yes | — | Enable the ask_mentor tool for the main agent (true\|false). Also requires a configured mentor model; applies on the next model request. |
| `tools.subagents.enabled` | `boolean` | `true` | ✓ Yes | — | Enable subagent delegation tools for the main agent (true\|false). Does not restrict the subagents themselves; applies on the next model request. |
| `tools.backgroundTasks.enabled` | `boolean` | `true` | ✓ Yes | — | Enable background task tools for the main agent (true\|false). Applies on the next model request. |
| `tools.userInteraction.enabled` | `boolean` | `true` | ✓ Yes | — | Enable the ask_user tool for the main agent (true\|false). Applies on the next model request. |
| `tools.codeContext.enabled` | `boolean` | `true` | ✓ Yes | — | Enable code-context tools for the main agent (true\|false). Applies on the next model request. |

## UI & Terminal

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `ui.historySize` | `number` | `1000` | No | — | Number of history items to keep |
| `ui.pasteThreshold` | `number` | `3000` | ✓ Yes | — | Max paste length before text is replaced by a placeholder |
| `ui.displayMode` | `standard \\| concise` | `"concise"` | ✓ Yes | — | Display mode for rendering conversation output |
| `ui.theme` | `auto \\| dark \\| light \\| high-contrast \\| mono` | `"auto"` | ✓ Yes | — | Colour theme; auto follows the terminal background and honours NO_COLOR |
| `ui.skin` | `classic \\| rail \\| cards \\| ledger \\| zen` | `"classic"` | ✓ Yes | — | Layout skin: how messages, tool calls, approvals and the status bar are drawn |
| `app.shellPath` | `string` | — | No | `SHELL, COMSPEC` | Path to shell executable |
| `app.activeProfileId` | `string` | `"builtin:bare"` | ✓ Yes | — | Active profile identifier (builtin:bare) |
| `app.mentorMode` | `boolean` | `false` | ✓ Yes | — | Legacy mentor mode flag (mapped to active profile) |
| `app.liteMode` | `boolean` | `false` | ✓ Yes | — | Legacy lite mode flag (selects the Bare profile) |
| `app.planMode` | `boolean` | `false` | ✓ Yes | — | Plan mode: read-only research and implementation planning (true\|false) |
| `app.orchestratorMode` | `boolean` | `false` | ✓ Yes | — | Delegate tool-backed work through subagents (true\|false) |
| `app.notifications` | `boolean` | `true` | ✓ Yes | — | Enable desktop notifications when the terminal is unfocused (true\|false) |
| `app.notificationsOnApproval` | `boolean` | `true` | ✓ Yes | — | Notify when the agent pauses awaiting tool-call approval (true\|false) |
| `app.notificationsOnComplete` | `boolean` | `true` | ✓ Yes | — | Notify when the agent finishes responding (true\|false) |
| `app.keepAwake` | `boolean` | `true` | ✓ Yes | `TERM2_KEEP_AWAKE` | Keep the computer awake while the agent, a background subagent or a shell command is running (true\|false) |
| `app.searchViaShell` | `string` | `"auto"` | ✓ Yes | — | Use shell commands (ripgrep/find) for codebase search instead of built-in tools; only `on` withholds them, `auto` matches `off` (auto\|on\|off) |

## Memory & Skills

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `memory.enabled` | `boolean` | `true` | ✓ Yes | — | Enable persistent memory across sessions (true\|false) |
| `memory.directory` | `string` | `platform data directory (Linux: ~/.local/share/term2-nodejs/memory; macOS: ~/Library/Application Support/term2-nodejs/memory; Windows: %LOCALAPPDATA%\term2-nodejs\Data\memory)` | No | — | Directory where memory files are stored (path) |
| `memory.contextBudgetChars` | `number` | `8000` | ✓ Yes | — | Character budget for the injected memory index (number) |
| `memory.searchDefaultLimit` | `number` | `10` | ✓ Yes | — | Default number of search results to return (number) |
| `memory.searchMaxLimit` | `number` | `50` | ✓ Yes | — | Maximum number of search results to return (number) |

## Logging & Debug

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `logging.logLevel` | `error \\| warn \\| info \\| security \\| debug` | `"info"` | ✓ Yes | `LOG_LEVEL` | Logging level (debug, info, warn, error) |
| `logging.disableLogging` | `boolean` | `false` | No | `DISABLE_LOGGING` | Disable all file logging (true\|false) |
| `logging.debugLogging` | `boolean` | `false` | No | `DEBUG_LOGGING` | Enable debug logging to disk (true\|false) |
| `logging.suppressConsoleOutput` | `boolean` | `true` | ✓ Yes | — | Suppress console output (true\|false) to avoid interfering with Ink UI |
| `debug.debugBashTool` | `boolean` | `false` | No | `DEBUG_BASH_TOOL` | Enable debug logging for the bash tool (true\|false) |

## SSH & Remote

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `ssh.enabled` | `boolean` | `false` | No | — | Enable SSH remote execution (true\|false) |
| `ssh.host` | `string` | — | No | — | SSH remote host |
| `ssh.port` | `number` | `22` | No | — | SSH remote port |
| `ssh.username` | `string` | — | No | — | SSH remote username |
| `ssh.remoteDir` | `string` | — | No | — | SSH remote directory |

## Web Search

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `webSearch.provider` | `string` | `"exa"` | ✓ Yes | `WEB_SEARCH_PROVIDER` | Web search provider (exa, tavily, firecrawl, searxng) |
| `webSearch.tavily.apiKey` | `string` | — | ✓ Yes | `TAVILY_API_KEY` | Tavily search API key |
| `webSearch.exa.apiKey` | `string` | — | ✓ Yes | `EXA_API_KEY` | Exa search API key (optional; uses Exa MCP without a key) |
| `webSearch.firecrawl.apiKey` | `string` | — | No | `FIRECRAWL_API_KEY` | Firecrawl API key |
| `webSearch.firecrawl.baseUrl` | `string` | — | No | `FIRECRAWL_BASE_URL` | Firecrawl API base URL |
| `webSearch.searxng.baseUrl` | `string` | — | No | `SEARXNG_BASE_URL` | SearXNG base URL |

## Hooks & Environment

| Key | Type | Default | Runtime Modifiable | Environment Variable | Description |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `verifier.model` | `string` | `""` | ✓ Yes | — | Independent verifier model ID; empty uses the session model and provider |
| `enable_agent_workflow` | `boolean` | `false` | No | — | Enable bounded JavaScript workflows that coordinate concurrent read-only agents (true\|false) |
| `environment.nodeEnv` | `string` | — | No | `NODE_ENV` | Node environment (development\|production\|test) |
| `externalAgents.antigravity.enabled` | `boolean` | `false` | No | — | Offer Google Antigravity (agy) as a subagent executor |
| `externalAgents.antigravity.command` | `string` | `"agy"` | No | — | The Antigravity CLI binary; Term2 supplies its arguments |
| `externalAgents.antigravity.defaultModel` | `string` | `"gemini-4-neon"` | No | — | The Antigravity model a role runs on |
| `externalAgents.antigravity.confinement` | `required \\| preferred` | `"required"` | No | — | required: offer Antigravity only where it can be contained; preferred: fall back to supervised runs |
| `externalAgents.antigravity.env` | `map of string to string` | `{}` | No | — | Extra environment variables for the agy process |
| `externalAgents.claude.enabled` | `boolean` | `false` | No | — | Offer Claude Code as a subagent executor |
| `externalAgents.claude.command` | `string` | `"claude"` | No | — | The Claude Code CLI binary; Term2 supplies its arguments |
| `externalAgents.claude.defaultModel` | `string` | `"sonnet"` | No | — | The Claude model a role runs on (an alias or a model ID) |
| `externalAgents.claude.confinement` | `required \\| preferred` | `"required"` | No | — | required: offer Claude Code only where it can be contained; preferred: fall back to supervised runs |
| `externalAgents.claude.env` | `map of string to string` | `{}` | No | — | Extra environment variables for the claude process (never a key or token) |
| `hooks.user.enabled` | `boolean` | `true` | ✓ Yes | — | Load trusted user hooks from ~/.term2/hooks (true\|false) |
| `hooks.project.enabled` | `boolean` | `false` | ✓ Yes | — | Discover project hooks when the project root is trusted (true\|false) |
| `hooks.trustedProjectRoots` | `array` | `[]` | No | — | Canonical project roots trusted to load hooks (JSON array) |
| `hooks.includeUserText` | `boolean` | `false` | ✓ Yes | — | Include user turn text in hook payloads (true\|false) |
| `hooks.includeToolArguments` | `boolean` | `false` | ✓ Yes | — | Include full tool arguments in hook payloads (true\|false) |
| `hooks.includeToolResults` | `boolean` | `false` | ✓ Yes | — | Include full tool results in hook payloads (true\|false) |
| `hooks.timeoutMs` | `number` | `5000` | ✓ Yes | — | Maximum time to await one hook callback in milliseconds |
