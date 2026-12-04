---
title: Subagents
description: Subagent roles, model settings, and background tasks.
---

The assistant can delegate parts of a task to subagents, each in a separate conversation. Ask for the work you want done and describe any boundaries. For example:

> Use subagents to investigate the login failure and review the proposed fix. Keep the investigation read-only.

The assistant chooses how to delegate. An explorer can investigate without editing files; a worker can edit and run tests. Review the results and any file changes as you normally would. Tool approvals and workspace boundaries still apply.

<a id="background-task-manager-ctrlg"></a>

## Follow or stop a task

Press `Ctrl+G` to open the Background Task Manager. Select a task with the arrow keys and press `Enter` to inspect its output. To move a foreground task to the background, select it and press `b` then `Enter`; to request that a running background task stop, press `x` then `Enter`. Close the manager with `Ctrl+G` or `Escape`.

<a id="background-check-ins"></a>

term2 checks background tasks periodically and notifies the parent agent when one finishes or needs input.

## Choose models for delegated work

Use `/settings` to configure the model and provider tiers described below. The role determines which tier and permissions a subagent receives.

## Subagent Roles

The role sets the subagent’s default model and tool permissions.

### 1. Explorer
- **Purpose**: Find files and symbols, and trace dependencies.
- **Permissions**: Read-only (`canRead: true`, `canWrite: false`, `canSearchWeb: true`, `canRunShell: true`).
- **Safety**: Restricted to read operations and non-destructive shell commands (`rg`, `fd`, `git status`).
- **Default Model Tier**: `agent.cheapModel` (fast and token-efficient).

### 2. Worker
- **Purpose**: Edit files and run tests.
- **Permissions**: Read/Write (`canRead: true`, `canWrite: true`, `canRunShell: true`).
- **Safety**: Sandboxed to the workspace root. Supports Git worktree isolation to keep experimental work separate from the main branch.
- **Default Model Tier**: `agent.balancedModel`.

### 3. Mentor
- **Purpose**: Answer design questions and review code.
- **Permissions**: Advisory only (`canRead: false`, `canWrite: false`, `canRunShell: false`).
- **Safety**: The assistant calls `ask_mentor` to get a recommendation.
- **Model**: not a tier pool. Each `agent.mentorPool` entry (up to 8) is consulted; with no pool, `agent.mentorSamples` repeats the default mentor model.

### 4. Librarian
- **Purpose**: Persistent memory management, domain documentation indexing, and cross-session retrieval.
- **Permissions**: Memory tools and skills only. No general filesystem or shell access.
- **Default Model Tier**: `agent.cheapModel`.

### 5. Reviewer
- **Purpose**: Review a change, plan, or design. The reviewer reads and searches the code it judges itself, and can ask explorers for broad evidence sweeps.
- **Permissions**: Read-only workspace tools, no shell or web access, and delegation limited to bounded read-only explorers; the reviewer does not edit the workspace.
- **Default Model Tier**: `agent.smartModel`.

## Model Capability Tiers

Subagent roles are mapped to configurable tiers in your settings:

- **`agent.smartModel` / `agent.smartProvider`**: High-reasoning model for complex architecture, mentor advisory, and planning.
- **`agent.balancedModel` / `agent.balancedProvider`**: General implementation model for code writing and edits. Multiple models form a round-robin pool for subagent spawns.
- **`agent.cheapModel` / `agent.cheapProvider`**: Fast, lightweight model for high-volume searches and indexing. Multiple models form a round-robin pool for subagent spawns.
- **`agent.choreModel` / `agent.choreProvider`**: Narrow utility model for auto-approval evaluation.

Pool values are configured in the settings UI or as arrays in the corresponding tier settings. Non-subagent consumers use the first configured model.

## Run subagents on Claude Code or Antigravity (optional)

Explorer, reviewer and worker subagents can run on another coding agent instead of a model term2 calls directly. Two are supported: Claude Code (`claude`) and Google Antigravity (`agy`). Both are off by default, and nothing changes until you enable one and route a tier to it.

term2 starts your own installed and signed-in binary. A Claude Code subagent uses your Claude subscription, and its usage is recorded as subscription spend rather than API cost. The external agent's tool requests come back to term2 and go through your approval mode, the same as a native subagent's.

**Requirements**

- Linux. With `confinement` set to `required` (the default), term2 offers an executor only where it can contain the process, and containment is verified on Linux only. `preferred` falls back to supervised runs where containment is unavailable.
- For Claude Code, the Agent SDK installed beside term2. term2 does not ship it:

  ```bash
  npm install -g @anthropic-ai/claude-agent-sdk@0.3.333 --os=none
  ```

  The version must match exactly. `--os=none` skips the SDK's bundled 414 MB `claude` binary, which term2 never runs.

**Set it up**

1. Enable the executor in `settings.json` (these settings are not runtime-modifiable, so restart term2 afterwards):

   ```json
   {
     "externalAgents": {
       "claude": { "enabled": true }
     }
   }
   ```

   Use `antigravity` in place of `claude` for Antigravity. `command` and `defaultModel` are optional; see [settings](/term2/reference/settings/).

2. Route a tier to it by adding an entry with `"provider": "claude"` (or `"antigravity"`) to `agent.smartModel`, `agent.balancedModel` or `agent.cheapModel`:

   ```json
   {
     "agent": {
       "balancedModel": [{ "provider": "claude", "model": "sonnet" }]
     }
   }
   ```

   Subagent spawns take turns across a tier's pool, so you can mix external and native entries. Only explorer, reviewer and worker spawns use an external entry; other consumers of the tier use its first native entry.

3. Check the setup:

   ```bash
   term2 doctor claude
   term2 doctor antigravity
   ```

   Each prints one line per check and exits 1 if any check fails. Add `--no-live` to skip the live checks.
