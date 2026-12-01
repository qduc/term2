# External agents over ACP: Antigravity as a Term2 subagent

**Status: plan.** No code has been written yet. Work is waiting on owner
decisions [D1–D5](#9-decisions-for-the-owner) and then on Phase 1. The design was
made on 2026-12-01 against Term2 `main` at `a4ac3bc1e`, the Google Antigravity CLI
(`agy`) 1.5.20 and `@agentclientprotocol/sdk` 1.4.0. An independent review checked
the first draft against the code and found five blocking problems. This version
corrects them; see [Appendix C](#appendix-c-review-corrections).

**Goal.** Let Term2's main agent hand tasks to Google Antigravity (AGY), using
the owner's existing Antigravity subscription. AGY is treated as an **external
subagent**, not as a model provider, and Term2 reaches it through the Agent
Client Protocol (ACP). The parts that do not depend on AGY should also work for
other ACP agents later, provided that adds no complexity now.

**Evidence labels.**

- **[code]** checked in Term2 source; the file is cited.
- **[probe]** seen in a live run against agy 1.5.20 on this machine
  ([Appendix A](#appendix-a-probe-log)).
- **[probe²]** reported by the research subagent's own run; I did not see the raw
  output.
- **[doc]** official documentation or the specification; the link is given.
- **[assume]** not verified. Each one is an acceptance criterion or an
  experiment in [§8](#8-open-experiments).

## 1. Decisions in brief

1. **Integration point.** AGY plugs into the existing `run_subagent` task
   machinery as a second `DirectSubagentDriver`. The main agent's own run
   loop, `@qduc/agent-core`, is not changed. A new driver turns AGY's activity
   into the same session-log entries (facts) a native child run writes, so
   projection, the TUI and the web client display it with little or no change.
2. **Who decides on permissions.** Term2 does.
   - Each AGY process starts with an AGY settings profile that Term2 owns:
     `agy acp --cli_dir_name term2` with `toolPermission: "strict"`.
   - Under that profile, every file edit, every command and every read outside
     the workspace arrives as an ACP `session/request_permission` call **[probe]**.
   - Term2 sends each request through a dedicated external-approval route.
     Requests are **always decided by a person**: they are never bypassed or
     auto-reviewed, in any approval mode.
   - Without Term2's profile, AGY follows the user's own AGY settings. On this
     machine those settings let AGY run `rm` without asking **[probe]**.
3. **v1 runs only in the foreground**, with a person deciding each action.
   - Background runs and auto-approved ("autonomous") runs need a new reviewer
     that treats AGY's input as untrusted. That is decision D5 and Phase 4.
   - Users can still move a running foreground child to the background with the
     existing task manager. Its approvals keep going to the person.
4. **Process model.** Each run gets its own `agy acp` process over stdio. To
   shut it down, Term2 closes stdin, then sends SIGTERM, and sends SIGKILL only
   as a last resort.
5. **Authentication.** AGY owns it. Term2 never reads, copies or refreshes AGY
   credentials. If AGY reports an authentication error, Term2 tells the user
   how to sign in.
6. **Reuse for other agents.** The session port, the ACP connection and session
   handling, and the mapping from ACP updates to facts are written without any
   AGY-specific code. Everything specific to AGY sits in one file of constants,
   `antigravity.ts`. A configurable, generic ACP-agent profile is deferred to
   Phase 4.

## 2. Current architecture and findings

### 2.1 Term2

- **Delegation path** **[code]**.
  - The model calls `run_subagent` (`src/tools/agent/run-subagent.ts`).
  - `createDirectSubagentTools.prepare()` (`src/delegation/direct/subagent-tools.ts`)
    resolves the request into a frozen `NestedRunRequest`.
  - `ConversationBackground.nested()` (`src/session/conversation-background.ts`)
    authorizes that request and **always** builds `createDirectBranchDriver`
    (`src/session/branches.ts`, line 143 of conversation-background).
  - `DirectSubagents.start` (`src/session/subagent.ts`) then runs it.
- **The seam.** `DirectSubagentDriver { execute(request, context) }`
  (`src/session/subagent.ts:33-35`) is the injection point; `nested()`
  hardwires it **[code]**.
- **Driver context.** A driver receives `DirectSubagentContext`
  (`background-types.ts:169-183`): `signal`, `progress`, `observe`,
  `interact`, `askOrchestrator` and `toolFinished`. `interact` fills in the
  *parent* turn ID unless the caller passes one (`background.ts:436`)
  **[code]**.
- **Approval routing for an unknown tool name** **[code]**.
  - `describeApproval` sets `reviewable: isAutoApprovableTool(toolName)`
    (`approval/approval-route.ts:76`). That is true only for `shell`, `bash`,
    `sandbox_network_access` and Term2's own file tools
    (`shell-auto-approval-resolver.ts:27-36`).
  - For any other tool name, `routeApproval` (`approval-route.ts:108-120`)
    routes by mode:

    | Mode | Route |
    | --- | --- |
    | Ask | ask the person |
    | Assisted | ask the person |
    | Unattended | refuse |
    | Always | **bypass** (approve without asking) |

  - A request with `presentation.requiresExplicitUser` becomes the
    `explicit-user` hard gate (`approval-route.ts:62`). It asks the person in
    every mode except Unattended, where it is refused.
  - Background children are `unattendedOnly`, and `open()` rejects their
    requests unless the mode is Unattended (`background-interactions.ts:166-167`).
- **Replay is strict about the log** **[code]**. When a branch's facts are
  replayed, these cases throw:
  - a `tool_call` item without `executionId` (`protocol/projection-parts.ts:57`);
  - a start whose `callId` or `toolName` differs from its call
    (`replay-active-turn.ts:300`);
  - a `turn_ended` while calls or interactions are still open
    (`replay-fold.ts:389`).

  The native driver writes `replay(local).recoveryFacts` before `turn_ended`
  to settle such leftovers (`branches.ts:144-152`).
- **Cost accounting** **[code]**.
  - `RunBudgets.costFact` throws unless a run budget was opened for the turn
    (`run-budget.ts:77-79`). Only the native driver's `createDeps` opens one.
  - Unpriced usage counts toward the parent's `maxUnpricedTokens`, unless the
    provider is in `SUBSCRIPTION_PROVIDERS = {grok, codex}`
    (`model/cost/subscription-providers.ts:8`).
- **The result shape** **[code]**.
  - `NestedRunResult` (an agent-core type) holds `items`, `outcome`,
    `toolsUsed`, `toolUseCounts` and `report`. It has no list of changed files.
  - `filesChanged` comes from wrappers that `prepare()` puts around Term2's own
    tools (`subagent-tools.ts:254-330`).
  - The background completion notice uses `authority.report`.
- **Continuation** **[code]**.
  - `DirectSubagentSessions` (`subagent-sessions.ts`) lives in memory.
  - Its `prior()` refuses a run that did not complete, refuses writers
    (`worker_blocked`), and accepts only roles in `CONTINUABLE`.
  - `record()` runs when a run is admitted.
- **Steering.** `send_message` only answers a pending `ask_orchestrator`
  question (`task-questions.ts:51`). Branches run with `takeSteering:
  undefined` (`branches.ts:77`). Its tool description still advertises a
  mailbox that was removed **[code]**.
- **Fixed role list.** Roles are a hardcoded zod enum. The same names are
  repeated in other places:
  - the `FOREGROUND_ROLES`, `WAITABLE_ROLES` and `BACKGROUND_ROLES` lists;
  - parameter unions;
  - several "(explorer, librarian)" strings in `run-subagent.ts:18-22,163,177,344,364-387`
    and `run-subagent-description.ts:9`;
  - `READ_ONLY_SUBAGENT_ROLES` (`plan-mode-interceptor.ts:16`).

  Settings are available where tools are built (`src/app/agent.ts:624-633`)
  **[code]**.
- **Approval display** **[code]**. Each surface shows something different, and
  none shows `summary` or a diff from `presentation`:

  | Surface | What it shows |
  | --- | --- |
  | TUI | the tool name and raw JSON input (`approval-host.tsx:84-125`) |
  | Web | a whitelist of fields, with no diff (`web-client/lib/term2/types.ts:715-737`) |
  | Term2's ACP server | `detail ?? summary` (`clients/acp/permissions.ts:63-65`) |

- **Protection that only applies to native tools** **[code]**.
  - The protected-write check (`protected-write-paths.ts:141-156`) recognizes
    only Term2's file tools.
  - The Docker gate only fires for `shell`.
  - Sandboxed shells cannot read credential files (`agent-credential-paths.ts`).

  None of these apply to AGY's actions automatically.
- **ACP support today.** Term2 is an ACP *server* (`src/clients/acp`,
  `src/app/acp`) on SDK 1.4.0, with no outbound client. The SDK it already
  ships has both `ClientSideConnection` and the newer `client()` builder
  **[code]**.
- **Precedent for external processes.** Stdio MCP servers are configured at
  user level, run unsandboxed, and never run over SSH (`src/tools/mcp/`). The
  sandbox environment is built from an allowlist (`sandbox-env.ts`) **[code]**.
- **Repository gates** **[code]**.
  - `src/session` is at its 87-file budget (`scripts/complexity-budget.json:38`).
    Each subdirectory has its own budget.
  - `subagent-tools.ts` is at its 504-line budget (`:272`).
  - `tools.maxOutputChars` (default 20,000) already caps tool output.
  - Layering: session must not import delegation (`docs/architecture/layers.md`).

### 2.2 Antigravity `agy acp`

- **Handshake** **[probe]**.
  - `initialize` returns `protocolVersion: 1`, `agentInfo.version: "1.5.20"`,
    `loadSession`, `sessionCapabilities {resume, close, load, list,
    additionalDirectories}`, image and embedded-context prompts,
    `auth.logout` and `_meta.antigravity {tier, systemPrompt.append}`.
  - It advertises four `authMethods`. It sends no `mcpCapabilities`.
- **Authentication** **[probe] [doc]**.
  - No `authenticate` call was needed: AGY reused the interactive CLI's cached
    login (tier "Google AI Pro").
  - With an empty `--gemini-dir`, `session/new` fails with `-32000
    Authentication required`. `-32000` is the generic JSON-RPC server-error
    code, so Term2 must also match the message.
  - The [ACP guide](https://antigravity.google/docs/ide/extensions/acp.md)
    says: "`agy acp` reuses the cached credentials". `agy acp --login` signs in
    from a terminal.
- **Session setup** **[probe]**. `session/new` takes about 1.3–1.5 s and
  returns these `configOptions`:

  | Option | Values |
  | --- | --- |
  | `model` | Gemini 4 Neon, Carbon or Hydrogen; Orchestrator variants; Claude Opus 5.5; Claude Sonnet 5.5 |
  | `thought_level` | `low`, `medium`, `high`, `xhigh` |
  | `mode` | `default`, `accept-edits`, `auto`, `plan` |

  It also returns the legacy `models` and `modes`. After setup AGY sends
  `available_commands_update` (the user's own AGY skills) and `usage_update`
  (`used`, `size` = 1,048,576).
- **Turn traffic** **[probe]**.
  - Updates: `session_info_update`, `agent_thought_chunk`,
    `agent_message_chunk`, `tool_call` and `tool_call_update`.
  - Tool calls carry `kind`, `title`, `locations`, `rawInput`, `rawOutput`,
    `diff` content for edits, and a non-standard `name` (`write_file`,
    `run_command`, `read_file`, `search_web`).
  - **AGY emits `tool_call` with status `in_progress` *before* it asks for
    permission.** The status then becomes `pending`, the request arrives, and
    after the decision the call completes or fails.
  - The prompt result is `{stopReason, usage{…tokens}}`.
- **Tool execution.** AGY runs its own tools; it does not use the client's file
  system or terminal **[probe²]**. My own probes did not offer those client
  capabilities, so they do not test this.
- **Permission requests depend on AGY's settings, not the client** **[probe]**.
  - **User settings** (`toolPermission: "always-proceed"`): AGY wrote files and
    ran `ls` and `rm victim.txt` in an untrusted directory. There were **no**
    permission requests.
  - **Term2-owned profile** (`--cli_dir_name term2probe` with
    `{"toolPermission":"strict","allowNonWorkspaceAccess":false}`): each of
    these became a request offering `allow` (`allow_once`) and `deny`
    (`reject_once`): `write_file` (with a diff), `run_command`, and
    `read_file /etc/hostname`.
  - The owner's global grant `command(echo)` still asked under the Term2-owned
    profile.
  - `search_web` never asked.
  - [The docs](https://antigravity.google/docs/ide/extensions/acp.md) agree:
    "actions that your rules already allow or deny don't prompt" **[doc]**.
- **The profile directory** **[probe]**. `--cli_dir_name X` keeps settings and
  logs in `~/.gemini/antigravity-cli/X/`, and the shared login still works. The
  flag appears in `agy acp --help` but not in the web docs. `agy acp` rejects
  `--settings`.
- **Turn behaviour** **[probe]**.
  - **A deny ends the turn.** The denied tool fails, parallel calls are
    dropped, and the turn returns `end_turn`.
  - **Steering.** A `session/prompt` sent while a turn is running is merged
    into that turn. The *first* request resolves `end_turn` straight away; the
    second resolves when the merged work finishes, and its instruction is
    followed. The docs confirm this behaviour **[doc]**.
  - **Cancel** killed the running command, and the session kept its context.
    That probe also included a steer, so the clean cancel case is untested
    (E-list).
  - **Resume** worked in a fresh process, including after AGY was SIGKILLed.
    AGY knew the command had been stopped.
  - `session/list` ignored its `cwd` filter and returned 224 sessions.
- **Child processes** **[probe]**.
  - AGY starts commands in their own session (`setsid`).
  - These all made AGY exit and stop its commands: stdin EOF, SIGTERM, and a
    SIGKILL of the *client*.
  - **A SIGKILL of AGY itself orphans its running commands.**
- **Maturity** **[doc]**. ACP support arrived in 1.5.0 (2026-11-04). Releases
  1.5.x fixed permission hangs, commands running in the wrong directory, turns
  ending early, tool calls left open after cancel, and a list leak
  ([releases](https://github.com/google-antigravity/antigravity-cli/releases)).
  Term2 should pin a tested version range.

### 2.3 ACP and the SDK

- **Versions** **[doc] [probe]**. ACP v1 is stable. v2 has been a preview
  since 2026-11-20. AGY speaks v1 only.
- **Client duties in v1**
  ([spec](https://agentclientprotocol.com/protocol/v1/overview)) **[doc]**.
  - A client must answer `session/request_permission`.
  - On cancel it "MUST respond to all pending `session/request_permission`
    requests with the `cancelled` outcome".
  - The agent must then end the prompt with `cancelled`.
  - `fs/*`, `terminal/*` and `elicitation/*` are optional.
  - `session/list`, `session/resume`, `session/close` and
    `session/set_config_option` are stable, each behind its capability flag.
  - Extensions go in `_meta`.
- **SDK versions** ([changelog](https://github.com/agentclientprotocol/typescript-sdk/blob/main/CHANGELOG.md)).
  - The current SDK is 2.12.0.
  - 2.0.0 removed `ClientSideConnection` and `Client` in favour of the
    `client()` builder **[doc]**.
  - The pinned 1.4.0 already has `client()` **[code]**.

### 2.4 Subscription terms

[Antigravity terms](https://antigravity.google/terms), clause 6 (no date shown on
the page; read 2026-12-01) **[doc]**:

- **Permitted.** "running the unmodified Antigravity harness through its
  supported interfaces — such as wrapping it with a third-party UI (e.g., via
  agent client protocol), calling it as a tool or subagent from another
  harness, using the Antigravity CLI in headless mode …".
- **Prohibited.**
  - (a) "using entitlements or credentials (such as OAuth tokens) provided by
    the Antigravity service directly within third-party software …";
  - (b) "repurposing the Antigravity harness to act as a raw model proxy for an
    external agent loop or inference backend";
  - (c) "sharing, pooling, or reselling individual entitlements across multiple
    users".
- **Consequence.** Access can be suspended, with an appeal path.

The [FAQ](https://antigravity.google/docs/faq.md) repeats that using AGY as "a
tool or subagent from another harness" is permitted. On Pro and Ultra, quota
refreshes every 5 hours, up to a weekly limit; no numbers are published
([plans](https://antigravity.google/docs/plans.md)) **[doc]**.

**Compliance invariants.**

- Run the unmodified `agy` binary.
- Never touch its credentials.
- Always drive AGY's whole agent loop, never AGY as a bare model.
- One user only, in that user's own Term2.

### 2.5 Mismatches between Term2 and AGY

| # | Term2 assumption | AGY reality | Response |
| --- | --- | --- | --- |
| M1 | Term2 gates every physical tool call. | AGY runs its own tools, and its settings decide whether it asks. | Use a strict profile owned by Term2, a person-only approval route, and safety checks on the paths AGY reports ([§5](#5-security-model)). |
| M2 | A child's history is made of Term2 items. | AGY owns its own context. | Record AGY's work as display facts only. Continuing a run resumes the AGY session (Phase 3). |
| M3 | A child has a `ModelRef` from the model registry. | The model is an AGY configuration option. | Use `ModelRef {provider:'antigravity', model}` only for display. It never reaches the registry. |
| M4 | Usage is cost facts within a run budget. | AGY uses a subscription and Term2 has no run budget for it. | Write **no** cost facts in v1. Put token counts in the report. |
| M5 | Approvals can offer scoped grants. | AGY offers only allow-once and deny-once, and a deny ends the turn. | Offer approve and reject only. A denied run ends, and the parent can relaunch it. |
| M6 | Child runs cannot be steered. | AGY steers by merging a second prompt into the turn. | Phase 3 adds the steering plumbing ([§6](#6-implementation-plan)). |
| M7 | Children run in-process. | AGY is a separate process whose commands can be orphaned. | Shut down in steps (stdin EOF, SIGTERM, then SIGKILL), plus a warning. |
| M8 | Term2 pins SDK 1.4.0. | SDK 2.x removed the old client class. | Use only the `client()` builder, in one module. |

## 3. Alternatives considered

| Option | What it is | Verdict |
| --- | --- | --- |
| **A. AGY as a model provider** | Term2's own agent loop runs on AGY through `src/model/providers`. | **Rejected.** Terms 6(a) and 6(b) prohibit it, and ACP has no bare completion endpoint. |
| **B. Headless CLI tool** (`agy -p --output-format stream-json`) | A tool runs one print-mode turn. | **Rejected as the main path.** The terms sanction it, but it has no interactive permission channel, so Term2 would have to pre-approve everything. It also cannot cancel a single tool call or steer. Kept as the fallback if ACP proves unstable. |
| **C. A standalone tool** | ACP runs inside one tool's `execute`; approvals go through `ToolContext.interact`. | **Rejected.** It blocks the parent turn and has no task panel, `cancel_run`, move-to-background or continuation. It would duplicate lifecycle code Term2 already has. Fine as a throwaway spike. |
| **D. An external orchestrator** (acpx, Mastra `@mastra/acp`) | Delegate to a third-party ACP harness. | **Rejected.** It adds a dependency and another process layer, plus a permission policy of its own. Term2 already ships the SDK. |
| **E. A generic ACP-agent framework first** | Registry downloads, arbitrary agents, a general auth UI. | **Deferred.** Agents differ in how they steer, ask questions, report usage and own permissions. Codex steers through `_session/steering`; Gemini CLI uses the client's file system. Build the generic layer when a second agent needs it (Phase 4). |
| **F. A second `DirectSubagentDriver`** | AGY runs as a subagent role behind the existing task machinery. | **Chosen.** Task identity, the panel, cancel, move-to-background, task-owned approvals and projection already exist. The session only has to choose a driver. |

## 4. Recommended architecture

### 4.1 Components and layers

```text
 app/          settings `externalAgents` (user-level) ─► which external roles exist (fixed for a session)
                    │ wires
 tools/        run_subagent: role enum = built-ins ∪ enabled external ids; external roles foreground-only
                    │
 delegation/   direct/subagent-tools.prepare(): external role → external/external-launch.ts builds the authority
               external/  external-launch.ts   role → NestedRunRequest (display) + ExternalAgentLaunch + report/evidence
                          acp-runner.ts        process: spawn, env allowlist, shutdown steps, logs; implements the port
                          acp-session.ts       the ONLY SDK importer: initialize → new → set_config_option → prompt/cancel;
                                               update/permission translation
                          antigravity.ts       constants: argv, version range, settings profile, auth hint, description
                    │ implements the port
 session/      external/external-agent-port.ts   port types (no ACP types)
               external/external-branch.ts       createExternalBranchDriver: events → native fact vocabulary
               conversation-background.nested(): authority.external ? external driver : native driver
                    │ facts (existing vocabulary)
 protocol/ clients/   unchanged except approval display where §6 Phase 2 acceptance shows a gap
```

- **Layers.** The port and the driver live in `session/external/`, a new
  subdirectory with its own complexity budget. `session/` keeps its 87 files.
  The ACP code lives in `delegation/external/`, and `app/` wires the two
  together. This respects the rule that session does not import delegation.
- **Interface document.** `src/delegation/external/README.md` is the module's
  maintained public-interface document. `src/session/README.md` and
  `src/delegation/README.md` gain a paragraph each.

### 4.2 Interfaces

```ts
// session/external/external-agent-port.ts: protocol-neutral; no ACP types cross this line.
export type ExternalToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other';
export type ExternalAgentEvent =
  | { type: 'text'; delta: string }                                   // agent_message_chunk
  | { type: 'thought'; delta: string }                                // agent_thought_chunk → progress only
  | { type: 'tool_seen'; agentCallId: string; name: string; kind: ExternalToolKind;
      title: string; input: unknown; paths: string[] }                // first tool_call for an id
  | { type: 'tool_done'; agentCallId: string; ok: boolean; output: string; paths: string[] } // terminal status
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; thoughtTokens?: number };

export type ExternalApproval = {
  readonly agentCallId: string;
  readonly kind: ExternalToolKind;
  readonly name: string;
  readonly command?: string;        // execute
  readonly paths: readonly string[];// locations ∪ diff paths, absolute
  readonly cwd: string;
  readonly rawInput: unknown;
  readonly title: string;           // agent-authored; display only, never the primary label
};

export type ExternalAgentLaunch = {
  readonly agentId: 'antigravity';
  readonly prompt: string;          // Term2 delegation framing + task
  readonly cwd: string;             // authorized workspace
  readonly config: Readonly<Record<string, string>>; // { model, thought_level }
};

export type ExternalStop = 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turn_requests' | 'refusal';
export type ExternalAgentRun = {
  readonly events: AsyncIterable<ExternalAgentEvent>;
  /** Settles after the prompt settles AND the process has exited. Rejects on connection loss. */
  readonly result: Promise<{ stop: ExternalStop; externalSessionId: string; agentVersion: string }>;
};
export type ExternalAgentRunner = {
  start(launch: ExternalAgentLaunch, host: {
    readonly signal: AbortSignal;                         // abort = cancel
    approve(request: ExternalApproval): Promise<'approve' | 'reject'>; // rejects when the signal aborts
  }): ExternalAgentRun;
};
```

- **The authority.** `DirectNestedAuthority` (`branches.ts:14-24`) gains
  `external?: { runner: ExternalAgentRunner; launch: ExternalAgentLaunch }`.
  `delegation` fills it in, and `nested()` picks the driver from it. When it is
  absent, the native path is unchanged.
- **The driver's contract comment.** The comment on `DirectSubagentDriver`
  (`subagent.ts:26-31`) says a driver "must not … acknowledge a tool start on
  its own". It gains one sentence: for an external driver, starts are
  agent-reported evidence written by the session driver, and execution is gated
  only through `interact`.

### 4.3 Registration and configuration

Add the user-level settings key `externalAgents`, wired with the
`setting-wiring` skill:

```jsonc
"externalAgents": {
  "antigravity": {
    "enabled": false,                              // opt-in (D2)
    "command": "agy",                              // binary path only; Term2 builds argv itself
    "config": { "model": "gemini-4-neon", "thought_level": "high" },
    "env": {}                                      // extra variables passed to the process
  }
}
```

- **v1 recognizes one id, `antigravity`.** Its description, argv, version range
  and settings profile are constants in `antigravity.ts`. Users cannot change
  the model-facing description; that text is product behaviour.
- **Settings are read when a session starts.** A change applies to new sessions
  only, so the tool schema and prompt cache of a running session stay stable.
- **Model-facing surface.** When `antigravity` is enabled and the session is
  interactive (not headless), `antigravity` becomes a `run_subagent` role.
  - Headless runs never get the role, because nobody can answer its approvals.
  - With no external agent enabled, the schema and description are
    byte-identical to today's. That is a Phase 2 acceptance criterion.
  - Every place listed under "Fixed role list" in [§2.1](#21-term2) must be
    updated.
  - External roles are **foreground-only** in v1. That is an exception to the
    rule that writing roles run in the background. In v1 a person approves
    every action anyway, so the parent turn waits on that person no matter
    which mode is used. The person can still move the run to the background.
  - External roles are not `parallelSafe`, are not in
    `READ_ONLY_SUBAGENT_ROLES`, are not offered in plan mode, and accept no
    `worktree` or `agent_spec`.
- **Session configuration.** Each `config` key is validated against AGY's
  advertised `configOptions` and applied with `session/set_config_option`. If a
  value is not offered, the launch fails and lists the offered values.

### 4.4 Data flows

**Launch**

1. `prepare()` delegates to `external-launch.ts`, which builds two things:
   - a display-only `NestedRunRequest` (`model {provider:'antigravity',
     model}`, `items` = the task, `toolNames: []`);
   - `authority.external`, `authority.report`, and an evidence collector that
     feeds `filesChanged` from the `paths` of approved edits.
2. `nested()` calls `DirectSubagents.start` with `role:'antigravity'`, which
   calls `createExternalBranchDriver.execute`.
3. The driver writes `branch_started` and calls `runner.start`.
4. The runner prepares and spawns AGY:
   - It writes `~/.gemini/antigravity-cli/term2/settings.json` atomically: a
     temporary file, then a rename. The content is fixed, so concurrent runs
     write identical bytes.
   - It spawns `agy acp --cli_dir_name term2 --log-file <run log>` with
     `cwd = launch.cwd` and an allowlisted environment.
5. The runner sets up the ACP session:
   - `initialize` (v1, with no client fs, terminal or elicitation
     capabilities), then a version check against `antigravity.ts`;
   - `session/new {cwd, mcpServers: []}`;
   - `set_config_option` for each configured value;
   - `session/prompt`.

**Streaming: the driver's log invariants**

- **Execution IDs.** Each AGY `toolCallId` gets a Term2-minted `executionId`
  the first time it is seen. Later updates with an unknown ID, or a second
  terminal update for the same ID, are dropped and logged at debug level.
- **Facts for each event.**

  | Event | Facts written |
  | --- | --- |
  | `tool_seen` | `item{tool_call}` (with `executionId`), then `tool_started` with the same `callId`, `toolName` (= `antigravity.<name>`) and `executionId` |
  | `tool_done` | `tool_finished`, then `item{tool_result}` with the same `executionId`. Output is capped at `tools.maxOutputChars`. A diff becomes a unified-diff summary under the same cap. |
  | `text` | `text_delta` facts tagged with one `modelStep`. The assistant `item` that closes the message uses the same `modelStep`. A message closes when the next tool call starts or the turn ends. |
  | `thought` | No fact; only `context.progress`. |
  | `usage` | No fact; accumulated for the report (M4). |

- **Every exit path ends cleanly.** That covers normal end, cancel, deny,
  connection loss and driver error. On each one, the driver writes:
  1. a failed `tool_result` for each call still open, for example "dropped by
     the agent after a denial";
  2. the facts from `replay(local).recoveryFacts`;
  3. exactly one `turn_ended`.

  Only after that does it return or rethrow, so a task never settles without
  its branch's `turn_ended`.
- **Approvals.** `interact` is called with the *branch* `turnId`.

**Approval**

1. `session/request_permission` arrives, and the translator builds an
   `ExternalApproval`. Paths are made absolute from `locations` and diff paths.
2. **Hard floor.** If any path matches Term2's protected-write check
   (`protectedWriteKind`) or `agentCredentialPaths`, the request is rejected by
   policy without asking anyone.
3. Otherwise the driver calls `context.interact(request, false)` with:
   - `kind: 'approval'` and `toolName: 'antigravity.<name>'`;
   - `input: { action: kind, command?, paths, cwd, agentInput: rawInput }`,
     so the command or path comes first and the TUI's JSON view shows it;
   - `summary` built from the action and the command or path. The
     agent-authored `title` is not used.
   - `presentation: { requiresExplicitUser: true }`. That is the
     `explicit-user` hard gate: a person decides in Ask, Assisted and Always,
     and the request is refused in Unattended. It is never bypassed or
     auto-reviewed.
4. **Answer mapping.**
   - approve → the offered option of kind `allow_once`;
   - reject → `reject_once`;
   - if no `allow_once` is offered → reject;
   - an `*_always` option is never selected;
   - if the options are not of the allow/reject kinds (possibly a question) →
     reject and log.
5. **Binding.** The runner records the approved `(agentCallId, rawInput)`. The
   run is cancelled and failed in two cases:
   - a later update for that ID carries different `rawInput`;
   - an `edit`, `delete`, `move` or `execute` call reaches `completed` without
     an approval for its ID. This is the **silent-run canary**. It means the
     profile no longer governs AGY, and the effect has already happened.

   The canary keys on *completion*, because AGY reports `in_progress` before it
   asks **[probe]**.

**How AGY's stop reason maps to the run's outcome**

| AGY result | Branch `turn_ended` and run outcome |
| --- | --- |
| `end_turn` | `completed` |
| `cancelled` | `cancelled` |
| `max_tokens`, `max_turn_requests` | `interrupted` with a notice naming the reason |
| `refusal` | `failed` ("Antigravity refused the request") |
| connection closed or process exited | `failed` ("Antigravity exited unexpectedly"; stderr tail goes to the log) |
| JSON-RPC error | `failed` with the code and message, truncated to 500 characters, and no retry |

**Cancel**

`cancel_run`, an abort of the parent, or closing the session aborts the
signal. The runner then:

1. answers every pending permission request with `cancelled`;
2. sends `session/cancel`;
3. waits up to 10 s for the prompt to settle;
4. runs the shutdown steps.

The driver writes its end-of-run facts, and the task settles after the process
has exited.

**Result**

`authority.report` produces the completion report. It contains:

- AGY's final message;
- the files changed, taken from the `paths` of approved edits;
- the commands run;
- token usage;
- the AGY conversation ID (`agy --conversation <id>` opens it).

**After a Term2 restart.** When Term2 or its daemon dies, AGY's stdin closes and
AGY exits with its commands **[probe]**. The existing replay then marks the task
`interrupted (outcome_unobserved)` when the session reopens. The AGY
conversation ID is already in the branch facts, which come from the `session/new`
response.

### 4.5 Capability negotiation and degradation

| Condition | Behaviour |
| --- | --- |
| `protocolVersion` other than 1 | Fail the launch, naming the versions. |
| `agentInfo.version` below the minimum (1.5.20) | Refuse and tell the user to upgrade `agy`. |
| `agentInfo.version` above the newest tested version (1.5.20) | Run, and record one warning per process. `antigravity.ts` bumps the range after the live smoke tests (§7) pass on a new version. AGY updates itself, so this warning is the expected signal. |
| A configured option or value is not offered | Fail the launch and list the offered values. |
| No `elicitation` advertised by Term2 (v1) | AGY asks its question in chat and the turn ends. The parent sees the question in the report and can relaunch with the answer. |
| Prompt content | Text only in v1. |

### 4.6 Authentication and subscription compliance

**Term2 never:**

- reads, copies, caches or logs anything under `~/.gemini` except the one
  settings file it owns;
- calls `authenticate`;
- offers AGY as a provider or model.

**Errors and other paths:**

- **Not signed in.** Error `-32000` with "Authentication required", raised
  during setup, becomes: "Antigravity is not signed in: run `agy` once, or
  `agy acp --login`, in a terminal, then retry." Term2 does not retry.
- **Terminal login inside Term2** is deferred.
- **Gemini API-key billing.** A user who wants it puts `GEMINI_API_KEY` in
  `env`, and AGY chooses that method itself.
- **Quota errors** are shown verbatim, truncated (E5).

### 4.7 Errors, observability and resources

**Guards**

All of these follow the `guard-design` skill:

| Guard | Value | Basis |
| --- | --- | --- |
| Spawn to a successful `session/new` | 60 s | The slowest observed was 2.6 s, so more than 20× headroom for a first-run update check. When it fires, it names the phase. |
| Cancel settle | 10 s | Observed immediate. |
| Shutdown steps | 5 s after EOF, then 5 s after SIGTERM, then SIGKILL | Both earlier steps reaped commands within 3 s. |
| Turn length, approval waits | none | v1 is foreground and a person decides every action, so a person is in the loop. |

**Environment allowlist**

- Passed through: `HOME`, `PATH`, `USER`, `LANG`, `LC_*`, `TERM`, `SHELL`,
  `TMPDIR`, `XDG_*`, `TERM2_TEST_OWNER` (the test leak sweeper keys on it), and
  the configured `env`. Reuse the approach in `sandbox-env.ts`.
- **Limit:** this keeps Term2's in-memory provider keys out of AGY. It does
  *not* protect keys stored on disk. Those are protected only by consent (see
  §5).

**Logging**

- One structured record when a run starts and one when it ends: agent ID,
  version, PID, session ID, stop reason, usage, and exit code or signal.
- AGY's own log goes to the run's `--log-file` in Term2's log directory.
- ACP traffic is logged at debug level, with `rawInput` contents redacted
  above debug, following `docs/contracts/07-logging-and-provider-traffic.md`.

**Resources**

- One process per active run. Memory use is unmeasured (E10).
- No new concurrency cap: v1 runs in the foreground.
- External roles are unavailable on SSH workspaces, as MCP is.

## 5. Security model

- **Trust boundary.** AGY runs as the user, **unsandboxed**. Term2 provides
  *consent*, not *confinement*.
- **Guarantees.**
  1. Every edit, command and out-of-workspace read by AGY waits for a person's
     decision in Term2 (verified with the strict profile **[probe]**).
  2. The decision is made by a person, never by policy, bypass or the
     reviewer. It is recorded as a task-owned interaction with provenance.
  3. Writes to Term2's protected paths and to credential paths are refused
     before anyone is asked.
  4. Term2 never selects `allow_always`.
  5. A request that changes after approval, or an action that ran without a
     request, stops the run.
  6. The argv for AGY is built by Term2 and never contains
     `--dangerously-skip-permissions`. Users configure only a binary path, and
     a wrapper script there is the user's own choice.
- **Known limitations.**
  - **Unprompted reads and exfiltration.** Reads inside the workspace and
    `search_web` run without asking. Workspace content could therefore leave
    the machine through search queries or AGY's model traffic. AGY's model
    traffic is inherent to using AGY.
  - **Credentials on disk** (for example Term2's `settings.json` under `HOME`)
    are protected only because out-of-workspace reads and every command ask
    first, and the person sees the command.
  - **Commands are not parsed.** A person approves the command text, and the
    path floor cannot see inside a command.
  - **Untested permission paths** (E9): AGY's browser and URL tools, and
    permissions forwarded from its own subagents (documented since 1.5.16).
  - The user's own AGY hooks, plugins, rules and MCP servers still run.
  - A SIGKILL of AGY can orphan its commands. That happens only as the last
    shutdown step.
- **Deferred.** Confinement with `sandbox-runtime` (E4, Phase 4).

## 6. Implementation plan

Each phase is one pull request with auto-merge. **Phases 1–3 each need an
independent verifier** because they change approval routing, a security
boundary or the session log. There are no permanent unit tests (evidence-driven
experiment). Evidence comes from integration and e2e tests driven by a fake ACP
agent, plus opt-in live probes.

### Phase 1: session seam and the ACP core, with a fake agent

**Scope**

- `session/external/{external-agent-port,external-branch}.ts`.
- The driver choice in `nested()`.
- `delegation/external/{acp-runner,acp-session}.ts` (generic, with no
  `antigravity.ts` yet).
- A **fake ACP agent fixture** built on the SDK's agent side. It plays scripted
  scenarios: text; a tool call with a permission request; a deny that drops a
  parallel call; a hang (for cancel); an exit mid-turn; a completed edit with
  no request (for the canary); duplicate and unknown tool-call IDs.
- A test-only launcher that runs the fixture through `nested()`.

**Before the change:** extract an existing block from `subagent-tools.ts` (for
example the mentor-model resolution, about 15 lines) so the external branch
stays within its 504-line budget. Otherwise record a reasoned deviation.

**Acceptance**

1. **No change to native runs.** Existing integration, e2e and golden parity
   suites pass. Diff review shows the native path is untouched when
   `authority.external` is absent.
2. **The log survives a reopen.** For *every* fixture scenario, **reopen the
   session and replay it without errors**. The branch facts must match the
   shape of a native child: matching `executionId`, `callId` and `toolName`;
   no open calls at `turn_ended`; no duplicated text.
3. **Display.** The fixture's run appears in the TUI tasks panel and the web
   running-tasks panel. Each needs either a golden or screenshot, or a recorded
   reason plus a fix.
4. **Approvals.**
   - A permission request reaches a person in Ask, Assisted **and Always**
     modes, tied to the branch turn and owned by the task.
   - In Unattended it is refused.
   - Approve and reject reach the fixture as `allow_once` and `reject_once`.
   - A protected or credential path is refused without asking.
   - A changed `rawInput` and an unrequested completed edit each stop the run.
5. **Cancel.**
   - `cancel_run` answers pending requests with `cancelled` and sends
     `session/cancel`.
   - The task settles only after the fixture has exited, and no fixture PID
     remains.
6. **Fixture exits mid-turn.** The run fails with "exited unexpectedly", the
   log replays, and there are no unhandled rejections.

### Phase 2: the `antigravity` profile, settings and model surface

**Scope**

- `antigravity.ts`, the strict profile bootstrap, `external-launch.ts`, report
  and evidence.
- The `externalAgents` setting.
- The dynamic role and every place that lists roles (§2.1).
- Errors, guards, the environment allowlist and logging.
- The interface document and README updates.
- Any approval-display changes Phase 1 acceptance 3 showed are needed.

**Acceptance**

1. **Model-facing text.** With no external agent enabled, the `run_subagent`
   schema and description are byte-identical to `main`; the PR shows a
   snapshot comparison. With AGY enabled, the description change is reviewed as
   product behaviour.
2. **Live smoke test** (opt-in, not CI; recorded in the PR; real `agy`
   1.5.20, scratch repository). A foreground task edits a file. Every edit and
   command appears as an approval, and the approval displays the command or
   path on **TUI, web, Term2's ACP server and headless** (where the role is
   absent). The report names the files changed and the conversation ID.
3. **The owner's AGY settings cannot override Term2.** With the owner's AGY
   settings at `always-proceed`, asking AGY to `rm` a file produces a Term2
   approval, and rejecting it keeps the file.
4. **Errors.** An empty `--gemini-dir` gives the sign-in message. A missing
   binary gives the `command` hint. A version below the minimum is refused.
5. **Environment.** A fixture that prints its environment shows no
   `*_API_KEY` from Term2's process, except names configured in `env`.
6. **Process cleanup.** After `cancel_run`, after the session closes and after
   the daemon is SIGKILLed, no `agy` process and none of its commands are left
   (checked by PID).
7. **Where the role appears.** It is absent from headless runs, SSH workspaces
   and plan mode.

### Phase 3: continuation, steering and questions

**Scope**

- **Continuation.** A delegation-side map from run ID to AGY session ID, filled
  in when a run *settles* (`record()` runs at admission, too early). `prior()`
  gains these external-role rules:
  - `completed` and `cancelled` runs can be continued;
  - the `worker_blocked` rule does not apply, because AGY keeps its own history;
  - `already_active` exclusivity stays.

  A continuation starts a new process and calls `session/resume`.
- **Steering.** Four changes:
  - add an inbound steer hook to `DirectTaskContext`;
  - route `send_message` without `reply_to` to it (`background.ts`,
    `task-questions.ts`, `tools/index.ts`);
  - track which prompt is current in the runner, ignoring a superseded
    request's early `end_turn`;
  - fix the stale `send_message` description.
- **Questions.** Advertise `elicitation.form`. In the foreground, map a question
  to `interact({kind:'question'})` (E3).

**Acceptance**

1. **Continuation (live).** A continued run remembers a fact from the earlier
   run. Continuing a run that is still active is refused.
2. **Steering (fixture and live).** A steer changes the outcome, and the task
   settles only when the latest prompt settles.
3. **Questions (live).** A question reaches the person and the answer is
   delivered back.
4. Phase 1 acceptance 2 (reopen and replay) passes for the new scenarios.

### Phase 4 (optional, only when evidence calls for it): autonomy, generic agents, confinement

These parts depend on D5 and on experiments:

- a reviewer profile for external requests that treats `agentInput` as
  untrusted, which would enable background runs and Assisted or Unattended
  modes;
- a generic `acp` profile for user-configured agents, with a warning that the
  agent's own settings decide;
- confinement with `sandbox-runtime` (E4).

**Effort estimate.** Phase 1 ≈ 2 days, Phase 2 ≈ 1.5 days, Phase 3 ≈ 2 days,
each including verification.

## 7. Verification strategy

- **In the repository.** Integration and e2e tests run against the fake ACP
  agent. They are deterministic and need no quota. The fixture exits when its
  parent's stdin closes. It isolates `TMPDIR`, and it carries
  `TERM2_TEST_OWNER` so the leak sweeper can find it.
- **Live AGY.** Run the [Appendix B](#appendix-b-probe-recipe) recipe and the
  Phase 2 smoke test before bumping `antigravity.ts` to a new AGY version.
  Never in CI.
- **The independent verifier's brief.** It contains §5, §4.4's log invariants
  and the acceptance lists, but not this document's conclusions.

## 8. Open experiments

| ID | Question | Why it matters | When |
| --- | --- | --- | --- |
| E1 | Does AGY's `plan` mode refuse edits on its own? | A read-only external role (cut from v1) | Later |
| E2 | What is the key format for `_meta.antigravity.systemPrompt.append`? Does AGY accept the ACP-stable `systemPrompt`? | The delegation framing could move out of the user prompt | Phase 2 (prompt prefix until then) |
| E3 | What does AGY send for a question when the client advertises `elicitation.form`? Does it ever send `interaction_` permission requests? | Phase 3 questions | Phase 3 |
| E4 | What does `agy acp --sandbox` confine? Can `sandbox-runtime` wrap AGY, given it writes `~/.gemini` and reaches Google endpoints? | Confinement | Phase 4 |
| E5 | What does quota exhaustion look like on the wire? | Error message for the user | In the field |
| E6 | After a deny ends the turn, does an automatic "continue without X" prompt recover usefully? | Whether to add a driver policy | Phase 3 |
| E7 | Does `--cli_dir_name` still control permissions after AGY updates? | The consent model depends on it (the canary and version range guard it) | Each AGY upgrade |
| E8 | Does the 1.4.0 `client()` builder behave like `ClientSideConnection` against AGY? | Moving to SDK 2.x | Phase 1, first task |
| E9 | Do browser and URL tools, and permissions forwarded from AGY's own subagents, ask under the strict profile? | Completeness of consent | Phase 2 smoke |
| E10 | How much memory and startup time does each `agy acp` process cost? | Need for a cap once background runs exist | Phase 2 |
| E11 | Is a clean cancel (no steer) immediate, and does it settle with `cancelled`? | The cancel guard; the probe combined cancel with a steer | Phase 1 (live check) |
| E12 | Can AGY's own `auto` mode run under the strict profile, and how do they interact? | D5, option (ii) | Before D5 |

## 9. Decisions for the owner

| ID | Decision | Recommendation |
| --- | --- | --- |
| D1 | May Term2 own one settings file in AGY's directory, `~/.gemini/antigravity-cli/term2/settings.json`? It is the only verified way to make AGY ask Term2 before acting. | **Yes.** Without it, AGY uses the user's own settings (silent execution on this machine) or needs a separate login. |
| D2 | Make external agents opt-in, per agent? | **Yes.** They spend quota and run unsandboxed. |
| D3 | Accept v1 as foreground-only, with a person approving every edit, command and outside read? This is chatty for long tasks. | **Yes** for v1. It is the only mode the current approval machinery supports safely ([§2.1](#21-term2)). |
| D4 | Allow writer runs to be continued in Phase 3, unlike native workers? | **Yes.** AGY keeps its own history, and continuing is how a run recovers after a deny or a question. |
| D5 | Is autonomous AGY (background runs, auto-approval) needed, and how? (i) A Term2 reviewer profile for external requests, consistent with Assisted and Unattended, at about 2–3 days and high risk. (ii) Let AGY's own `auto` mode judge, which is AGY-side judgment, unsandboxed, and needs E12. (iii) Not needed. | **(iii) for now, then (i)** if the owner wants unattended delegation. (ii) moves the safety decision outside Term2. |

## Appendix A: probe log

All probes ran on 2026-12-01 against agy 1.5.20 with a logged-in Google AI Pro
account. They used a small amount of quota (Gemini 4 Neon). Times are measured
from spawn.

**Limits of this evidence:**

- Only the client-side summaries below survive; full transcripts were not kept.
- The crash, SIGTERM and EOF runs shared one agy log file.
- The cancel probe also included a steer (E11).

| Probe | Setup | Observed |
| --- | --- | --- |
| hello | default profile | `initialize` 0.1 s, `session/new` 1.5 s; "PONG"; `end_turn` with `usage` |
| tools | default profile, client rejects | `write_file` and `ls -la` ran; **no** `request_permission` |
| rm | default profile, untrusted directory | `rm victim.txt` ran; **no** `request_permission`; file deleted |
| rm-strict | `--cli_dir_name term2probe`, strict | `tool_call in_progress` → `pending` → `request_permission` (`allow`/`deny`); deny → tool `failed`, `end_turn`, file kept |
| tools-strict | strict, client allows | requests for `write_file` (with diff) and `run_command`; both ran |
| scope | strict, deny / allow | `echo` asked despite the global grant; out-of-workspace `read_file` asked; `search_web` did not ask; deny ended the turn and dropped parallel calls |
| lifecycle | strict; a steer, then cancel during `sleep 47` | cancel killed `sleep`; session survived; secret recalled afterwards |
| steer | strict; second prompt at 8 s | first request returned `end_turn` at 9.4 s; merged turn finished at 45 s and followed the second prompt |
| resume | new process, `session/resume` | context recalled; `session/list` returned 224 sessions |
| crash | SIGKILL agy during `sleep 40` | client saw "ACP connection closed"; `sleep` **orphaned** (in its own session); a later resume recalled the context |
| term / eof | SIGTERM or stdin EOF during a command | agy exited 0; command stopped |
| parent-die | SIGKILL the client | agy saw EOF and exited; no orphan |
| no-auth | `--gemini-dir <empty>` | `session/new` → `-32000 Authentication required` |
| settings flag | `agy acp --settings …` | rejected (usage error, exit 1) |

## Appendix B: probe recipe

A client of about 40 lines, using the SDK already in `node_modules`:

1. Spawn `agy acp --cli_dir_name term2probe --log-file <file>`.
2. Connect with `new ClientSideConnection(() => client, ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout)))`.
3. `client.requestPermission` picks the `allow_once` or `reject_once` option.
   `client.sessionUpdate` logs each update.
4. Call `initialize({protocolVersion:1, clientCapabilities:{fs:{readTextFile:false, writeTextFile:false}, terminal:false}})`,
   then `newSession({cwd, mcpServers:[]})`, then the scenario: `prompt`,
   `cancel`, `resumeSession` or `listSessions`.
5. Write the profile `{"toolPermission":"strict","allowNonWorkspaceAccess":false}`
   to `~/.gemini/antigravity-cli/<dir>/settings.json` and delete that directory
   afterwards.

Run probes in a scratch directory outside the repository. **Never** point a
mutating probe at a real workspace while the default AGY profile is in use,
because that profile may act without asking.

## Appendix C: review corrections

An independent review of the first draft (2026-12-01) checked its claims
against the code. I re-verified the items marked ✓. The corrections:

1. ✓ The draft said Ask, Assisted, Unattended and Always all apply to AGY
   requests through the arbiter. That was false: unknown tool names are not
   reviewable, Always bypasses them, and background runs refuse them. v1 is now
   foreground with a person deciding, through the `explicit-user` hard gate
   (D3, D5).
2. ✓ Always mode would have let unconfined AGY act without asking. Protected
   and credential paths are now a hard floor. The claim "keys never reach AGY"
   was corrected (§4.7, §5).
3. ✓ Replay throws on malformed branch facts. Log invariants and a
   reopen-and-replay acceptance were added.
4. ✓ `costFact` throws without a run budget, and unpriced usage counts against
   the parent. v1 writes no cost facts.
5. ✓ `NestedRunResult` has no list of changed files, and continuation does not
   fit `prior()` or `record()`. Evidence now flows through the
   `authority.report` and `filesChanged` collector, and continuation was
   redesigned in Phase 3.
6. Approval display differs by surface. The input is now led by the command or
   path, approval is bound to execution, and there is acceptance on each
   surface.
7. The read-only access option was cut from v1.
8. ✓ Complexity budgets: the session code goes in a subdirectory, and an
   extraction comes before the `subagent-tools.ts` change.
9. Evidence labels were fixed (fs and terminal are now **[probe²]**), the
   guard list was completed, the `-32000` message is matched, and probe limits
   are recorded.
10. Decisions added: session-start-only settings, the role-list touchpoints,
    the stop-reason table, output caps, and the version range. Profile
    generality and user-editable descriptions were cut.
