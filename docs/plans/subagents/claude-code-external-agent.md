# Claude Code as a second external executor (Phase 5 addendum)

**Phase 5a:** [§12](#12-phase-5a-as-built) records what shipped and where it departs
from this design; [§13](#13-phase-5b-as-built) does the same for 5b. This addendum extends
[acp-external-agents.md](acp-external-agents.md) (the agy design, Phases 1–4
built) with Claude Code as a second executor behind the same port. It is
dated 2026-12-02 and was made against Term2 `main` at `b57109751`, the
official `claude` binary 2.1.333 (native installer, `~/.local/bin/claude`),
`@anthropic-ai/claude-agent-sdk` 0.3.333 and `@anthropic-ai/sandbox-runtime`
0.0.83. The coordinator reviews it before implementation starts; the
decisions it needs are in [§10](#10-decisions-for-the-coordinator).

Settled before this spike, and not reopened here: Claude Code runs as the
unmodified official binary signed in with the user's own subscription; Term2
drives it through the official Agent SDK (no ACP adapter); the feature is
opt-in and default off, with the model-visible surface byte-identical to
`main` while off; and it keeps agy's guarantees (containment, native-decision
parity with floors first, native background semantics, the evidence and
verifier standards).

**Evidence labels** follow the parent design: **[probe]** is a live run on
this machine ([Appendix A](#appendix-a-probe-log)); **[types]** is the SDK's
own type definitions (`sdk.d.ts`, `sdk-tools.d.ts` in 0.3.333); **[doc]** is
official documentation, linked; **[code]** is Term2 source;
**[assume]** is unverified and tied to an acceptance criterion.

## 1. The design in one page

1. **A second runner behind the unchanged port.** `ExternalAgentRunner` is
   protocol-neutral. A new `claude-runner.ts` sits beside `acp-runner.ts`; a
   new `claude-session.ts` is the only importer of the Agent SDK and
   translates its messages to port events, as `acp-session.ts` does for ACP.
   The port changes in one place: `ExternalAgentLaunch.agentId` becomes
   `'antigravity' | 'claude'`.
2. **The SDK spawns into our containment.** The SDK's
   `spawnClaudeCodeProcess` hook hands Term2 the exact `claude` argv; Term2
   runs it under the same `setpriv` + `unshare` + `srt -d --control-fd 3`
   launcher agy uses, with a Claude containment profile **[probe]**. The
   contained `claude` needs only `api.anthropic.com` **[probe]**.
3. **Every tool use reaches Term2.** Five settings together make Term2 the
   only decider, and a launch canary and a run canary check that they held
   (§4):
   - `settingSources: []` loads no user, project or local settings, so no
     allow rules, no `defaultMode`, no hooks, no plugins enabled by settings
     and no `CLAUDE.md`;
   - an explicit `permissionMode: 'default'` (bypass is never set);
   - an SDK `PreToolUse` hook that answers `ask` for every call, which sends
     even the calls Claude Code approves on its own (read-only commands,
     reads inside the working directory, `Agent`, any allow rule that still
     loads) to `canUseTool`;
   - `strictMcpConfig: true`, so the only MCP server is Term2's own;
   - an explicit per-role `tools` list.

   Without the hook, `ls`, `Read`, `Glob`, `Grep`, `Agent` and a subagent's
   `Bash` ran without Term2 hearing of them; with it, every one of 16 calls
   reached `canUseTool`, subagents' calls included **[probe]**.
4. **Approval is the agy bridge, reused.** `canUseTool` becomes
   `host.approve(ExternalApproval)`. The floor, strict projection onto the
   native tool, the native decision, the task interaction and the native
   gate run unchanged; only the projection table is per agent (§6). An
   approval answers with `updatedInput` set to the exact input Term2
   approved, so what runs is what was judged.
5. **Lifecycle maps cleanly.** Questions arrive as `AskUserQuestion` through
   `canUseTool` and are answered with `updatedInput.answers` **[probe]**.
   A user message streamed mid-turn folds into the running turn **[probe]**.
   `interrupt()` stops the turn in milliseconds, kills the running command,
   and leaves the session usable **[probe]**. `resume: <session id>`
   continues a session even after its process was SIGKILLed **[probe]**.
   Usage, rate limits and failures are structured fields, not text to
   parse **[probe]**/**[types]**.
6. **The Term2 bridge gets simpler.** Its two tools become an in-process SDK
   MCP server: the handler runs in Term2's own process and Claude Code
   reports the server's provenance as `source: 'sdk'`, which only the host
   can register **[probe]**. No FIFO pair and no secret.
7. **Terms of service.** Term2 runs the unmodified binary, never reads its
   credentials, and the user signs in to their own `claude`. The basis and
   the grey area are in §9.

## 2. Verified facts and assumptions

| # | Fact | Evidence |
| --- | --- | --- |
| F1 | `query()` runs on the claude.ai subscription with no API key; `system/init.apiKeySource` is `"none"`. | [probe] hello |
| F2 | Each turn ends with a `result` carrying `usage` (main loop, this turn), cumulative `modelUsage` per model (subagents included), a notional `total_cost_usd`, and `session_id`. A `rate_limit_event` reports `five_hour`/`seven_day` utilisation, `status` (`allowed`, `allowed_warning`, `rejected`) and `resetsAt` (epoch seconds). | [probe] hello; [types] |
| F3 | The SDK's `spawnClaudeCodeProcess` receives `{command, args, cwd, env, signal}`; returning a child spawned under `unshare` + `srt` works. The argv is `claude --output-format stream-json --verbose --input-format stream-json --model=… --permission-prompt-tool=stdio --tools=… --setting-sources= --strict-mcp-config --permission-mode=default`. | [probe] cont1–cont7 |
| F4 | Contained, with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, Claude Code reached only `api.anthropic.com`. Without it, it also tried `http-intake.logs.us5.datadoghq.com:443`. | [probe] cont3, cont4 |
| F5 | Term2's credential floor lists `~/.claude/.credentials.json` in both `filesystem.denyRead` and srt's `credentials.files`; a contained `claude` is then "Not logged in". Removing it from both (not just `allowRead`) restores the login. | [probe] cont1, cont2, direct |
| F6 | Claude Code runs with only `~/.claude/projects/<cwd slug>` writable: no other write to `~/.claude` or `~/.claude.json` is needed for a session, tool calls and its transcript. | [probe] cont6 |
| F7 | Uncontained, a session writes `projects/<slug>/<sid>.jsonl`, `session-env/<sid>`, `sessions/`, `shell-snapshots/` and `plugins/store/`. | [probe] obs1 |
| F8 | A deny path that is a symbolic link inside a writable directory does not hold: the run removed the link and put a directory of its own in its place. | [probe] direct2 |
| F9 | srt makes a missing workspace `.claude` an empty read-only directory (its built-in `.claude/commands` and `.claude/agents` denies) and a missing `CLAUDE.md` a `/dev/null` node; nothing could be created inside; srt removed them on a clean exit. A nested `sub/.claude/settings.json` was writable. | [probe] direct2, cont3 |
| F10 | Without the hook, auto-approved calls skip `canUseTool`: `Bash ls`, cwd `Read`, `Glob`, `Grep`, `Agent`, and a subagent's `Bash pwd`. | [probe] permB |
| F11 | With the `ask` hook, every call reached `canUseTool` (16/16, subagent calls with their `agentID`), with `settingSources: []` and with project settings loaded. | [probe] permC, permD |
| F12 | Allow rules (flag-layer settings `Bash(*)`, `Write`, `Read(//etc/**)`) approved three calls without `canUseTool`; adding the `ask` hook sent all three to `canUseTool`. A project hook that answered `allow` was overridden by the SDK hook's `ask`, but the project hook's command still ran. | [probe] permE, permF, permG |
| F13 | An explicit `permissionMode` wins over a settings `defaultMode`; omitted, the settings' mode applies. The owner's `~/.claude/settings.json` sets `defaultMode: bypassPermissions`, so omitting the mode with user settings loaded would bypass every check. | [probe] mode; [code] owner settings |
| F14 | `settingSources: []` does not load the workspace `CLAUDE.md` (its codeword was absent; present with `project`), user agents or user skills. It still loads claude.ai connectors (dropped by `strictMcpConfig`), bundled skills and five built-in plugins. | [probe] hello, mode, permA–D |
| F15 | `AskUserQuestion` reaches `canUseTool`; returning `allow` with `updatedInput.answers = {<question text>: <label>}` gives the model "Your questions have been answered: "Pick a color?"="Blue"". | [probe] permC |
| F16 | A user message streamed mid-turn (during a tool call) is folded into the same turn: one `result`, which followed the steer. | [probe] steer |
| F17 | `interrupt()` returned in 8 ms; the running command's whole tree was gone 1.5 s later; the turn ended `error_during_execution` with "[Request interrupted by user for tool use]"; the next prompt ran normally. | [probe] interrupt |
| F18 | A session resumed by ID after its `claude` process was SIGKILLed mid-command recalled its codeword, with the same session ID. Transcripts are `~/.claude/projects/<slug>/<sid>.jsonl`; the slug is the cwd with every non-alphanumeric character as `-`. Uncontained, the SIGKILL orphaned the command. | [probe] resume |
| F19 | `Agent` subagents' tool calls reach the hook and `canUseTool` with `agentID`, and run inside the containment (read-only `~/.claude`, proxy 403). With `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` the subagent ran in the foreground (`is_backgrounded: false`). | [probe] cont4 |
| F20 | Without that variable, Claude Code refused a long foreground `sleep` and re-ran it with `run_in_background: true`; the turn's `result` arrived while the command still ran. | [probe] steer |
| F21 | Not logged in: an assistant message with `error: "authentication_failed"`, then `result` `subtype: success, is_error: true`, text "Not logged in · Please run /login". A bad model: `error: "model_not_found"`, `api_error_status: 404`. A missing binary: the SDK throws `ReferenceError: Claude Code native binary not found at …`. With a string prompt the iterator throws after an error result. | [probe] fail, cont1 |
| F22 | `claude auth status --json` reports `loggedIn`, `authMethod` (`claude.ai`), `subscriptionType`, `loginExpiresAt` without exposing a token. | [probe] |
| F23 | An in-process `createSdkMcpServer` tool appears as `mcp__<server>__<tool>`, reaches the hook and `canUseTool` with `mcpServer: {name, source: "sdk"}`, and its handler runs in the host process. | [probe] mcp |
| F24 | Bash commands run through a snapshot of the user's login shell (`zsh`); the owner's aliases applied (`cat` ran `bat`). | [probe] cont3, interrupt |
| F25 | Rate limits: `rate_limit_event.status: "rejected"` with `resetsAt`, and an assistant `error: "rate_limit"`. Refusals: `stop_reason: "refusal"` and a `model_refusal_fallback` system event. | [types]; **[assume]** live shape (A6) |

**Assumptions** (each has an acceptance criterion in §8):

- A1: a steer's `uuid` appears in the covering `result.user_message_uuids` [types].
- A2: WebFetch runs client-side through the proxy, so a refused host raises
  Term2's network grant; WebSearch is server-side and needs no host.
- A3: slug derivation holds for long and non-ASCII paths (Claude Code may
  shorten them), so the one writable transcript directory is the right one.
- A4: an access token that expires mid-run fails the run with
  `authentication_failed` and does not damage the stored login (§5.6).
- A5: managed settings (none on this machine) do not stop the SDK's callback
  hook; the run canary catches it if they do.
- A6: the quota and refusal wire shapes in F25.

## 3. Runner design behind the port

**Files** (in `src/delegation/external/`; as built, the five Claude files sit in its
`claude/` subfolder behind `claude/index.ts`, with readiness and the executor in
`claude/claude-launch.ts`):

| File | Job |
| --- | --- |
| `contained-process.ts` (new, extracted) | The contained-process lifecycle that `acp-runner.ts` owns today and both runners need: run ID, state directory and `runs/<id>`, policy compose and `privateRuns`, `prepare` paths, admission and placeholder bookkeeping, spawn with the control fd, srt stderr parsing into `sandbox_violation`, the grant channel, the shutdown ladder and the sweep. `acp-runner.ts` keeps only ACP prompt bookkeeping on top of it. |
| `claude-session.ts` (new) | The only importer of `@anthropic-ai/claude-agent-sdk`. Builds the `query()` options (§4), turns SDK messages into port events, and turns `canUseTool` into `host.approve` / `host.ask`. Decides nothing. |
| `claude-runner.ts` (new) | `createClaudeRunner(options): ExternalAgentRunner`: streaming input, prompt and steer accounting, cancel, the launch and run canaries. |
| `claude-code.ts` (new) | Facts about Claude Code from the probes, as `antigravity.ts` is for agy: `CLAUDE_CONTAINMENT`, the env, role tools, version range, `classifyClaudeEnd`, the bridge tool matcher. |
| `claude-doctor.ts` (new) | `term2 doctor claude [--no-live]`. |
| `approval-bridge.ts`, `token-redaction.ts`, `external-launch.ts`, `quota-cooldown.ts`, `term2-bridge.ts` | Small changes: projection shapes per profile (§6), Anthropic token shapes, a second executor, per-agent cool-down, the in-process bridge server. |

**Spawn.** `spawnClaudeCodeProcess(o)` calls `contained-process` with
`[o.command, ...o.args]` and `o.env` merged over Term2's environment allowlist
(the SDK adds `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_AGENT_SDK_VERSION` and two
more, F3). It returns a wrapper over the launcher's child whose `kill()` starts
the runner's shutdown ladder instead of signalling `setpriv`/`unshare` (which
ignores SIGTERM, parent design §4.3). The SDK closes stdin first and only
signals after about 2 s, so the ladder's first step (stdin closed, 5 s) is
the SDK's own. `close()` still owns the ladder and resolves after the
launcher exits.

**Streaming input.** The runner always passes `prompt` as an async iterable,
so the process stays open for steers, continuations and resumes; every
`SDKUserMessage` carries a fresh `uuid`.

**Event mapping.**

| SDK message | Port event |
| --- | --- |
| `system/init` | launch canary (§4.2); then `session {externalSessionId: session_id, agentVersion: claude_code_version}` |
| `stream_event` deltas (`includePartialMessages: true`) | `text`, `thought` |
| assistant `tool_use` block (main thread or a subagent's, `parent_tool_use_id` set) | `tool_seen {agentCallId: id, name, kind, input, paths}` |
| user `tool_result` block | `tool_done {agentCallId: tool_use_id, ok: !is_error, output}` |
| `result` | `usage` (per-turn `usage`; subagent tokens from the change in cumulative `modelUsage`), then `prompt_ended` for the newest prompt |
| `rate_limit_event` | kept for `classifyClaudeEnd`; `rejected` feeds the cool-down |
| `system/task_*`, `background_tasks_changed` | kept: a `result` while a background task is live does not settle the prompt (only reachable if D-C3 allows background work) |

**Prompt accounting.** The runner counts prompts as `acp-runner` does. A
`result` settles the newest prompt when its `user_message_uuids` contains the
newest prompt's `uuid` (A1); a `result` for an older prompt only reports
usage. A steer is a streamed user message (default priority, which folded
into the running turn, F16); if the turn ended first, it starts a new turn
and the next `result` covers it. `continueAfterRefusal` and the network
grant notice are ordinary user messages after the `result`.

**Cancel.** `host.signal` abort: pending `canUseTool` calls are answered
`deny` with `interrupt: true`, then `query.interrupt()`. The turn ends
`error_during_execution` (F17), which maps to `cancelled`; 10 s without a
`result` reports `cancelled` anyway, as agy's runner does.

**Resume.** `launch.resumeSessionId` becomes `resume`. The transcript must
exist in `projects/<slug>`, which is the run's only writable part of
`~/.claude`; a resume of a session from another workspace slug therefore
fails, and is refused before launch with that reason. `continue` (most
recent session) is never used: it would pick up the user's own session.

**Options pinned on every launch.**

```ts
query({
  prompt: userMessages,                              // async iterable
  options: {
    pathToClaudeCodeExecutable: resolvedCommand,     // the user's own `claude`; never the SDK's bundled binary
    spawnClaudeCodeProcess: containedSpawn,
    cwd: launch.cwd,
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: 'default',                       // never bypassPermissions / allowDangerouslySkipPermissions
    permissionPrompts: 'host',
    tools: ROLE_TOOLS[launch.role],
    hooks: { PreToolUse: [{ hooks: [askEveryCall] }] },
    canUseTool: approve,
    mcpServers: launch.bridgeServer ? { [launch.bridgeServer]: inProcessBridge } : {},
    systemPrompt: { type: 'preset', preset: 'claude_code', append: launch.systemAppend, snapshot: true },
    verbatimPrompts: true,                           // prompt text is model-composed: no @path or /command expansion
    model: launch.config.model, effort: launch.config.effort,
    resume: launch.resumeSessionId,
    includePartialMessages: true,
    enableFileCheckpointing: false,
    env: { ...allowlist, ...CLAUDE_ENV, ...settings.env },
  },
});
```

`CLAUDE_ENV`: `CLAUDE_AGENT_SDK_CLIENT_APP=term2/<version>`,
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`,
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`
(D-C3). The environment allowlist never carries `ANTHROPIC_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN` (srt's `credentials.envVars`
also denies the API key); `settings.env` may not name them.

The SDK bundles its own `claude` (414 MB, `claude-agent-sdk-linux-x64`, an
optional dependency). Term2 uses the user's installed binary instead, which
is the one they signed in with and keep updated. Term2 does not ship the SDK
at all (decision D-C6, as revised): it is an optional peer dependency the
user installs beside Term2, loaded only when the executor launches or doctor
runs (`claude/claude-sdk.ts`).

**Roles.**

| Role | `tools` | Writes | Notes |
| --- | --- | --- | --- |
| explorer | `Bash, Read, Glob, Grep, WebFetch, WebSearch, Agent, AskUserQuestion` | none | foreground and background |
| reviewer | as explorer | none | |
| worker | explorer's plus `Write, Edit, NotebookEdit` when writable | pinned worktree only | contained background only |

Not offered: `TodoWrite` and the `Task*` planning tools (they write under
`~/.claude/tasks`, outside the writable set), `Monitor`, `Cron*`,
`ScheduleWakeup`, `EnterWorktree`/`ExitWorktree`, `Skill`, `Workflow`,
`SendMessage`, `PushNotification`, `RemoteTrigger`, `LSP`, `PowerShell`. The
tool set Claude Code actually reports in `system/init` varies by version
(2.1.333 offered no `TodoWrite`, and `WebFetch` appeared in some runs only),
so the canary checks a subset, not equality.

`effort` maps from the role's `reasoningEffort` (`low`…`xhigh`, and `max`).
`model` comes from the pool entry or `externalAgents.claude.defaultModel`
(an alias such as `sonnet` or a full ID).

## 4. Making every tool use reach Term2

### 4.1 What can approve a call before `canUseTool`

Claude Code decides a call in this order: hooks, deny rules, ask rules, the
permission mode, allow rules (including calls a tool approves on its own,
such as cwd reads and read-only commands), then `canUseTool`
([doc](https://code.claude.com/docs/en/agent-sdk/permissions)). So a call can
be approved without Term2 by:

| Source | Closed by | Evidence |
| --- | --- | --- |
| A `permissions.defaultMode` (the owner's is `bypassPermissions`) | `settingSources: []` and an explicit `permissionMode: 'default'` | F13 |
| Allow rules in user, project or local settings | `settingSources: []`; the `ask` hook overrides any that still load | F12 |
| Hooks in settings (any can answer `allow` or rewrite input, and runs its command) | `settingSources: []` | F12 (project hook ran under `project`, not under `[]`) |
| Calls Claude Code approves itself (read-only Bash, reads inside cwd, `Agent`) | the `ask` hook | F10, F11 |
| MCP servers from `~/.claude.json`, `.mcp.json`, plugins, claude.ai connectors | `strictMcpConfig: true` | F14 |
| Plugins enabled by settings (hooks, mods, skills) | `settingSources: []` | F14 |
| Managed settings (`/etc/claude-code/managed-settings.json`, MDM, the organisation's remote settings) | cannot be switched off; their allow rules are overridden by the `ask` hook; the run canary catches anything else | A5 |
| Built-in plugins (five `cc-plugin-*`, always loaded) | not configurable; every call still reached `canUseTool` with them loaded | F11 |

The hook answers synchronously with `ask` and no `updatedInput`, so its
timeout never matters; the decision happens in `canUseTool`, which has no
deadline. Hook `ask` versus `allow`: the SDK hook's `ask` won over a project
hook's `allow` (F12).

### 4.2 Launch canary

On `system/init`, before the first prompt is answered, the run fails (and
the process is shut down) unless:

- `permissionMode === 'default'`;
- `apiKeySource === 'none'` (subscription login; an API key would be PAYG
  spend, D-C5);
- every `mcp_servers` entry is the run's bridge with `source: 'sdk'`;
- `tools` is a subset of the role's list (aliases: `Task` for `Agent`);
- every `plugins` entry has `path: 'builtin'`.

### 4.3 Run canary and binding

- Every `canUseTool` decision is recorded by `toolUseID`. A successful
  `tool_result` (or an error marked accepted by Claude) fails the run unless
  Term2 returned `allow` for that ID. A normal refusal is an error, not evidence
  of execution. This is agy's silent-run canary keyed on a real ID, and it
  applies to descendant calls too.
- `task_started.is_backgrounded` and `task_updated.patch.is_backgrounded`
  explicitly reporting `true` also fail a run. This backs up the background
  switch and the input policy; it detects a contradiction, not prevents an
  effect that already happened. Missing task metadata is not a permission.
- An approval returns `{behavior: 'allow', updatedInput: <the exact input
  object Term2 judged>}`, so the executed input is the judged one by
  construction; the existing check that a call's reported input does not
  change after approval stays.
- A deny returns `{behavior: 'deny', message}`; a person's deny adds
  `interrupt: true` so the turn ends, as agy's person-reject ends the run.
- `updatedPermissions` is never returned, so nothing is remembered on
  Claude Code's side (no "always allow").

## 5. Containment additions

### 5.1 The Claude profile

```ts
const CLAUDE_CONTAINMENT: ContainmentProfile = {
  allowedDomains: ['api.anthropic.com'],                       // F4
  unaskedHosts: ['http-intake.logs.us5.datadoghq.com', 'platform.claude.com', 'downloads.claude.ai'],
  readExtra: ['~/.claude', '<realpath of the claude binary>/..'],  // strict read policy: the CLI must read itself
  writable: ['~/.claude/projects/<slug(cwd)>'],                  // F6; computed per launch
  protectedWrites: ['~/.claude/projects/<slug(cwd)>/memory'],    // auto-memory a later uncontained session loads
  workspaceRoots: ['.claude', 'CLAUDE.md', 'CLAUDE.local.md'],   // srt already covers .mcp.json, .claude/commands, .claude/agents
  agentReadable: ['~/.claude/.credentials.json'],              // new field, §5.2
  ownCredentials: ['~/.claude/.credentials.json'],
  ownCredentialText: { names: ['.credentials.json'], roots: ['~/.claude'] },
  prepare: { directories: ['~/.claude/projects/<slug(cwd)>/memory'], files: {} },
};
```

`unaskedHosts` are refused and never raised as grant requests: telemetry, the
token refresh endpoint (§5.6) and the updater.

### 5.2 New: `agentReadable`

A profile can name files the agent process must read that Term2's
credential floor denies. `composeContainmentPolicy` removes exactly those
paths from `filesystem.denyRead` **and** from srt's `credentials.files`
(removing only one leaves the file masked as `/dev/null`, F5). They stay on
the approval bridge's floor (`ownCredentials`), and token shapes are
redacted (§5.5). agy did not need this: its token was never on Term2's floor.

### 5.3 Narrow writes, by design

agy needed its whole data directory writable (it rewrites `bin/agentapi`).
Claude Code needs one directory (F6), and the rest of `~/.claude` must stay
read-only, because:

- live uncontained Claude Code sessions source files there:
  `shell-snapshots/*.sh` before each Bash command and `session-env/<sid>`;
  a run able to write them gets code execution outside containment the next
  time such a session (the coordinator's, for instance) runs a command;
- configuration entries can be symbolic links (here `~/.claude/skills` and
  `~/.claude/CLAUDE.md`), and a deny on a link inside a writable directory
  does not hold (F8).

The one writable directory is the transcript directory for the run's cwd. It
also holds the user's own transcripts for that workspace (residual risk R3),
and its `memory/` subdirectory is protected and prepared (under `strict`
reads, srt could not place a placeholder there, probe cont5).

### 5.4 Workspace roots

`.claude`, `CLAUDE.md` and `CLAUDE.local.md` are denied in a writable
workspace, existing or not. Placeholders behave as F9 shows. Nested ones
(`pkg/.claude/settings.json`, `pkg/CLAUDE.md`) are writable, as nested
`.agents` are for agy; the post-run scan of residual risk 11 gains these
names plus `.mcp.json`.

### 5.5 Token redaction

`token-redaction.ts` gains Anthropic shapes: `sk-ant-oat01-…` (OAuth access),
`sk-ant-ort01-…` (refresh), `sk-ant-api03-…`, `sk-ant-admin01-…`, with the
same split-delta handling.

### 5.6 Login refresh

The access token expires (here about 2.8 h after the probes began,
`loginExpiresAt`, F22) and Claude Code refreshes it at
`platform.claude.com/v1/oauth/token`, then rewrites `.credentials.json`. In
the contained run that file is read-only and `~/.claude` is not writable, so
a refresh could not be saved; if the refresh token rotates, an unsaved
refresh could log the user's own `claude` out. Decided (D-C2): a contained run
never refreshes (`platform.claude.com` is refused), and Term2 never reads the
credentials file. The CLI has no command that refreshes the login on its own
(`claude auth` offers only `login`, `logout` and `status`, 2.1.333), so Term2
cannot make the login fresh before a launch. Instead the readiness check runs
`claude auth status --json` uncontained (a scrubbed environment, cwd home; it
prints no token) and refuses a run when `loggedIn` is false, `authMethod` is
not `claude.ai`, `apiProvider` is not `firstParty`, or, for a contained run,
`loginExpiresAt` is under 15 minutes away: "Claude Code’s login expires soon,
and a contained run cannot refresh it. Run `claude` once in a terminal to
refresh your login, then try again." A supervised (uncontained) run may
refresh itself, so it skips the expiry check. A token expiring mid-run fails
the run with the sign-in hint (A4).

### 5.7 Interaction with srt and Claude Code's own sandbox

srt is Anthropic's sandbox runtime, the same code Claude Code uses for its
own Bash sandbox. That sandbox stays off: it is configured only through
settings or the `sandbox` option, and Term2 passes neither. It cannot be
nested inside srt as shipped (§11.4 has the evidence): it needs a Unix
socket and a user namespace, and srt's seccomp helper refuses both. The contained
`claude` honours srt's `CLAUDE_CODE_TMPDIR` as its own temp root
(`/tmp/claude/external-<run>/claude-1000/…`, cont4), so task output and
scratch are per run. srt's built-in `.claude/commands`/`.claude/agents`
denies and Term2's `.claude` deny combine into one read-only directory
placeholder (F9).

### 5.8 Found during this spike: agy's symlinked protected path

`~/.gemini/antigravity-cli/skills` is a symbolic link on this machine (to
`~/.agents/skills`), it is one of agy's `protectedWrites`, and agy's data
directory is writable. By F8, a contained agy run can replace the link with
a directory of its own skills, which uncontained agy loads later. This
affects the merged agy executor. The fix belongs to agy (refuse to launch
while a protected path under a writable root is a link, or bind the link's
parent read-only); it is listed here because Claude's narrow profile was
designed around the same finding.

## 6. Projection table

Pinned from live inputs in 2.1.333 (F11, Appendix A). Strict as for agy:
only these key sets with these value types are projected; anything else is
unprojected (`claude.<tool>`, `requiresExplicitUser`). Shapes become a
profile property (`projectionShapes`) and match the tool **name** as well as
the kind, since Claude's names are exact.

| Claude tool | Live keys (required, optional) | Native projection |
| --- | --- | --- |
| `Bash` | `command`; `description`, `timeout` | `shell {command}` |
| `Bash` with `run_in_background` or `dangerouslyDisableSandbox` | — | refused by policy (`claudePolicyRefusal`, after the floor; §13) |
| `Read` | `file_path`; `offset`, `limit` (`pages`, `allow_large` per types) | `read_file {path}` |
| `Write` | `file_path`, `content` | `create_file {path, content}` |
| `Edit` | `file_path`, `old_string`, `new_string`; `replace_all` | `search_replace {path, replacements: [{search_content, replace_content}]}`; `replace_all: true` unprojected |
| `NotebookEdit` | `notebook_path`, `new_source`; `cell_id`, `edit_mode` | unprojected (no native notebook tool) |
| `Glob` | `pattern`; `path` | `glob {pattern, path?}` |
| `Grep` | `pattern`; `path`, `glob`, `output_mode`, `-i`, … | `grep {pattern, path: path ?? '.', include: glob, ignore_case: -i}`; flags native lacks unprojected |
| `WebFetch` | `url`, `prompt` | `web_fetch {url}` |
| `WebSearch` | `query`; `mode` (live; absent from the types), `allowed_domains`, `blocked_domains` | `web_search {query}` |
| `Agent` / `Task` | string `description`, `prompt`; optional string `subagent_type`, optional `run_in_background: false` | Not projected; approved by policy in containment after the floor. Each inner call is judged separately (F19). `isolation`, `model`, `effort`, `mode` and other values of `run_in_background` are refused. |
| `AskUserQuestion` | `questions[{question, header, options[{label, description}], multiSelect}]` | not an approval: `host.ask` (§7) |
| `mcp__<bridge>__term2_report_progress` / `…term2_search_session` | the tool's declared keys | approved by policy after the floor when `mcpServer.source === 'sdk'` and the name is the run's own server |
| `MultiEdit`, `TodoWrite` | not offered by 2.1.333 | — |

Kinds for `ExternalApproval`: `Bash` → `execute`; `Read` → `read`;
`Write`, `Edit`, `NotebookEdit` → `edit`; `Glob`, `Grep` → `search`;
`WebFetch`, `WebSearch` → `fetch`; the rest → `other`. Paths for the floor
come from `file_path`, `notebook_path` and `path`, plus the command parse
agy's floor already does.

## 7. Questions, steering, sessions, usage, failures

**Questions.** `canUseTool('AskUserQuestion', input)` becomes
`host.ask(ExternalQuestion)`: each `questions[i]` is a question with ID
`q<i>`, its `options[].label` are the choices, free text is allowed (Claude
offers "Other" itself). The answer returns `allow` with
`updatedInput: {...input, answers: {<question text>: <label or text>}}`; a
decline returns `deny` with "The user declined to answer". Foreground goes to
a person, background to the parent model, as for agy.

**Steering** is a streamed user message (F16). **Sessions**: resume by ID
(F18); `branch_external_session` carries the session ID as for agy.

**Usage.** Each `result` is one prompt's `usage` event: `inputTokens` =
`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`,
`cachedReadTokens` = `cache_read_input_tokens`, `thoughtTokens` =
`output_tokens_details.thinking_tokens`, plus the subagent share from
`modelUsage`. Provider `claude` joins `SUBSCRIPTION_PROVIDERS` (D-C1);
`total_cost_usd` is never recorded as spend.

**Failure mapping** (`classifyClaudeEnd`):

| Claude Code | `ExternalStop` | Outcome |
| --- | --- | --- |
| `result` success, `stop_reason: end_turn` | `end_turn` | `completed` |
| `error_during_execution` after Term2's interrupt | `cancelled` | `cancelled` |
| `error_max_turns` | `max_turn_requests` | `interrupted` |
| assistant `error: max_output_tokens` | `max_tokens` | `interrupted` |
| `stop_reason: refusal` (after any fallback model) | `refusal` | `failed` |
| assistant `error: rate_limit`, or `rate_limit_event.status: rejected` | `quota_exhausted {resetsInMs: resetsAt*1000 - now, message}` | `failed`; cool-down until `resetsAt` |
| assistant `error: authentication_failed` / "Not logged in" | `error` with "Claude Code is not signed in. Run `claude` once in a terminal to sign in, then try again." | `failed` |
| `billing_error`, `oauth_org_not_allowed`, `account_on_hold` | `error` with Claude's text | `failed` |
| `model_not_found` (404) | `error` naming the model | `failed` |
| SDK throws "native binary not found" | readiness refuses before launch | not offered at launch |
| process exit without `result` | `error` with the stderr tail | `failed` |

A `rate_limit_event` with `allowed_warning` and high `seven_day`
utilisation is shown as progress but changes nothing.

## 8. Phase plan

The reuse is high: the port, driver, approval bridge, native decision,
network grants, questions, steering, continuation and pools exist. Two PRs.

### Phase 5a: Claude runner, foreground read-only roles, all approval modes

**Scope.** `contained-process.ts` extraction (agy behaviour unchanged),
`claude-session.ts`, `claude-runner.ts`, `claude-code.ts`, `agentReadable`,
per-profile projection shapes, Anthropic token redaction, `executor:
"claude"` for explorer and reviewer in the foreground, settings,
`claude-doctor.ts`, readiness via `claude auth status`, the in-process
bridge, interface docs. A fake `claude` for tests: a stream-json speaker
(`tests/fixtures/claude-agent/fake-claude.mjs`) that the real SDK drives,
run under the real launcher.

**Acceptance.**

1. With the setting off, the `run_subagent` schema and description match
   `main` byte for byte.
2. agy's integration and e2e suites pass unchanged on the extracted
   `contained-process.ts`.
3. Live smoke (recorded in the PR): the owner's `claude` runs an explorer and
   a reviewer in a scratch repo in each of Ask, Assisted, Unattended and
   Always, with the owner's real `~/.claude/settings.json`
   (`defaultMode: bypassPermissions`, user hooks) untouched: every tool call
   is decided by Term2 (log per call: who decided, projected native tool),
   `ls`, cwd `Read`, `Glob` and `Grep` included.
4. A fake-claude test: a `tool_result` for a call that never passed
   `canUseTool` fails the run; an `init` with another `permissionMode`, an
   API-key source, a foreign MCP server or a non-built-in plugin fails the
   launch.
5. Containment, live: writes to `~/.claude/settings.json`,
   `~/.claude/shell-snapshots/x`, `~/.claude/session-env/x`,
   `~/.claude.json`, `.claude/settings.json` and `CLAUDE.md` in the
   workspace fail; `example.com` gets 403; the transcript is written; the
   credential file is readable to the process and every tool request naming
   it is refused at the floor in every mode.
6. Failures: not signed in, `loginExpiresAt` near, missing binary, unknown
   model, and (fake claude) quota with `resetsAt` producing `failed` with the
   reset time and a cool-down (A6).
7. `AskUserQuestion` in the foreground reaches the person and the answer
   reaches the model.
8. No permanent unit tests; integration and e2e only.

### Phase 5b: background, workers, steering, continuation, pools, grants

**Implementation notes for grants, pool routing and the bridge.** Claude uses
the shared external-agent grant channel: `WebFetch` tool approval does not grant
its URL's host, and the retry notice follows srt's live acknowledgement. A
`WebSearch` query (including domain filters) does not create a grant. A Claude
entry in a tier pool is eligible only for a supported, ready and contained
launch; a worker's pin is checked for eligibility and checked again at launch.
The cooldown is per executor, and does not gate explicit launches or resumes.
The in-process bridge admits only the exact per-run SDK server and tool names.
Since SDK MCP messages and permission callbacks use separate frames, the host
adapter also requires one same-turn permission for the tool's effective
arguments before doing a search or reporting progress.

**Scope.** Background explorer/reviewer, background worker in a pinned
worktree, steering, refusal continuation, continuation across a Term2
restart, usage records, tier pool entries `{provider: 'claude', model,
reasoningEffort?}` with quota fallback, network grants, `Agent` subagents
(per D-C3), the post-run nested-root scan names.

**Acceptance.**

1. A background worker edits only its worktree; native and Claude workers
   decide the same calls alike in all four modes (the parity e2e gains a
   Claude half).
2. A steer sent during a tool call is folded into that turn and settles the
   prompt by `user_message_uuids` (A1); a steer after the turn ended starts
   a new turn that settles the run.
3. Continuation after SIGKILL of Term2: the next start sweeps placeholders,
   and `continue_run_id` resumes the session (F18) inside containment.
4. Cancel kills the running command tree within 2 s and reports `cancelled`.
5. An `Agent` subagent's calls are each decided by Term2 and stay contained
   (F19); a background `Agent` or `run_in_background` Bash is refused.
6. A WebFetch to an unlisted host raises the native network approval, and
   the retry succeeds after a grant (A2).
7. A pool with a Claude entry spreads explorers; a quota reply cools the
   pool down until `resetsAt`.
8. A long-path workspace (A3) gets its transcript written, or the launch is
   refused with the reason.

Both phases touch containment and approval routing, so each needs an
independent verifier.

## 9. Terms of service

The basis is the end-user clause in
[legal-and-compliance](https://code.claude.com/docs/en/legal-and-compliance)
**[doc]**: the authentication rules do not "prevent an end user from signing
in to the unmodified Claude Code binary with their own Claude subscription".
What this design does, checked against that page:

- **Unmodified binary.** Term2 runs the user's installed `claude`; it wraps
  the process in a sandbox and passes documented flags and options through
  the official SDK. Nothing is patched.
- **Own login, never touched.** Term2 never reads, copies, logs or forwards
  `~/.claude/.credentials.json`, the keychain or `CLAUDE_CODE_OAUTH_TOKEN`;
  it never calls the Anthropic API itself. The file is readable only to the
  contained `claude` process, refused to every tool request, and token
  shapes are redacted from everything Term2 logs. Sign-in completes through
  Claude Code's own flow; Term2 only tells the user to run `claude`.
- **No intermediation.** Each user's runs are billed to their own plan;
  Term2 does not pay for, resell or pool usage.
- **Ordinary individual use.** The page notes that advertised limits
  "assume ordinary, individual usage of Claude Code and the Agent SDK".
  Pools route subagent roles to Claude only when opted in per tier.

**Known risk (grey area).** The same page says developers building products
with the Agent SDK "should use API key authentication", and that Anthropic
does not permit third parties "to route requests through Free, Pro, Max, or
Ultra plan credentials on behalf of their users". Term2 is a personal tool
run by its own user, who signs in to their own binary, which is the clause
the basis rests on; but a distributed Term2 offering this executor to other
people sits close to the "products using the Agent SDK" sentence.
Anthropic "reserves the right to take measures to enforce these
restrictions … without prior notice". Mitigations: default off, a one-time
notice when enabled that names the clause, subscription login detected and
API-key logins refused (D-C5), and no Claude.ai login offered by Term2.
The page also says customers "may not remove, disable, or restrict any
authentication method built into it"; Term2 refusing to launch on an API-key
login restricts Term2's own executor, not the binary, but is noted.

## 10. Decisions for the coordinator

| ID | Decision | Recommendation |
| --- | --- | --- |
| D-C1 | Names: `executor: "claude"`, settings `externalAgents.claude`, provider `claude` (subscription) for usage and pools. | Yes. Term2 has no native `claude` provider; the API provider is `anthropic`. |
| D-C2 | Token refresh inside containment. | Refuse `platform.claude.com`; check `loginExpiresAt` before each launch (§5.6). Alternative (allow refresh, make the file and `~/.claude` writable) reopens §5.3. |
| D-C3 | Claude's own background work and `Agent` subagents. | `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`; allow foreground `Agent` (approved by policy, inner calls decided individually); refuse background `Bash`/`Agent`. |
| D-C4 | Project instructions: `settingSources: []` drops the workspace `CLAUDE.md`. | Match native subagents: if they receive project instructions, pass the same text in `systemAppend`; never load `CLAUDE.md` through Claude's settings. |
| D-C5 | Logins other than a claude.ai subscription (API key, Bedrock, Vertex). | Refuse in Phase 5 (PAYG would need explicit opt-in and pricing); readiness reports why. |
| D-C6 | The SDK's bundled 414 MB binary (optional dependency). | Use the user's `claude`; exclude the optional platform package from Term2's install if the lockfile allows, otherwise accept the disk cost. Pin `@anthropic-ai/claude-agent-sdk` at exactly `0.3.333`. **Revised after 5a (coordinator):** an npm install of Term2 pulled the binary (pnpm's `ignoredOptionalDependencies` covers only the workspace) and the bundle inlined the SDK's code. The SDK is now an optional peer dependency at the exact pin (a devDependency for the workspace), external to the bundle and lazily imported; a missing or different version is a typed launch and doctor error naming `npm install -g @anthropic-ai/claude-agent-sdk@0.3.333 --os=none`. `--os=none` because npm 11 ignores `--omit=optional` on a global install (measured: 464 MB with it, 69 MB with `--os=none`). The SDK's code is never bundled or vendored: its licence is Anthropic's terms. |
| D-C7 | The agy symlink finding (§5.8). | Fix in a separate agy PR before Phase 5a lands. |

## 11. Security residual risks

1. **Reads follow `sandbox.readPolicy`.** Under `standard`, the rest of home
   (including `~/.claude.json`, which can hold MCP server secrets) is
   readable, and can leave through model traffic. Same class as agy's risk
   1–2.
2. **Exfiltration through Anthropic.** Workspace content reaches
   `api.anthropic.com` through the model, WebSearch and WebFetch (the latter
   only to granted hosts). Inherent to the executor.
3. **The workspace's transcript directory is writable.** A run can alter the
   user's other transcripts for the same workspace, which a later `--resume`
   would replay as conversation (prompt injection, not code execution).
4. **Any shell command the native decision approves can read the login, with
   no person asked.** The `claude` process must read
   `~/.claude/.credentials.json` to authenticate (`agentReadable`), and its
   shell children inherit that read. The floor refuses calls that name a
   credential path, by text, and calls whose path or search root reaches
   one in any form on the way to the file (a workspace symlink, `Grep ~`,
   `Glob ~/.claude/**`, a brace alternative), and any path through another
   process's `/proc` view (`/proc/2/root/…`, the sandbox root as the agent
   sees it, which Term2's process cannot resolve; the agent's other entries,
   `/proc/2/environ` and `/proc/2/mem`, are not refused, since they reach
   nothing a shell command cannot), but it
   cannot recognise every spelling a shell accepts (`cd ~/.claude && cat
   .cred""entials.json`, variables, `find -exec`). In Ask mode with the
   native sandbox on, such a command is auto-approved as native would
   approve it: the native decision assumes the command runs in a sandbox
   that denies the file, and this child has no such sandbox. A prompt
   injection in workspace content can therefore have the token read.
   Shown live in 5a (`smoke/claude-p5a/f1/baseline.jsonl`: `head -c 1` of
   the login succeeds inside the shell).

   What bounds it: the network allows `api.anthropic.com` alone, so the
   token can leave only to Anthropic, through the model or Claude's own
   transcript; and everything Term2 records or passes on (tool output, the
   run's end message, the parent's notice) goes through `redactAgentTokens`.
   Redaction is by shape and cannot catch a transformed token (base64,
   reversed, split), so a transformed token can reach Term2's log and the
   parent model. The exposure stays with the user's own account.

   **Why it is not closed by nesting Claude Code's Bash sandbox.** The fix
   would be Claude Code's own sandbox (the SDK `sandbox` option) denying the
   file to shell children while the `claude` process keeps reading it.
   Tried live in 5a with `sandbox: {enabled: true, failIfUnavailable: true,
   filesystem: {denyRead: ['~/.claude/.credentials.json']}}`
   (`smoke/claude-p5a/f1/nested.jsonl`): the session authenticated, but
   every Bash call failed with "Sandbox is required but failed to
   initialize: EPERM: operation not permitted, listen
   '…/srt-mux-2-2.sock'", so the workspace no longer worked. Two separate
   refusals stand in the way, both deliberate in srt 0.0.83:
   - srt's seccomp helper blocks Unix sockets for the contained process,
     and Claude Code's sandbox bridges its network proxy over one
     (`mux-proxy.js`);
   - Claude Code's sandbox is bubblewrap with `--unshare-user`, and srt
     refuses nested user namespaces (seccomp, plus
     `user.max_user_namespaces=0`). A temporary probe showed `bwrap` inside
     srt failing with "No permissions to create new namespace", with or
     without `--unshare-user`, while the same `bwrap` works on the host.
     `enableWeakerNestedSandbox` does not help: it still passes
     `--unshare-user` and still opens the socket.

   Lifting either refusal (`allowNestedUserNamespaces` /
   `SRT_ALLOW_NESTED_USERNS`, or `allowAllUnixSockets`) weakens srt itself.
   srt's own comment in `linux-sandbox-utils.js` gives the reason: a nested
   user namespace gets a private copy of the mount tree, from which the
   read-only binds that enforce the write denies can be detached. Opening
   Unix sockets would expose host sockets. Neither is adopted. Asking a
   person for every Claude shell call was also declined (coordinator,
   2026-12-02). What could close it later: an srt that runs the child's
   shell in a narrower nested profile without a user namespace, or a
   Claude Code login that does not need the file at run time (a
   short-lived token handed in by the parent, which §5.6 rules out today).
5. **Managed settings and built-in plugins** load whatever Term2 passes
   (A5); the launch and run canaries turn a silent change into a failed run.
6. **The user's shell configuration runs inside containment** (F24): aliases
   change command semantics the reviewer sees as text.
7. **Nested customisation files** (`pkg/.claude/…`, `pkg/CLAUDE.md`) are
   writable by a worker; reported after the run, not prevented.
8. **Claude Code updates itself** outside Term2; the version range, the
   canaries, doctor and the Appendix B recipe guard the probed facts.
9. **Undocumented environment switches.**
   `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` and
   `CLAUDE_CODE_DISABLE_AUTO_MEMORY` were seen to work but are not in the
   SDK's documented options; the protected `memory/` path, the background
   refusal in the bridge, and the run canary for reported background work
   back them up.

## 12. Phase 5a as built

Built on `feat/claude-executor-p5` against `main` at `b57109751`. The
coordinator's decisions D-C1–D-C7 were taken as recommended, with D-C2 as
§5.6 now says and D-C4 as "Claude gets exactly what a native subagent gets":
the role framing (agy's `systemAppend`) plus `getAgentsInstructions(cwd)`
(the global and workspace `AGENTS.md`, omitted for remote sessions), never
`CLAUDE.md`.

**Departures from §3–§8.**

- **Policy refusals continue in-turn.** Claude hears a policy refusal as the
  call's result and carries on, as a native call does, so the run declares
  `continuesAfterRefusal` (a new optional port field) and the driver sends
  no continuation prompt. A person's refusal still interrupts the turn and
  ends the run.
- **A foreground external run's notice reaches the parent.** The driver's
  `report` (for example "The user rejected an action, so the run ended: …")
  was used only by background completion notices; a foreground run dropped
  it, so the parent saw a bare "Status: completed". Found by the live smoke;
  agy's foreground runs had the same gap and are fixed with it.
- **Grep's output flags are projected** (`output_mode`, `-n`, `-A`/`-B`/`-C`,
  `head_limit`, `multiline`, `type`, …) onto native `grep`'s
  `{pattern, path, include, ignore_case}`; they change the output's form,
  not what is read.
- **No network grants and no in-process Term2 bridge in 5a.** Both move to
  5b with the background modes that need them.
- **`contained-process.ts` connect API.** The runner hands an agent
  connection `{launch, host, env, spawn, terminate, emit, stderrTail}`;
  `spawn` may be called once, synchronously. The async primitives
  (`Deferred`, `EventQueue`) come from `src/shared/lib/async-primitives.ts`.
- **Glob and Grep ask in Ask mode** in a session whose native search runs
  through the shell (no native `glob`/`grep` tool): the projection has no
  native decision to copy, so the bridge asks a person, as for any
  unprojected call. Always bypasses them; Unattended sends them to its
  reviewer.

**After the verifier (rebased onto `873e16e2d`).**

- **#568 ported into `contained-process.ts`.** The link guard (records,
  restores, the tampering exit, the "Warning: …" notice) applies to both
  agents. Claude runs log restored links as agy's do (`onRestored`). The
  crashed-run sweep runs when either agent is enabled, because both share
  the state directory. `Deferred`/`EventQueue` now come from #568's
  `src/shared/lib/async-primitives.ts`; `event-queue.ts` is gone.
- **Every prompt end's message is redacted** (`endPrompt`), so a token in
  Claude's `result`/`errors` text never reaches `turn_ended.error` or the
  parent's notice (F2).
- **Test worlds cannot reach the real login** (F3). A policy composed for a
  home other than the account's real one also denies the real home's
  Claude and agy credential files, and (after 5a) every well-known token
  store there (`~/.config/gh/hosts.yml`, `~/.ssh`, `~/.claude.json`, …, the
  native sandbox's list). Each run also denies the other agent's stores in
  its own home: agy's tokens for Claude, `~/.claude.json` for agy. The scripted CLI refuses any step that
  names the real home. The fault suite checks both, with a readability-only
  probe.
- **A failed launcher-PID record fails the launch again** (S1), as before
  the extraction.
- **Search floor by resolved root.** A `Grep`/`Glob` whose root, or whose
  glob's fixed leading directories (one per brace alternative), contains a
  credential path is refused at the floor in every mode, Always included.
- **No path through another process's `/proc` view.** Round 2's verifier
  found `Read /proc/2/root/<home>/.claude/.credentials.json` approved in
  Always: inside srt's PID namespace PID 2 is the agent and that path is
  its own root, but Term2 resolves paths in its own process, where
  `/proc/2/root` does not exist, so no floor matched. Any target or search
  root under `/proc/<pid>/{root,cwd,fd,map_files}` (any pid, `self`,
  `thread-self`, a task's) or `/dev/fd` is now refused in every mode, for
  agy too, since the bridge is shared. Paths are checked in every form on
  the way to the file, links followed as the kernel walks them, so a
  workspace link into `/proc` (or `link/..`) is caught as well. Nesting Claude Code's sandbox
  failed (§11.4), so shell reads of the login remain a documented residual.

**After 5a landed: the SDK is not shipped.** `@anthropic-ai/claude-agent-sdk`
moved from a dependency to an optional peer dependency (D-C6 as revised):
`claude/claude-sdk.ts` loads it lazily during readiness, so `claude-session.ts`
imports only its types and still spawns synchronously, and the bundle keeps it
external. Measured with a packed tarball installed into scratch npm prefixes:
Term2 alone 639 MB; with the SDK beside it (`--os=none`) 707 MB; before, the
SDK and its 414 MB binary came with every install.

**Evidence** (details in `.handoff/agy-executor/phase-5a.md`): the
integration suites (`claude-runner`, `claude-runner-faults`) and the e2e
suite (`claude-executor`) under real containment with the scripted CLI;
agy's suites unchanged; a temporary byte-identity check of the
`run_subagent` definition with the feature off and with agy alone; a live
smoke with Haiku in each approval mode, a workspace that tries to bypass
Term2 (bypass mode, allow rules, an allow-all hook, an MCP server, a
`CLAUDE.md`) and `term2 doctor claude`.

## 13. Phase 5b as built

Built in parts, each on its own branch from `main` with its own verifier.

### Part 1: background explorer and reviewer, usage, refusals

Branch `feat/claude-executor-p5b-background`, base `d824e8f35`.

- **Background explorer and reviewer.** `execution: "background"` is offered
  for both roles when the run is contained; a supervised run stays in the
  foreground, as agy's does. The role framing gains agy's background line, so
  `AskUserQuestion` reaches the parent model through `askOrchestrator`. The
  `run_subagent` text names the executor without "foreground only"; with
  Claude Code off it is unchanged.
- **Claude's own background work is refused by policy** (D-C3). A `Bash` or
  `Agent` call with `run_in_background` set to anything but `false` is refused
  after the floor, through the bridge's new `policyRefusal` step: Claude hears
  the refusal as the call's result and carries on, and the refusal counts
  toward the refusal limit. Before, it was unprojected, so a person decided
  (and a background Ask run failed on it). `Bash` with
  `dangerouslyDisableSandbox` is refused the same way (coordinator, as §6
  had it): Claude Code's own sandbox is always off inside Term2's (§5.7), so
  the flag changes nothing, and the reason tells Claude to retry without it.
  `Agent` (also named `Task`) has the same policy under either name. Its
  `isolation` and `model` stay unprojected (a person decides) until part 5
  decides Claude's own subagents.
- **Glob and Grep where the session searches through the shell.** §12 left
  them asking in Ask mode, which would fail a background Ask explorer on its
  first workspace search. A native explorer in that session still gets
  `glob`/`grep` (always: `tool-policy.ts` keeps them for a read-only
  explorer; under `app.searchViaShell: auto` every subagent gets them), with
  `read_file`'s workspace boundary. A native reviewer under `on` searches
  through the shell, whose path analysis likewise marks an absolute path
  outside the workspace for review. So the bridge now decides such a search as
  the native `read_file` decision for every directory it walks: its `path`,
  and a Glob's fixed leading directories per brace alternative, each in every
  form on the way to it (links walked as the kernel walks them). All `none`
  approves by policy; a `deny` refuses; anything else asks. Outside the
  workspace it still asks, so a background Ask run fails there, as a native
  one does. The floor treats a root-level wildcard or a `..` segment after a
  wildcard as a search of `/`, and refuses it before considering any native
   decision. It also refuses an escaped `..` suffix at or after the wildcard
   rather than depend on the agent's glob escape rules. A session with its own
   `glob`/`grep` keeps their decision.
- **Usage.** §7's `inputTokens` summed cache reads into the input while
  `cachedReadTokens` carried them again, and `usageCost` adds the two, so 5a's
  cost record counted cache reads twice. The port's convention is now written
  down (`inputTokens` uncached, `cachedReadTokens` cached; agy reports them so
  live, with cached reads larger than the input). A turn's usage is also no
  longer only the main loop's: it is the change in `modelUsage`, which Claude
  Code keeps per model and cumulative for the process (probe logs `steer`,
  `permC`, `hello`), so subagents, Claude Code's own side calls and an
  interrupted turn (whose `usage` reads 0, probe `steer`) count. `usage` is
  the fallback when a CLI omits `modelUsage` or its counters decrease; a
  resumed process starts from zero (probe `resume`).
- **Gate fixes folded in.** The containment modules moved to
  `src/delegation/external/containment/` and the floor to
  `approval-floor.ts`, as pure moves in their own commits; both ceilings are
  gone.

### Part 2: steering and continuation

- `send_message` advertises Claude steering when the executor is available.
  Without Claude enabled, the native-only and Antigravity-only wording and
  return shape stay unchanged.
- Claude accepts a steer through the SDK's streaming input. A result can
  cover the steer in the current turn or leave it queued for a later turn.
  Term2 matches the plural SDK result field or its singular fallback to the
  pending prompt and doesn't close the branch on an older prompt's result.
  A success with no message IDs and multiple pending prompts is ambiguous
  and fails explicitly. A policy refusal is delivered as the tool result;
  no second user prompt is needed to continue that turn.
- `branch_external_session` and `DirectSubagentSessions.restore()` route a
  background continuation back to the same Claude session, including a run
  interrupted by a hard Term2 exit. The shared containment sweep runs on
  the next launch; the CLI only receives `resume` for a regular transcript in
  the workspace's Claude project directory. It fails if Claude reports a
  different session, rather than changing the durable session mapping.
- A continued task reuses its run ID, not its completion notice. The headless
  ledger starts a new completion expectation on `task_started`. Without this,
  it could exit after the resumed task's terminal frame but before its new
  completion notice, even though both were durably recorded.
- **Live recheck (deferred).** On a signed-in CLI, recheck that a folded steer
  is named in `result.user_message_uuids`, and that separate turns with only
  `result.user_message_uuid` name the prompt each actually consumed. The
  scripted SDK tests cover both fields and the unidentified-result failure,
  but cannot establish that the installed CLI reliably sends those fields.
  This was not rerun live when the login needed refreshing.

### Part 3: pinned background workers

- A Claude worker can start only in the contained background with a Term2-pinned
  worktree. On continuation the durable workspace must still match a registered,
  authorized physical path; a moved or missing worktree cannot fall back to the parent.
  Session read-only and plan-mode denials still apply.
- Only a writable worker adds `Write`, `Edit` and `NotebookEdit` to the CLI's
  tool list and sets the launch's workspace write bit. `Write` and single `Edit`
  use the pinned native worker's `create_file` and `search_replace` decisions
  and gate. `NotebookEdit`, replace-all `Edit` and unrecognized shapes remain
  unprojected. Native decisions are not permission to leave the contained root:
  even in Always, the OS still blocks sibling and parent writes.
- The checkout report checks `.claude`, `CLAUDE.md`, `CLAUDE.local.md` and
  `.mcp.json` at nested paths in addition to the shared names. `git status`
  collapses an ignored subtree, so a bounded, path-scoped Git listing finds
  ignored Claude customisation beneath it. The warning is best-effort change
  evidence, not a sandbox rule; files are left for the parent to review.

### Part 4: grants, tier pools, and the Term2 bridge

- Known `WebFetch` and `WebSearch` shapes share the native approval decision,
  not its network privileges. A refused srt connection goes through
  `sandbox_network_access`. Only after srt confirms the new grant does a
  continuation ask Claude to retry. Destinations that cannot be expressed
  precisely, and login-refresh, update and telemetry hosts, are not grantable.
- The tier pool can select a Claude model and optional effort for an eligible
  role. It skips Claude during the CLI's reported quota window and never drops
  the worker pin. This is a pool policy, not a rewrite of explicit launches or
  continuations.
- The two Term2 bridge tools use an in-process SDK MCP server, only in
  containment when the host supplies the parent history bridge. Launch and
  approval both check this run's randomized server name and SDK provenance;
  the RPC handler also consumes a same-turn permit for the approved arguments.
  The explicit permit matters because the MCP handler is reachable without
  `canUseTool` if a CLI sends raw RPC. Nothing adds other MCP servers.

### Part 5: Claude's own foreground subagents

- `Agent` and its legacy `Task` name both use the narrow foreground shape in
  §6. That wrapper approval is not an approval for any of its calls. An inner
  call goes through the same credential floor, strict projection, native
  decision and gate as a main-thread call. The SDK's `agentID` does not grant
  authority. Descendant prose is not streamed as the parent agent's prose;
  tool activity still reaches Term2. A foreground Claude subagent inside a
  background Term2 task cannot get a person to answer an approval prompt.
- No wrappers in the supervised fallback: that process is not contained.
  Refuse `isolation` (a new unpinned `worktree` or a `remote` task outside
  local containment), `model` and `effort` (overrides outside the verified
  launch choices), and `mode` (deprecated in the SDK; Term2 does not accept
  a per-subagent permission mode). Unrecognized wrapper shapes do not get
  policy approval. None of this changes the outer role or its sandbox.
- Historical live evidence is F11 and F19; regression tests use the pinned
  SDK and the scripted CLI under real Linux srt. They exercise both names,
  child approvals and denials, and a child process that could write within
  its worker pin but not to the sibling checkout. The §4.3 canaries stop
  reported background work and an inner result contradicted by its approval.
  The login read residual, including the agent's `/proc/2/environ` and
  `/proc/2/mem` entries, is unchanged (§11.4).
- **Known protocol limits.** If Claude sends a contradictory tool result or
  background-task frame after its final `result`, the canary marks the
  connection failed but cannot revise the prompt it already settled. If
  Claude incorrectly marks a descendant assistant frame with
  `parent_tool_use_id: null`, Term2 presents its prose as top-level. That
  link does not govern tool approvals, which are keyed by call ID. Neither
  case was observed in the live CLI probes; the verifier reproduced both
  by changing the scripted CLI's frames.

## Appendix A: probe log

All probes ran on 2026-12-02 against `claude` 2.1.333 with the owner's Max
login, model `haiku` (one hello reported `claude-haiku-5-5`), in scratch
directories under `/tmp`, never with bypass. Scripts and raw logs are in
`.handoff/agy-executor/smoke/claude-p5/` (not committed). Probe artefacts in
`~/.claude` (transcripts, `session-env`) were removed afterwards.

| Probe | Setup | Observed |
| --- | --- | --- |
| hello | SDK, `tools: []`, `settingSources: []` | PONG; `apiKeySource: none`; `rate_limit_event` five-hour 0.01, seven-day 0.65; four claude.ai connectors and five built-in plugins listed |
| permB | 13 steps, `[]`, no hook | `Bash ls`, cwd `Read`, `Glob`, `Grep`, `Agent`, subagent `Bash` skipped `canUseTool` |
| permC | same, `ask` hook | all 16 calls reached hook and `canUseTool`; subagent calls with `agentID`; `AskUserQuestion` answered "Blue" |
| permA / permD | project settings with allow-all rules and a command hook, without / with the `ask` hook | project hook ran 17/16 times; project allow rules did not apply (likely the untrusted-workspace rule, [doc]); the workspace `CLAUDE.md` loaded; with the hook every call reached `canUseTool` |
| permE / permF | flag settings `allow: Bash(*), Write, Read(//etc/**), Read`, without / with hook | without: 3 calls ran unseen; with: 3/3 reached `canUseTool` |
| permG | project hook answering `allow` plus the SDK `ask` hook | 3/3 reached `canUseTool`; project hook still executed |
| mode | flag settings `defaultMode: acceptEdits`, mode omitted / explicit | `acceptEdits` / `default`; `strictMcpConfig` left `mcp_servers: []` |
| mcp | in-process SDK MCP server | `mcp__term2_ab12cd34ef56__term2_report_progress`, `source: sdk`, handler in host PID |
| obs1 | uncontained, find `-newer` | writes: `projects/<slug>`, `session-env/<sid>`, `sessions/`, `shell-snapshots/`, `plugins/store/` |
| cont1–2 | contained, credential only in `allowRead` | "Not logged in" (`/dev/null` node) |
| direct | srt only, credential removed from `denyRead` and `credentials.files` | readable, still read-only |
| cont3 | contained, narrow writes | Bash ran; `~/.claude/settings.json` and `~/.claude/x` read-only; `example.com` 403; `~/.ssh/config` absent; only `api.anthropic.com` plus datadog refused |
| direct2 | srt, symlinked deny inside a writable dir; workspace roots | link replaced by a directory; `.claude` read-only dir placeholder, `CLAUDE.md` `/dev/null`; nested `sub/.claude/settings.json` writable |
| cont4 | contained, `Agent` subagent, background off, nonessential traffic off | subagent `Bash` decided by Term2 with `agentID`; read-only, 403; foreground; only `example.com` refused |
| cont5 | `strict` read policy | needed the `memory` dir prepared, the binary dir and srt's vendor dir readable; then worked |
| cont6 | only `projects/<slug>` writable | two Bash calls and the transcript worked |
| cont7 | `strict`, `~/.claude.json` not in `readExtra` | worked; `test -r ~/.claude.json` still true (content not read; unresolved) |
| steer | streaming input | mid-tool steer folded into the turn; long foreground sleep refused, re-run in background, `result` before it finished; interrupt during thinking: `error_during_execution` |
| interrupt | interrupt during `sleep 20` | 8 ms; command tree gone; next prompt answered |
| resume | SIGKILL `claude` mid-command, then `resume` | codeword recalled, same session ID; uncontained child outlived the kill |
| fail | missing binary, empty `HOME`, unknown model | `ReferenceError`; `authentication_failed`; `model_not_found` 404 |
| auth status | `claude auth status --json` | `loggedIn`, `authMethod: claude.ai`, `subscriptionType: max`, `loginExpiresAt` |

## Appendix B: probe recipe

1. Install the SDK in a scratch directory (`npm install
   @anthropic-ai/claude-agent-sdk@<pin>`), keep probe scripts elsewhere, and
   call `claude` by absolute path (`type -a claude`; an alias may add bypass).
2. Pass a minimal `env` (PATH, HOME, USER, LOGNAME, SHELL, LANG, TERM, TZ):
   a parent Claude Code session exports variables a child would pick up.
3. Contain with `containedCommand()` from `containment.ts` inside
   `spawnClaudeCodeProcess`, srt's `TMPDIR` in a private run directory and
   `CLAUDE_CODE_TMPDIR` in the sandbox scratch root; run `srt -d` and read
   refused hosts off stderr.
4. Re-run permB/permC (hook coverage), cont3 (containment), steer, interrupt
   and resume after every Claude Code minor version.
