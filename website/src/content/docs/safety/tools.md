---
title: Agent Tools
description: Tools for reading and editing files, running shell commands and JavaScript, and searching the web.
---

Ask term2 for the task you want to complete; it chooses available tools to read files, make changes, run commands, or search the web. You can review tool calls and their output in the conversation. Tool availability depends on the session, and tools follow its approval and sandbox settings. See [approvals](/term2/safety/approvals/) and [shell sandbox](/term2/safety/sandbox/) for the controls.

For example, ask “Find where this error is reported, explain the cause, and suggest a fix.” To have term2 make the change, include that in your request and specify how you want it checked. The lists below are a reference for the tools it may use.

## Filesystem Tools

- **`read_file`**: Reads file contents with support for line-number ranges (`start_line` and `end_line`, inclusive and 1-based) and size bounds.
- **`apply_patch`**: Applies unified patches to files with preview.
- **`search_replace`**: Replaces a block of text in a file.
- **`create_file`**: Creates a new file in the workspace (or overwrites an existing file if explicitly approved).
- **`glob`**: Finds files and directories using glob patterns (uses `fd` when installed).
- **`grep`**: Performs regex or literal text searches across files (uses `ripgrep` when installed).
- **`read_code_outline`**: Lists symbols such as classes, functions, and interfaces.
- **`code_context_search`**: Searches code symbols and definitions across the codebase.

## Shell Execution

- **`shell`**: Executes shell commands within the active sandbox policy. Commands that read or write outside approved boundaries prompt for explicit confirmation.
- **Background Shell Jobs**: Long-running commands can run detached in the background:
  - `get_shell_job`: Check running state, exit codes, and output byte counts.
  - `monitor_shell_job`: Attach an output watch that delivers matching lines as notifications.
  - `cancel_shell_job`: Terminate background jobs gracefully or forcefully.
  - `cancel_shell_monitor`: Stop an output watch.

## Sandboxed JavaScript Execution (`run_code`)

- **`run_code`**: Executes JavaScript in a sandboxed V8 context directly inside the Node.js process.
- **Nested Tool Invocation**: Inside a `run_code` script, the agent can call other tools programmatically via `await tools.<toolName>(args)`.
- **Tool Approvals in Code**: Nested read-only tool calls run automatically, while actions requiring approval prompt the user before continuing.
- **Script Isolation**: Scripts execute in an isolated environment without access to process globals or host credentials.
- **Nested Shell Commands**: Scripts can invoke `tools.shell` with the same sandbox constraints, approvals, timeouts, and job tracking as top-level shell calls.
- **JSON Inputs**: Pass structured data separately from the script source with the `inputs` parameter; values are available through the script's `inputs` binding.
- **Result Contracts**: Every scriptable tool declares its scripted return contract. Compact entries include return-shape guidance, and `tools.describe` exposes the full contract before invocation.
- **Nested Trace**: Tool calls made by a script are shown in the conversation and remain subject to the active approval policy.

## User & Advisory Tools

- **`ask_user`**: Asks clarifying questions to the user with an interactive prompt and selectable choices.
- **`ask_mentor`**: Consults the higher-tier mentor model for architectural guidance or code review.
- **`activate_skill`**: Loads instructions from a skill’s `SKILL.md` file.
- **`list_models`**: Discovers available models and registered providers with pagination, credential readiness, and local session usage stats.

## Web Research

- **`web_search`**: Search the web through Exa, Tavily, Firecrawl, or SearXNG. With no provider chosen and no search key or URL set, it uses Exa's hosted endpoint, which needs no setup but is rate-limited. If you set a Tavily, Firecrawl, or SearXNG key or URL, that provider is used instead; `webSearch.provider` overrides both. An `EXA_API_KEY` raises Exa's limits.
- **`web_fetch`**: Fetch and extract content from a URL.
