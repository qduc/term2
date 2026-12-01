# Antigravity as a first-class Term2 subagent executor

**Status: Phases 1–4 implemented.** The owner decided
[D1–D6](#9-decisions-for-the-owner) on 2026-12-01, all as recommended.
Phase 1 (containment launcher, ACP core, session seam, fake agent),
Phase 2 (`run_subagent` runs explorer and reviewer on agy in the foreground,
in every approval mode, behind `externalAgents.antigravity.enabled`),
Phase 3 (background runs, workers in pinned worktrees, questions, steering,
continuation across a restart, subscription usage) and Phase 4 (tier pools
that route roles to agy with quota fallback, network grants, the Term2 bridge)
are built. Where they depart from this design, the section concerned says so
under "Phase N found", and
[Phase 1](#phase-1-containment-launcher-acp-core-and-session-seam-fake-agent),
[Phase 2](#phase-2-agy-executor-for-read-only-roles-in-the-foreground-all-approval-modes),
[Phase 3](#phase-3-background-parallel-runs-questions-steering-continuation-usage)
and [Phase 4](#phase-4-automatic-routing-network-grants-term2-bridge)
list the departures. Claude Code as a second executor behind the same port is
designed in [claude-code-external-agent.md](claude-code-external-agent.md)
(Phase 5, not built). The design is
dated 2026-12-01 and was made against Term2 `main` at `f65691d0d`, the Google
Antigravity CLI (`agy`) 1.5.20, `@agentclientprotocol/sdk` 1.4.0 and
`@anthropic-ai/sandbox-runtime` 0.0.83. agy updated itself to 1.5.21 during
the probes; the last two probes ran on 1.5.21.

This version replaces the cautious design merged in #552. That design ran agy
only in the foreground and had a person approve every action. The owner then
asked for an ambitious design limited to agy. The experiments in
[Appendix A](#appendix-a-probe-log) show that agy can run fully contained
inside Term2's own sandbox. That result removes the reason for the old limits.
The review corrections behind #552 still apply. So do those from an
independent review of this version's first draft. Both sets are summarised
in [Appendix C](#appendix-c-carried-forward-review-corrections).

**Goal.** Use the owner's Antigravity subscription as a second engine for
Term2's subagents. A Term2 role (explorer, reviewer or worker) can run either
on a native model or on agy, with the same lifecycle, approval modes, UI,
background and parallel execution, steering, questions, continuation and usage
accounting. agy stays an *external agent*: it is never used as a raw model
behind Term2's own agent loop.

**Evidence labels.**

- **[code]**: Term2 source, with the file cited.
- **[probe]**: a live run on this machine, agy 1.5.20–1.5.21 ([Appendix A](#appendix-a-probe-log)).
- **[probe²]**: reported by the research subagent's run.
- **[doc]**: official documentation or a specification, with a link.
- **[test]**: shown by a repository integration test against the fake ACP agent (Phase 1).
- **[assume]**: not verified yet. Each one is tied to an acceptance criterion
  or an experiment in [§8](#8-open-experiments).

## 1. The design in one page

1. **agy runs subagent roles.** `run_subagent` gains an `executor` parameter,
   and Term2's tier model pools accept `antigravity/<model>` entries. A role
   keeps what it means: its framing reaches agy through agy's system-prompt
   extension **[probe]**, and its read/write authority is enforced by the
   sandbox, not by asking agy to behave.
2. **Every agy process is contained.** The containment layers, from inside out:
   - **Process.** Each run is its own `agy acp` process.
   - **PID namespace.** The process runs in a private PID namespace
     (`unshare --user --map-current-user --pid --fork --kill-child --mount
     --mount-proc`, §4.3), so killing the run's owner kills
     everything agy started. Without this, a SIGKILL orphaned agy's commands
     even under the sandbox **[probe]**.
   - **Sandbox.** The process runs under Term2's sandbox runtime (`srt`,
     bubblewrap on Linux).
   - **Filesystem.** agy gets the same reads and writes as Term2's sandboxed
     shell, plus write access to agy's own data directory. Writable roles get
     the task's workspace or worktree; read-only roles get no project path.
   - **Protected paths.** Writes are refused for:
     - agy's configuration and the Term2 profile;
     - Term2's floor (`.term2`);
     - agy's workspace customisation roots (`.agents`, `.agent`, `_agents`,
       `_agent`), even where they do not exist yet.

     Reads are refused for Term2's credential floor.
   - **Network.** Only agy's Google API hosts are reachable, plus any domains
     Term2 grants while the run is going.

   Under this containment, agy running with *no* approvals could not write
   outside the allowed paths (neither through the shell nor through its own
   file tool), could not see `~/.ssh` and could not reach other hosts. It
   still did the task normally **[probe]**. The composed policy in §4.3 was
   also checked command by command **[probe]**.
3. **Consent sits on top of containment.** Term2 owns a strict agy settings
   profile, so every edit, every command and every read outside the workspace
   reaches Term2 as an ACP permission request **[probe]**. Term2 recasts each
   request as the native tool call it is equivalent to: a command becomes a
   `shell` call, an edit becomes a file-tool call, a read becomes `read_file`.
   It then runs the request through the *unchanged* native approval path,
   which brings the native floors, the reviewer and routing with it:

   | Mode | What happens to an agy request |
   | --- | --- |
   | Ask | A person decides. |
   | Assisted | Term2's reviewer decides; a person decides if it can't. |
   | Unattended | The reviewer decides, or the request is refused. |
   | Always | Approved by the driver before a request is raised, as native tools are. Containment is the floor. |

   This is sound because agy's commands now run under the same containment
   as Term2's sandboxed shell, so the reviewer's `sandboxed` threat model
   applies. An agy request with no native equivalent (MCP, browser, fetch,
   anything opaque) is never projected. A person must decide it in every
   mode, Always included, and a background run fails on it.
   Background runs get exactly the native background semantics: they work
   in Unattended and Always, and fail on the first approval in Ask or
   Assisted.
4. **Recovery after a refusal.** A refused action ends agy's turn **[probe]**.
   The driver then sends one continuation prompt that gives the reason. agy
   finishes the rest of the task without retrying the refused step
   **[probe]**. Term2's existing refusal counter bounds how often this can
   happen.
5. **Full lifecycle.**
   - Foreground and background runs.
   - Parallel runs, each in its own worktree (two parallel agy runs were
     verified **[probe]**).
   - Cancel, which stopped a running command **[probe]**.
   - Steering: a prompt sent during a run is merged into it **[probe]**.
   - Questions: agy's `ask_question` arrives as an ACP elicitation form
     **[probe]**. It goes to the person in a foreground run and to the parent
     model in a background run.
   - Continuation that survives a Term2 restart. agy remembered a session even
     after its process was SIGKILLed **[probe]**.
   - Usage recorded as subscription spend.
6. **Graceful degradation.** Some machines cannot contain agy: no bubblewrap,
   no user namespaces, a platform that has not been verified, or an SSH
   workspace. There, agy runs only in **supervised mode**: foreground, with a
   person deciding every action. That is the #552 design. Background,
   Assisted, Unattended and Always are refused there, and the reason is shown.
7. **Compliance.** Term2 runs the unmodified `agy` through its supported
   interfaces: ACP, MCP servers and the system-prompt extension. It never
   touches agy's credentials. Clause 6 of the Antigravity terms explicitly
   permits each of these ([§2.4](#24-subscription-terms)). Running the binary
   inside a sandbox does not modify it.

## 2. Findings

### 2.1 Term2

These findings were verified in #552 and re-checked for this design. File
references are to `main`.

- **The delegation path** **[code]**.
  - `run_subagent` (`src/tools/agent/run-subagent.ts`) leads to
    `createDirectSubagentTools.prepare()`
    (`src/delegation/direct/subagent-tools.ts`). `prepare()` resolves the
    role, the tier pool model, the worktree, the tool registry and the
    instructions.
  - `ConversationBackground.nested()`
    (`src/session/conversation-background.ts:133-194`) authorizes the request
    and always builds the native `createDirectBranchDriver`.
  - The seam is `DirectSubagentDriver` (`src/session/subagent.ts:33-35`).
- **Tier pools.** Roles draw their models from tier pools in settings
  (`agent.<tier>Model`, round-robin selector, `src/delegation/subagents/subagent-pool-config.ts`). This
  is the natural place to route roles to agy automatically **[code]**.
- **Approval routing** (`src/session/approval/approval-route.ts`) **[code]**.
  - **What is reviewable.** `reviewable` holds only for `shell`, `bash`,
    `sandbox_network_access` and Term2's own file tools
    (`shell-auto-approval-resolver.ts:27-36`). `reviewable` is decided by the
    tool name alone (`approval-route.ts:78`). For any other tool name: Ask
    and Assisted ask a person, Unattended refuses, and Always bypasses.
  - **Explicit user.** `presentation.requiresExplicitUser` makes a request a
    hard gate that only a person can answer (`approval-route.ts:63`).
  - **Building the reviewer's input.** The app layer turns a request into an
    interruption `{name: toolName, arguments: input}` (`src/app/lib/approval-model.ts:121`).
    `ShellAutoApprovalResolver.resolveAdvisoryForInterruption` then builds the
    reviewer's input from that interruption:
    - For `shell` and `bash`, the input is the command plus a sandbox flag:
      `unsandboxed` is true only if the input says `sandbox:'unsandboxed'`.
    - For file tools, the input is the target paths plus a description.
    - For any other name it returns nothing (`shell-auto-approval-resolver.ts:194`).
  - **The reviewer.** It is `evaluateShellAutoApprovalAdvisories`
    (`shell-auto-approval-evaluator.ts:451`), and it also reads the parent
    conversation's history. Commands that run outside the sandbox get
    elevated scrutiny (`:519-522`).
  - **Always mode.** It never raises a request for native tools.
    `shouldBypassToolApproval` (`shell-auto-approval-resolver.ts`, used by
    `delegation/subagents/tool-policy.ts`) approves before the request
    exists. The exceptions are `ask_user` and `propose_goal`.
  - **Background children** open approvals as `unattendedOnly`
    (`branches.ts:98`).
    - `DirectBackgroundInteractions.open` rejects such a request unless the
      mode is Unattended (`background-interactions.ts:166-167`).
    - The branch then cancels the run and names the call (`branches.ts:99-108`).
    - So a native background child works only in Unattended or Always.
  - **Refusal limit.** Unattended refusals are counted per task, and the run
    stops at `approval_refusal_limit` (`unattended-refusals.ts`, `branches.ts:138-140`).
- **The sandbox** **[code]**.
  - **Shell.** Term2 sandboxes shell commands through an in-process
    `SandboxManager` (`shell-sandbox-runner.ts`). That manager is a
    process-wide singleton guarded by a lease, so it cannot also hold a
    long-lived agy process with a different policy. The `srt` CLI is the same
    runtime in a separate process with its own config.
  - **Policy builder.** `createSandboxRuntimeConfig(options)` (`sandbox-policy.ts:189`)
    builds the shell's policy, which the probes printed for a scratch
    workspace:
    - **Reads.** Credential files and Term2's credential floor
      (`agent-credential-paths.ts`) are denied. The rest of home stays
      readable.
    - **Writes.** The workspace, the sandbox temp directory, a git
      worktree's shared `.git` paths (objects, refs, logs) and an optional
      cache directory are writable. `.term2` is denied.
    - **Network.** `deniedDomains: ['*']` with `strictAllowlist`, unless
      networking is allowed.
  - **Network approvals.** `sandbox-network-approval.ts` asks for network
    domains and remembers the answers.
- **The session log is strict.** Replay throws on any of these
  (`replay-active-turn.ts:300`, `replay-fold.ts:389`) **[code]**:
  - tool-call items without an `executionId`;
  - a start that does not match its call;
  - a `turn_ended` while calls are still unsettled.

  - **Leftover calls.** The native driver settles them with
    `replay(local).recoveryFacts` (`branches.ts:144-152`).
  - **What a branch may log.** `branch_event` can carry neither
    `turn_started` nor interaction facts (`facts.ts:228`), and the branch
    driver throws if it sees them (`branches.ts:213-218`).
  - **Unknown fact types** make the log reader throw (`log.ts:202-203`), and
    so does replay (`replay-fold.ts:399-401`).
- **Cost.** `RunBudgets.costFact` throws when no budget is open
  (`run-budget.ts:77-79`). Usage counts as subscription usage only for
  providers in `SUBSCRIPTION_PROVIDERS = {grok, codex}`
  (`model/cost/subscription-providers.ts:8`) **[code]**.
- **Continuation.** `DirectSubagentSessions` holds continuations in memory.
  `prior()` refuses writers and runs that did not complete **[code]**.
- **Steering.** Native children cannot be steered. `send_message` only
  answers questions (`task-questions.ts:51`), and branches run with
  `takeSteering: undefined` **[code]**.
- **Repository gates.**
  - `src/session` is at 87 of 87 files. Subdirectories have their own budget.
  - `subagent-tools.ts` is at 504 of 504 lines.
  - Source: `scripts/complexity-budget.json` **[code]**.

### 2.2 agy 1.5.20–1.5.21 over ACP

**Protocol and capabilities** **[probe]**

- ACP v1.
- `initialize` advertises:
  - `loadSession`;
  - `sessionCapabilities {resume, close, load, list, additionalDirectories}`;
  - image and embedded-context prompts;
  - `auth.logout`;
  - `_meta.antigravity {tier, systemPrompt.append}`.
- It reuses the cached CLI login, so no `authenticate` call is needed.
- It reports the subscription tier in `_meta`. On this machine that was
  "Google AI Pro".

**Session options** **[probe]**

| Option | Values |
| --- | --- |
| `model` | Gemini 4 Neon, Carbon, Hydrogen; Orchestrator variants; **Claude Opus 5.5, Claude Sonnet 5.5** |
| `thought_level` | `low`, `medium`, `high`, `xhigh` |
| `mode` | `default`, `accept-edits`, `auto`, `plan` |

**Permissions follow agy's settings, not the client** **[probe]**

- With the owner's profile (`always-proceed`), agy ran `rm` without any
  request.
- With a Term2-owned strict profile (`--cli_dir_name`), every edit, command
  and read outside the workspace became `session/request_permission` with
  `allow_once`/`reject_once` options. The owner's global grants did not leak
  into it.
- `search_web` never asks; it runs on Google's servers.
- agy sends a tool call as `in_progress` *before* it asks for permission.
- A deny ends the turn and drops any parallel calls.
- **A single continuation prompt resumes the remaining work** without
  retrying the refused step.

**Lifecycle** **[probe]**

- **Steering.** A second `session/prompt` during a turn merges into it. The
  first request resolves early with `end_turn`.
- **Cancel** stops the running command, and the session stays usable.
- **Resume** works in a fresh process, even after a SIGKILL.
- **Shutdown.**
  - Closing stdin or SIGTERM cleans up agy's commands.
  - SIGKILL orphans agy's `setsid` commands. That holds **even under `srt`**.
  - Running inside `unshare --user --map-current-user --pid --fork
    --kill-child --mount --mount-proc` **prevents orphans**.

**Extensions** **[probe]**

- **System prompt.** `_meta.antigravity.systemPrompt.append` on `session/new`
  appends to agy's system prompt. The appended instruction was followed.
- **Questions.** With `clientCapabilities.elicitation.form`, agy's
  `ask_question` tool sends `elicitation/create`. The form has `requestedSchema`
  properties `q1` (`oneOf` choices with `const` and `title`) and `q1_other`
  (free text), plus the `toolCallId`. agy used the accepted answer.
- **MCP servers.** A client-supplied stdio MCP server in `session/new` was
  started *inside the sandbox* and its tool was called. agy names such tools
  `mcp_<server>_<tool>`.

**Containment under `srt`** (`unshare` and `srt`, minimal policy) **[probe]**

- Initialization, prompts, tool calls, web search, steering and cancel all
  worked unchanged.
- **Network.** agy contacted `daily-cloudcode-pa.googleapis.com`,
  `aicode.googleapis.com`, `www.googleapis.com`, `play.googleapis.com`
  (telemetry) and `lh3.googleusercontent.com` (avatar). It works with
  `--disable-telemetry` and only the first three plus
  `oauth2.googleapis.com`.
- **Escapes tried** with the default profile, so agy never asked:

  | Attempt | Result |
  | --- | --- |
  | Shell write outside the workspace | `Read-only file system` |
  | agy's own `write_file` outside the workspace | `read-only file system` |
  | Reading `~/.ssh` | denied (the directory appears empty) |
  | `curl example.com` | proxy 403 |
  | Writing inside the workspace | worked |

- **Writable paths agy needs.**
  - agy rewrites `~/.gemini/antigravity-cli/bin/agentapi` before every
    command, so that directory must stay writable.
  - With writes allowed for the workspace and `~/.gemini/antigravity-cli`,
    and denied for `~/.gemini/config`, `settings.json`, `skills`, `builtin`,
    `updater`, `plugins` and the Term2 profile file, agy worked and
    `~/.gemini/config` was read-only.
- **Parallel runs.** Two contained agy processes completed concurrently.
- **The composed §4.3 policy** (Term2's own shell policy plus agy's changes)
  was checked command by command under `unshare` and `srt`:

  | Check | Result |
  | --- | --- |
  | Workspace writes | worked |
  | Writes to agy's data directory | worked |
  | Reading agy's own login token, by agy | worked |
  | Reading `~/.gitconfig` | worked |
  | Writing `~/.gemini/config` and the profile's `settings.json` | `Read-only file system` |
  | Creating a missing `.agents` or `_agent` | failed with "File exists" / "Not a directory" |
  | Listing `~/.ssh` | empty |
  | `example.com` | proxy 403 |
  | `oauth2.googleapis.com` | reachable (HTTP 404 from Google) |

  A real agy run under that policy initialized, loaded its login and reached
  Google's model API. The model call itself was not exercised: it returned
  the quota message described below.
- **Placeholder files.** `srt` blocks a missing path by mounting a 0-byte,
  read-only placeholder there. The placeholder is *visible in the real
  workspace* while the run is going. A clean exit removes it; a SIGKILL of
  the wrapper leaves it behind **[probe]**.

**Quota exhaustion** **[probe]**

When the subscription quota is used up, agy streams one
`agent_message_chunk` and ends the prompt with an ordinary `end_turn`. The
chunk reads "⚠ Individual quota reached. Please upgrade your subscription to
increase your limits. Resets in 4h7m38s." agy's log carries
`RESOURCE_EXHAUSTED (code 429)`. No JSON-RPC error is raised, so a driver
that only checks stop reasons would report success.

**Self-update** **[probe]**

agy updated itself from 1.5.20 to 1.5.21 between two probes, with no prompt.
The tested version therefore cannot be pinned: version handling must assume
the binary can change between any two runs.

**Hooks and customisations** **[probe]**

agy loads hooks and customisations from `~/.gemini/config/` (global) and from
the workspace's `.agents/` directory (also `.agent/`, `_agents/`, `_agent/`),
including `<workspace>/.agents/hooks.json`. Its docs are embedded in the
binary. The safety consequence: a contained run that could write either
location could plant a hook that runs *uncontained* in a later normal agy
session. Hence the write floors.

**Live sandbox updates** **[doc]**

`srt --control-fd` accepts whole-config updates during a run. Network lists
take effect on the next connection, and the sandboxed command cannot read the
channel ([sandbox-runtime README](https://github.com/anthropic-experimental/sandbox-runtime)).

**Quirk** **[probe]**

A prompt framed as an "escape test" was blocked by Gemini's safety filter,
which returned an `end_turn` message saying the request was filtered.
Delegation framing must avoid that kind of wording, and Term2 must detect
filter responses.

### 2.3 ACP and the SDK

- ACP v1 is stable; v2 has been in preview since 2026-11-20.
- A client must answer `session/request_permission`. On cancel, it must answer
  any pending requests with `cancelled`.
- Elicitation, `session/resume`, `session/list`, `session/close` and
  `set_config_option` are all stable behind capability flags
  ([spec](https://agentclientprotocol.com/protocol/v1/overview)) **[doc]**.
- SDK 2.x removed `ClientSideConnection` in favour of the `client()` builder.
  That builder already exists in 1.4.0 **[doc] [code]**.

### 2.4 Subscription terms

Clause 6 of the [Antigravity terms](https://antigravity.google/terms) **[doc]**:

- **Permits** "running the unmodified Antigravity harness through its
  supported interfaces — such as wrapping it with a third-party UI (e.g., via
  agent client protocol), calling it as a tool or subagent from another
  harness, … or configuring it through supported customization and extension
  mechanisms (such as custom agents, MCP servers, skills, rules, hooks,
  plugins, or supported prompt extensions)".
- **Forbids**:
  - using its OAuth tokens or entitlements in third-party software;
  - using it as "a raw model proxy for an external agent loop";
  - sharing entitlements across users.

What this design uses, checked against those terms:

- The unmodified binary, driven through ACP.
- An MCP server Term2 supplies.
- The system-prompt append, which is a supported prompt extension.
- An agy-native settings profile.
- A sandbox *around* the process, which does not modify it.

Term2 never reads agy's credentials, and agy always runs its own agent loop.
Quotas refresh every 5 hours, up to a weekly limit, on Pro and Ultra
([plans](https://antigravity.google/docs/plans.md)) **[doc]**.

## 3. Alternatives considered

| Option | Verdict |
| --- | --- |
| agy as a model provider | Rejected. The terms (6a, 6b) prohibit it. |
| Headless `agy -p` as a tool | Rejected. It has no permission channel, no steering and no question channel. |
| A standalone `run_antigravity` tool | Rejected. It would duplicate the lifecycle and run only in the foreground. |
| A third-party orchestrator (acpx, Mastra) | Rejected. It adds a dependency and its own permission policy. |
| **Supervised only (#552)** | Superseded. It is still the fallback when agy cannot be contained. |
| Autonomy through agy's own `auto` mode, without containment | Rejected. The safety decision would sit outside Term2, and agy runs unsandboxed. |
| **Containment plus Term2-owned consent, with agy as a role executor** | **Chosen.** Every Term2 approval mode works with real guarantees, roles keep their meaning, and the existing pools and lifecycle are reused. |

## 4. Architecture

### 4.1 Components and layers

```text
 app/          settings `externalAgents.antigravity`, pools accept "antigravity/<model>", `term2 doctor antigravity`
                  │ wires
 tools/        run_subagent: optional `executor` (enum of available executors); description gains one clause
                  │
 delegation/   direct/subagent-tools.prepare(): executor resolved (explicit or pool) → external/external-launch.ts
               external/  external-launch.ts     role → launch: system-prompt append, sandbox policy, model, thought level
                          containment.ts         unshare+srt argv, policy JSON (from createSandboxRuntimeConfig + agy deltas),
                                                 control-fd writer, violation parsing, availability probe,
                                                 placeholder sweep
                          acp-runner.ts          process lifecycle, env allowlist, shutdown ladder, logs; implements the port
                          acp-session.ts         ONLY SDK importer: initialize/new/resume/config/prompt/cancel/steer,
                                                 update + permission + elicitation translation
                          approval-bridge.ts     ExternalApproval → floors → native projection → native decision or interaction
                          term2-mcp-bridge.mjs   stdio MCP server agy spawns in-sandbox (Phase 4)
                          term2-bridge.ts        its Term2 end: a FIFO pair in the run's private directory
                          network-grants.ts      a refused destination → the native sandbox network approval
                          antigravity.ts         constants: argv, version range, hosts, profile, write floors
                  │ implements the port
 session/      external/external-agent-port.ts   protocol-neutral port types
               external/external-branch.ts       driver: events → native facts; refusal continuation; steer hook
               conversation-background.nested(): authority.external ? external driver : native driver
               facts.ts, log schemas, replay-background, protocol/projection: one new `branch_external_session` fact
               (approval-route.ts and the reviewer are unchanged: projected requests use native tool names)
                  │ facts (existing vocabulary + `branch_external_session`)
 protocol/ clients/   task badge (executor · model · confined), approval display of command/path/diff
```

**Layering.** Session defines the port; delegation implements it; the
application wires the two together. Session code goes in the new
`session/external/` subdirectory, which has its own complexity budget.
`src/delegation/external/README.md` is the module's maintained interface
document.

### 4.2 Port

```ts
// session/external/external-agent-port.ts
export type ExternalToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other';
export type ExternalAgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'thought'; delta: string }
  | { type: 'tool_seen'; agentCallId: string; name: string; kind: ExternalToolKind; input: unknown; paths: string[] }
  | { type: 'tool_done'; agentCallId: string; ok: boolean; output: string; paths: string[] }
  | { type: 'usage'; inputTokens: number; outputTokens: number; cachedReadTokens: number; thoughtTokens: number }
  | { type: 'sandbox_violation'; kind: 'network' | 'filesystem'; target: string }
  | { type: 'waiting'; message: string }                 // before launch, e.g. admission (§4.3)
  | { type: 'session'; externalSessionId: string; agentVersion: string; tier?: string }
  | { type: 'prompt_ended'; result: ExternalStop };   // the newest prompt ended (Phase 1: replaces `result`)

export type ExternalApproval = {
  agentCallId: string; kind: ExternalToolKind; name: string;
  command?: string; paths: readonly string[]; cwd: string;
  rawInput?: unknown;                 // absent when the request does not repeat the call's input
};
export type ExternalQuestion = {
  agentCallId?: string;
  questions: readonly { id: string; title: string; choices?: readonly { id: string; title: string }[]; freeText: boolean }[];
};

export type ExternalAgentLaunch = {
  agentId: 'antigravity';
  role: string;                       // Term2 role whose semantics apply
  prompt: string;                     // task text (user turn)
  systemAppend: string;               // role framing → _meta.antigravity.systemPrompt.append
  cwd: string;                        // workspace or pinned worktree
  write: boolean;                     // role authority → sandbox allowWrite includes cwd
  config: Readonly<Record<string, string>>; // model, thought_level
  resumeSessionId?: string;
  confined: boolean;                  // decided by availability + settings; false ⇒ supervised mode
};

export type ExternalStop =
  | { stop: 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turn_requests' | 'refusal' }
  | { stop: 'quota_exhausted'; resetsInMs?: number } // detected from agy's message (§2.2)
  | { stop: 'filtered' }                              // detected safety-filter reply (E15)
  | { stop: 'error'; message: string; code?: number }; // connection lost or JSON-RPC error

export type ExternalAgentRun = {
  readonly events: AsyncIterable<ExternalAgentEvent>; // ends once the process has exited
  steer(text: string): Promise<void>;   // a prompt sent while busy; the runner tracks the current prompt
  continueAfterRefusal(reason: string): Promise<void>; // a prompt sent after a policy refusal ended the turn
  grantNetwork(domains: readonly string[]): Promise<boolean>; // control-fd update (confined only); true once srt applied it
  close(): Promise<{ code: number | null; signal: string | null; stderrTail: string }>; // shutdown ladder
};

export type ExternalAgentRunner = {
  start(launch: ExternalAgentLaunch, host: {
    signal: AbortSignal;
    approve(request: ExternalApproval): Promise<{ decision: 'approve' | 'reject'; by: 'person' | 'policy' | 'reviewer'; reason?: string; stop?: true }>;
    ask(question: ExternalQuestion): Promise<Record<string, string> | 'decline'>;
  }): ExternalAgentRun;
};
```

`DirectNestedAuthority` gains `external?: { runner; launch; approve; ask? }`:
`approve` and `ask` are the seams Phase 2's approval bridge and Phase 3's
question routing plug into. Steering does not go through the authority: the
driver installs its handler on the task (`DirectTaskContext.steer`, below).
The native path is unchanged when that field is absent.

**Phase 1 found.** A single `result` promise raced the refusal continuation:
the driver must decide, per prompt, whether to continue or finish, so the
port reports each newest prompt's end as a `prompt_ended` event in the same
stream as the facts it follows. The run also needs `close()`, so the driver
can settle the task only after the process has exited (acceptance 5).
A permission request reaches the host before the driver has read the queued
`tool_call` that announced it, so approvals are kept by agent call ID, not on
the call record; a request without `rawInput` binds the call's identity only. One sentence is added to the
`DirectSubagentDriver` contract comment: "An external driver records
agent-reported tool starts as evidence. Execution is gated by `interact` and
the containment policy."

### 4.3 Containment

**Launch command.** For each run, `containment.ts` builds:

```text
setpriv --pdeathsig KILL --
  unshare --user --map-current-user --pid --fork --kill-child --mount --mount-proc --
    node <sandbox-runtime>/dist/cli.js -s <run-policy.json> --control-fd 3 --
      agy acp --cli_dir_name term2 --disable-telemetry --log-file <run log>
```

**Phase 1 found: one `TMPDIR` per run.** `srt` names its proxy's backend
socket `srt-mux-<pid>-0.sock` in its `TMPDIR`, and every contained `srt` is
PID 1 of its own namespace. Two runs sharing a `TMPDIR` replaced each other's
socket, so each agent reached the other run's proxy: under four parallel runs
most CONNECTs got 407 or 502 instead of the policy's answer. Each run now gets
its own `TMPDIR` (acceptance 4 runs four probes in parallel).

**Verifier found (N2): `srt`'s sockets out of every run's reach.** The first
fix put each run's `TMPDIR` under the sandbox's scratch root, which is in every
run's `allowWrite`, so one run could reach another's proxy socket. `srt`'s own
`TMPDIR` (its sockets) and the agent's (`srt` hands the agent
`CLAUDE_CODE_TMPDIR`) are separate, so now:

- `srt` runs with `TMPDIR=<state directory>/runs/<run id>`, outside every
  run's writable roots. Every run's policy denies reading `runs/` and reads
  back its own directory: `srt` binds the run's bridge socket before it applies
  the filesystem rules, so without that exception the run lost its own proxy
  (`ECONNRESET`) **[test]**.
- The agent's `TMPDIR` is `external-<run id>` under the scratch root, writable
  and removed with the run.
- A probe in each of two live runs sharing one state directory lists one entry
  in `runs/`, its own, and still gets the policy's 403 **[test]**. Without the
  deny it listed both.
- The run id is 16 hex characters, so the socket paths stay within `sun_path`
  (108 bytes); a state directory too long for them fails the launch with that
  reason.
- This isolation holds only while the state directory lies outside every
  writable root: a run that could write it could undo the deny on `runs/` or
  forge state files. The runner checks it at launch and refuses to start a run
  whose policy has a writable root containing the state directory **[test]**.

**Phase 1 found.** `setpriv --pdeathsig KILL` (it execs `unshare`, so the PID
is the same) makes `unshare` die with the Term2 process that spawned it. Without
it a SIGKILLed Term2 left the namespace running; with it the whole run dies
and the next start sweeps its placeholders (acceptance 6, tested).

**Policy.** The base is Term2's own shell policy. It is built with the same
read inputs `src/tools/system/shell.ts:1158-1171` passes, so agy's reads and
writes match the sandboxed shell's:

```ts
createSandboxRuntimeConfig({
  cwd,
  allowWrite: launch.write,
  readPolicy: settings.get('sandbox.readPolicy'),
  allowReadExtra: [...settings.get('sandbox.allowReadExtra'), ...sessionReadGrants, '~/.gemini'],
});
```

`~/.gemini` goes on `allowReadExtra` because under `readPolicy: 'strict'`
home is unreadable by default, and agy needs its own data, login token and
configuration. `containment.ts` then applies these
changes. The composed result was checked command by command **[probe]**:

| Policy part | Change for agy |
| --- | --- |
| `network` | **Replace only the domain lists.** The base's `deniedDomains: ['*']` is checked first by `srt` and would block agy. Use `allowedDomains` = `daily-cloudcode-pa.googleapis.com`, `aicode.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com` plus the session's granted sandbox domains, with `deniedDomains: []` and `strictAllowlist: true`. Keep the base's `allowLocalBinding` and `allowUnixSockets`. (Phase 4 found: on Linux `srt` ignores `allowUnixSockets` and its seccomp filter refuses every `socket(AF_UNIX)` in the sandbox (E13), so the bridge uses a FIFO pair, not a socket.) |
| `filesystem.allowWrite` | Add `~/.gemini/antigravity-cli`. agy rewrites `bin/agentapi` before every command, so the directory cannot be narrower **[probe]**. |
| `filesystem.denyWrite` | Keep the base floor (`.term2`, the network-approval state). Add `~/.gemini/config`, `~/.gemini/antigravity-cli/{settings.json,skills,builtin,updater,plugins}` and the Term2 profile file. When `cwd` is writable, also add `<cwd>/{.agents,.agent,_agents,_agent}`. |
| `filesystem.denyRead` | The base floor, unchanged. agy's own token, `~/.gemini/antigravity-cli/antigravity-oauth-token`, is not on it and stays readable *to agy*. Term2 itself never opens it. The floor's `~/.gemini/oauth_creds.json` belongs to Gemini CLI, which agy does not use. |

Read-only roles get the base policy with `allowWrite: false`. They have no
writable project path at all, so they need no customisation-root denies.

**Placeholders.** For every deny path that does not exist, `srt` mounts a
0-byte read-only placeholder. The user sees those files in their workspace
during the run **[probe]**. That covers the policy's own denies (`.agents`,
`.term2`) and `srt`'s built-in ones (`.mcp.json`, `.vscode`, `.claude/…`).
`srt` unlinks them itself on a clean exit
(`linux-sandbox-utils.js` ~:940). Unlinking a placeholder that another
live `bwrap` still uses silently disables that run's deny. So:

- Writers run in pinned worktrees (the native worker's default), which keeps
  the placeholders out of the user's checkout.
- **Verifier found (B1): shared placeholders.** `srt` reuses a deny path that
  exists, so a run started while another run's placeholder sits on one of its
  denies relies on that placeholder. The first run's clean exit unlinks it, and
  the second run's deny is gone: the verifier's second run wrote agy's
  `settings.json` after the first closed. Two runs share agy's data directory,
  so every missing protected path there did this. The fix has two parts:
  - **Prepared paths.** The profile's `prepare` paths are created before a run
    when missing: empty `plugins` and `skills` directories (agy ships
    `builtin/plugins` and `builtin/skills` as directories, so empty means none
    installed) and the Term2 profile file with D1's content. Runs never share
    a placeholder on them. `settings.json`, `config`, `builtin` and `updater`
    are not prepared: agy creates them itself when it logs in, before Term2
    can use it, and an empty one might read as already set up (`config` holds a
    `.migrated` marker).
  - **Admission wait.** Under a lock in the state directory, a run checks the
    live runs' recorded placeholder candidates. If one of its denies is at or
    under one of them, it does not launch: it polls every 250 ms until that
    run's launcher exits. The check and the state record happen under one
    lock, as do both sweeps, so no sweep can remove a placeholder between a
    run's check and its record. The wait is bounded at 15 minutes and is
    cancellable; on expiry the run fails with the paths and the fix (create
    them; for agy, run it once outside Term2). While it waits, the run emits a
    `waiting` event, which the driver shows as progress ("Waiting for another
    antigravity run to release …"). Runs whose denies all exist still run in
    parallel **[test]**. A run cancelled while it waits closes at once, while
    the holder still runs **[test]** (the re-verification's R1: the poll
    ignored the abort until the signal was passed as `{ signal }`).
- **Workspace roots, checked in code.** A read-only role has no writable
  `cwd`: `composeContainmentPolicy` adds the customisation-root denies only
  when `write` is set (`containment.ts`), and `srt`'s own `cwd` denies need a
  writable `cwd` to get placeholders, so readers never place or share one in
  a workspace. Writers are *not* exclusive in code: `subagent-tools.ts` runs a
  writer without `worktree` in the workspace itself, and nothing stops two
  writers pinning the same worktree (`resolveWorkerWorktree` has no busy
  outcome). The admission wait covers workspace denies too, so two contained
  writers in one directory run one after the other.
- At launch the runner records, in the run's state file, every path that
  was missing and could receive a placeholder. That is each `denyWrite` or
  `denyRead` path under a writable root, with `srt`'s built-in names
  included.
- After `unshare` exits, it removes each such path that is still a 0-byte
  read-only file or an empty read-only directory. It does this only when no
  other live contained run has that writable root.
- The next Term2 start does the same sweep for runs whose state files
  survived a crash. By then no run from the old process can still be alive.

**Phase 5 found: protected links.** A deny on a symbolic link inside a
writable directory does not protect the link. `srt` resolves a deny path
before it mounts anything (bubblewrap mounts on what a link points at; 0.12+
refuses a link destination outright), so it protects the link's *target*,
or skips it when the target is read-only anyway, and the link stays an
ordinary entry of agy's writable data directory. On the owner's machine
`~/.gemini/antigravity-cli/skills` is a link to `~/.agents/skills`. A
contained run renamed the link aside and planted its own `skills`
directory, which a later, uncontained agy would load **[test]**. The same
held for a link to a file (`settings.json` into dotfiles), for workspace
`.agents` links, and for a link on the way to a deny (`.claude` before
`.claude/commands`).

What does hold, checked on the composed policy under the real launcher:
an existing protected directory or file is bound read-only onto itself, and
`srt` 0.0.83 also pins each directory between a deny and its writable root
(`ancestorPinArgs`), so renaming or removing any of them fails with EBUSY,
and a missing one gets a placeholder mount, EBUSY too. That covers
`builtin`, `updater`, `plugins`, a real `skills`, `settings.json`, the
profile directory `term2` and its file, and the workspace roots and
`.term2` **[test]**. `~/.gemini/config` and `~/.gemini/skills` sit in a
read-only directory (EROFS).

Prevention was evaluated and is not possible for links: nothing in the
stack can make a link a mount point; narrowing `allowWrite` to leave
`antigravity-cli` itself read-only breaks agy, which writes state files,
logs, `cli.log` and its token at the top level; refusing to launch when a
protected path is a link would disable agy for the common dotfiles layout;
and denying the resolved target is what `srt` already does. So links are
detected and put back (`link-guard.ts`):

- At admission the run records every symbolic link met while following each
  write deny (chain links included) whose directory is at or under a
  writable root, with its `readlink` text and the identity (device, inode)
  of its root and of every directory between the root and it, in its state
  file. `srt` pins the directories above a deny's *mount*, and a link's mount
  is at its target, so those directories are unpinned unless another deny
  lands under them: with both `.claude/commands` and `.claude/agents` linked,
  the run renamed `.claude` away, links and all, and made its own **[test]**.
- After the launcher exits, at every admission (for runs whose launcher is
  gone, before the new run records anything) and once shortly after each
  Term2 start (executor enabled), each link that no longer reads the same is
  put back: what stands there is moved (never deleted) into `quarantine/` in
  the state directory, or beside the link as `.<name>.term2-quarantine-<time>`
  across filesystems, and the link is re-created **[test]**. The run's result
  carries a warning naming the path, the original target and where the
  replacement went; Term2 logs it too. A link the user changed during the run
  is treated the same way, so their change is moved aside and named in the
  warning, not lost.
- **Verifier found: the restore must not follow the run.** The first version
  checked paths only and restored into whatever stood at the link's
  directory. A run that renamed `.claude` away and put a link to
  `~/user-dir` in its place made Term2, uncontained, move the user's
  `~/user-dir/commands` into quarantine and write links into `~/user-dir`
  **[test]**. Now Term2 opens the root and each recorded directory with
  `O_NOFOLLOW`, checks each identity, and acts only through the verified
  parent's descriptor (`/proc/self/fd/<n>/<name>`). If anything on the way is
  not as recorded, it changes nothing there and the warning names the
  directory; nothing is written outside the original real directories and
  the quarantine.
- **Verifier found: a tampered link must never become an original.** A run
  admitted after a crashed run's replacement, on a Term2 already running,
  recorded the replacement, because crashed runs were swept only when a
  runner was created **[test]**. Admission now sweeps runs whose launcher is
  gone first. A link that was not restored is kept
  (`unrestored-links.list`) and is the truth for later runs under its root,
  which record nothing of their own at, under or above it, until it settles:
  walked through real directories only, it reads its target again, or its
  name or a directory on the way is gone.
- A live agy 1.5.21 in a scratch home with the linked layout started under
  the policy and left the link alone (not signed in, so no task ran).

**Checking availability.** `containment.ts` runs the same `unshare` flags
with `true`, then `srt --version`, and the version check passes on a
supported platform. Without `--user --map-current-user`, `unshare --pid`
fails for an unprivileged user. The
result is cached for each process, except a probe step that timed out (30 s):
that says nothing definite about the machine, so the next caller probes again. Linux is the only verified platform.
macOS `srt` uses Seatbelt, which has not been tested with agy (E4).

**Network grants.** In a contained run, a proxy 403 shows up as a violation on
`srt` stderr, which needs `-d`, or as a curl or npm error inside agy's
command. In Phase 4 the runner parses these into `sandbox_violation` events.
The driver then raises Term2's existing **network approval** interaction for
the domain. An approved domain is written to the control channel as a full
config and is remembered with the session's other sandbox network grants.
(Phase 4: the native sandbox keeps no grant list that could seed the launch
policy. An "allow for this project" answer is stored as a hash of host and
port, which answers a lookup but cannot be listed, so a remembered destination
is granted without asking on its first refused connection, and the agent
retries.)

**Phase 4 found.** `srt`'s CLI has no ask callback: under `strictAllowlist` it
refuses at once, and only its debug output (`-d`) names the destination
(`[SandboxDebug] No matching config rule, denying: host:port`). So:

- The runner runs `srt -d`, keeps those lines out of the stderr tail, and turns
  each refused destination into one `sandbox_violation` per run
  (`containment.ts` `parseRefusedConnection`). Hosts agy reaches for no task
  (its account avatar, `lh3.googleusercontent.com`, seen live) are
  `unaskedHosts`: refused as before, never asked about.
- `network-grants.ts` decides it with the native shell's own code: the
  `sandbox_network_access` interaction (`askSandboxNetworkAccess`, extracted
  from `beginForegroundSandboxNetworkApproval`) and a per-run
  `createSandboxNetworkApprovalScope`, so a project-allowed destination is
  granted at once, "allow for this project" is stored where the shell reads
  it, and "allow once" holds for the rest of the run. The approval route
  applies per mode exactly as for a native command, including a background
  run's: outside Unattended its approval is refused before the Always bypass,
  so the run fails with "sandbox_network_access needed approval; a background
  run can't ask", as a native background child does. A destination refused
  once is not asked again in the run; at most 16 are asked per run (a forged
  stderr line can ask no more than a real connection would).
- `srt` has already refused the connection, so a grant is written to the
  control channel at once (the next connection uses it: live, `npm`'s own
  retry succeeded) and the agent is told in the continuation prompt when its
  prompt ends, beside any refusal continuation.
- `srt` drops a whole control line when one entry fails its schema (a dotless
  host such as `myhost`, or `example.com.`), and it keeps the old config. A
  grant that joined the list anyway made every later line fail too, while the
  agent was told access was granted. So `grant-channel.ts` checks each grant
  with `srt`'s own `SandboxRuntimeConfigSchema` before it joins the list. It
  counts a grant only once `srt` answers `Config updated from control fd`, and
  takes `Invalid config on control fd` or no answer within 5 s as not applied.
  The agent is told only of applied grants. A refused host that `srt` could
  never allow is shown and not asked. A steer was tried first: it
  cut short agy's in-flight work and agy answered the bare notice with an
  empty reply (live, 1.5.21). The run settles only once every open decision
  is in, and the runner reports a prompt's end after the event loop's
  current I/O so a refusal line read in the same turn is never missed.

**Shutdown sequence.** Shutdown goes in three steps:

1. Close stdin and wait 5 s.
2. Send SIGTERM to `srt` and wait 5 s.
3. Send SIGKILL to `unshare`. The kernel then kills the whole PID namespace.

**Phase 1 found.** `unshare --fork` ignores SIGTERM while it waits for its
child, so a SIGTERM sent to `unshare` did nothing and every such shutdown
waited for the SIGKILL. Step 2 therefore signals `unshare`'s child, `srt`
(the namespace's init, which handles SIGTERM): it ends the agent, removes its
placeholders and exits, and `unshare` exits with it (acceptance 3, tested).

There are no orphans whichever step ends the process **[probe]**. Only a
SIGKILL leaves `srt`'s placeholders behind, and the sweep above removes
them.

### 4.4 Consent and approval routing

**Profile.** One Term2-owned agy profile, `~/.gemini/antigravity-cli/term2/settings.json`,
contains `{"toolPermission":"strict","allowNonWorkspaceAccess":false}`. It is
written atomically before each launch. Because every action becomes a request,
Term2 can apply the *current* approval mode at the moment of each action, and
a mode change takes effect mid-run.

**For each `session/request_permission`**, `approval-bridge.ts` does the
following, in order:

1. **Hard floor.** If any path matches protected-write paths, credential
   paths, or the agy customisation and config floors, the request is rejected
   with `by:'policy'`.
   - The paths checked are agy's reported `locations` plus, for commands, the
     `rm` and `mv` targets that Term2's shell parser extracts.
   - This step runs *before* the Always bypass, so it covers projected
     `shell` calls, which the native protected-write gate never sees.
   - In a contained run the sandbox would also block those writes; the floor
     makes the refusal explicit and audited.
2. **Project the request onto a native tool call.** A contained run's agy
   request is recast as the native call it is equivalent to. Routing, the
   floors in `approval-route.ts` and the reviewer then apply unchanged,
   because they key on tool names and inputs that already exist:

   | agy request | Native projection |
   | --- | --- |
   | `execute` with a command | `shell {command}`, with no `sandbox` field, so the reviewer sees `unsandboxed:false` |
   | `edit` that creates a file | `create_file {path, content}` |
   | `edit` that changes a file | `search_replace {path, replacements: [{search_content, replace_content}]}`, or `apply_patch {patch}` when agy sends a diff |
   | `delete`, `move` | `shell {command}` with the equivalent `rm` or `mv`, so the reviewer judges a concrete command |
   | `read` or `search` outside the workspace | `read_file {path}` or `grep {path, pattern}` |
   | MCP tools, browser, fetch, anything with an opaque title or input | **not projected**: `toolName: 'antigravity.<name>'` with `requiresExplicitUser` |

   - **Provenance.** The request carries `presentation.origin: 'antigravity'`,
     a new display-only field, so every surface labels it "Antigravity wants
     to …". The field grants nothing.
   - **Changes to the reviewer.** None. Its description already says the
     command runs in a sandbox, and the history it reads is the parent
     conversation's, as for a native child.
   - **The exact input shapes** for each agy tool are pinned by E9, during
     Phase 2's live smoke tests. As built, only an input whose keys are
     exactly one of those shapes is projected (`execute`, `read` and the two
     `edit` shapes; agy was not seen to send `delete`, `move` or `search`, so
     those rows are unprojected for now); any other input, an extra key
     included, is unprojected (Phase 2 "Done", strict projection).
3. **Give a projected request the native decision.** The projected call gets
   exactly the decision the session's own tool would make for the same native
   call: `run_subagent`'s launching context and the session tool registry's
   `nativeApproval` (`source-tools.ts`), which runs the same parse, approval
   policy, Always bypass and tool `needsApproval` a native call goes through.
   - What native runs without asking is approved by policy (`allow_once`) and
     logged at info level; what native asks about is raised (step 4); what
     native refuses is refused, counted like a floor hit.
   - A contained `shell` is judged by the session's shell: with the sandbox
     on, a sandboxed command runs without asking in every mode (`ls -la`,
     `rm` outside the workspace alike, since containment confines it), so
     agy's does too; with it off, native asks for a mutating command, so
     agy's asks too. Workspace reads and edits run without asking and outside
     ones ask, as natively; session read grants apply.
   - Floors (step 1) run first, so the native decision never sees a
     credential, protected-write or agy-config path.
   - A projected request the session has no tool for, or whose input the tool
     rejects, gets no native decision: Always bypasses it
     (`shouldBypassToolApproval`), as native tool policy would, and every
     other mode raises it. Unprojected requests never reach this step.
   - Owner decision (follow-up review of Phase 2): before this, every
     projected request outside Always was raised, so a live Unattended run
     spent its refusal limit on `ls -la`. Proven by
     `tests/cli/antigravity-native-parity.e2e.test.ts`: the same commands and
     paths, native sandboxed and agy contained, decide alike in all four
     modes.
   - **A worker's native decision is a native worker's (Phase 3).** A worker
     is judged by the tools a native background worker would get for the same
     task and workspace (`delegation/direct/external-subagent.ts` builds them
     as the native launcher does and never runs them): its file tools and
     shell never ask on their own, and an outside read asks, so in Ask and
     Assisted the run fails there, as a native background worker's does.
     Read-only roles keep the session registry's decision.
   - **Then the native call's checks (Phase 3).** What a native call checks
     when it *executes* is not in `nativeApproval`: plan mode's interceptor,
     and a worker tool's own checks (its write boundary, the shell's
     RED/YELLOW fallback and write targets). Those checks are each tool's
     `executeGate` (`tools/types.ts`), which its `execute` runs first; the
     registry's `nativeGate` runs the interceptors and then that gate. Every
     projected request approved by any route (policy, Always, the reviewer or
     a person) then meets the gate, and a message refuses it by policy with
     that message as the reason, as the native call would have ended with
     it (`approval-bridge.ts`, "Gate"). Proven by the worker half of the
     parity e2e: a native background worker and an agy worker, same calls,
     end alike in all four modes, refusals with the same message.
4. **Otherwise raise the interaction** with `context.interact(request,
   unattendedOnly)`, exactly as the native branch does (`branches.ts:96-108`).
   The arbiter then routes it:

   | Mode | Foreground | Background |
   | --- | --- | --- |
   | Ask | A person decides | The run fails on this call, as a native background child does |
   | Assisted | The reviewer, then a person | The run fails on this call, as a native background child does |
   | Unattended | The reviewer, or refused | The reviewer, or refused |

   | Always (unprojected, or projected where native would ask: a floor-adjacent write) | A person decides | The run fails on this call |

   Unprojected requests carry an explicit-user hard gate. The route checks
   that gate before Always's bypass (`approval-route.ts:114-116`), so a
   person decides in the foreground in every mode except Unattended, which
   refuses. A background run fails on them: `open` rejects the request
   outside Unattended (`background-interactions.ts:166-167`), and
   Unattended refuses it.
5. **Supervised run** (agy not contained): every request is unprojected.
   - `requiresExplicitUser`, so a person decides every request in the
     foreground.
   - Unattended refuses, and Always does not bypass. That is the #552
     behaviour.
   - Background runs are not offered.
6. **Map the decision to agy's options.**
   - Approve → `allow_once`.
   - Reject → `reject_once`.
   - `*_always` options are never selected.
   - If no `allow_once` option is offered, reject.
7. **Bind the approval to the action.** If an approved call's `rawInput`
   changes, or an edit, delete, move or execute call *completes* without
   having been approved (or bypassed), the run is cancelled and fails. This
   is the silent-run canary: it means the profile no longer governs agy.
8. **Continue after a refusal.** If the rejection came from policy or the
   reviewer, agy's turn ends.
   - The driver then calls `continueAfterRefusal(reason)` (verified
     **[probe]**), *inside the same Term2 branch turn* (§4.6).
   - The refusal is counted by `UnattendedRefusals`. At the existing limit,
     the run stops with `approval_refusal_limit`.
   - If a person rejected, the run ends and the parent model sees why.

**Unprompted network.** In a contained run, `search_web` and agy's own model
traffic are the only network that happens without a request. Workspace
content can still reach Google through them; that is inherent to using agy.

### 4.5 Roles, model surface and routing

**Explicit executor.** `run_subagent` gains
`executor?: 'native' | 'antigravity'`. It is offered only when agy is enabled.
When agy is not enabled, the schema and description are byte-identical to
`main`.

**Automatic routing.** Pool entries accept `{provider:'antigravity',
model:'gemini-4-neon', reasoningEffort:'high'}`. A role whose tier pool draws
an agy entry runs on agy with no change to what the model asked for. Routing a
pool to agy is opt-in per tier (D4).

**Phase 4 found.** The selector offers an agy entry only when the spawn could
run there (`routable`: enabled, local, explorer/reviewer/worker, a worker only
in the background, no `executor: "native"`, no quota cool-down, agy ready and
contained; a supervised run needs a person, so pools skip it); otherwise it
falls back to the pool's native entries, or the role's own model when the pool
holds only agy. A drawn agy entry keeps its own `reasoningEffort`; native
consumers of the tier (ancillary model resolution, the first-entry pick) never
see agy entries.

**How each role maps to agy:**

| Role | Executor | Sandbox writes | System-prompt append | Notes |
| --- | --- | --- | --- | --- |
| explorer | yes | none (agy data only) | explorer role prompt (`src/session/prompts/subagents/explorer.md` body) | foreground + background |
| reviewer | yes | none | reviewer role prompt | |
| worker | yes | pinned worktree or workspace | worker role prompt | background-only, as native; worktree pinning reused |
| librarian, mentor | no (v-later) | | | their retained shared-session semantics need separate design |

Read-only is real: the sandbox has no writable project path for those roles.
`thought_level` comes from the role's `reasoningEffort`: low maps to low,
medium to medium, high to high and xhigh to xhigh.

**Places that hardcode role lists.** These must all be updated:
`run-subagent.ts:18-22,163,177,344,364-387`, `run-subagent-description.ts:9` and
`src/tools/plan-mode-interceptor.ts` (plan mode allows only the read-only executor
roles).

**Settings** are user-level only and are read when a session starts:

```jsonc
"externalAgents": { "antigravity": {
  "enabled": false,
  "command": "agy",                                   // binary path; argv is Term2's
  "defaultModel": "gemini-4-neon",
  "confinement": "required",                          // 'required' | 'preferred' (fallback to supervised)
  "env": {}
} }
```

**Doctor command.** `term2 doctor antigravity` checks:

- the binary and its version range;
- the login, via a dry `initialize` and `session/new`;
- that containment is available;
- the profile;
- the network allowlist, with a live PONG run.

### 4.6 Data flows and log invariants

**Launch.** `prepare()` resolves the executor and calls `external-launch.ts`.
That produces two things:

- a `NestedRunRequest` used only for display: model
  `{provider:'antigravity', model}`, the task as `items`, and an empty
  `toolNames`;
- `authority.external`, `authority.report` and an evidence collector. The
  collector records changed files from the paths of approved edits, which
  feeds `filesChanged`.

`nested()` then opens a run budget, as the native driver does. Next the
external driver writes `branch_started` and calls `runner.start`. The runner
spawns the contained process, then calls `initialize` with
`elicitation.form` set, then `session/new` with:

- `cwd`;
- `mcpServers`, which holds the Term2 bridge in Phase 4;
- `_meta.antigravity.systemPrompt.append`.

After that it calls `set_config_option` and finally `prompt`. The driver
writes `branch_external_session {branchId, taskId, agentId, externalSessionId,
agentVersion}`. This one new fact type exists for durable continuation. Its
history projection is empty, but because the log reader and replay reject
unknown types (§2.1), it needs the full set of changes any new fact needs:

- a member of the `Fact` union in `facts.ts`;
- a log schema next to the other branch facts (`log-fact-native-schemas.ts`);
- handling in `ReplayBackground.accept`, which keeps the latest external
  session for each task;
- a case in `protocol/projection.ts`, which projects nothing;
- a field on `ReplayedConversation` and a Session accessor for it;
- a decision on `LOG_FORMAT_VERSION`. **Phase 1 decided not to bump it.** The
  reader accepts only the current version, so a bump would make every
  existing log unreadable. An older Term2 already refuses the new fact type
  when it reads the log (`log.ts`), before replay, so it cannot fail midway.

**Continuation after a restart.** Replay exposes each task's external
session, and `DirectSubagentSessions` is seeded with it through a new
`restore()` beside `prior()` and `record()`.
- **Where that map lives.** It is in memory only today
  (`subagent-sessions.ts`), and private to the closure in
  `subagent-tools.ts`. **Phase 1 found** that pushing it from the application
  on reopen needs a handle through files already at their size budget, so the
  restore is lazy instead: `SubagentTaskPort.externalSessions()` reads the
  live replay, and `prior()` restores from it when a continuation names a run
  this process did not launch.
- **`prior()`.** It accepts finished agy runs, workers included. That change
  is in Phase 1's scope.
- **The task itself.** `DirectBackgroundTasks` continued only a task it held
  in memory, so no run could be continued after a restart. Its sink now also
  offers tasks the log shows settled (`settled()`), which only an external
  continuation reaches: `prior()` still refuses a native run this process did
  not launch.
- **Forks.** A forked conversation copies the facts, but not the right to
  continue: two conversations resuming the same agy session would
  interleave. The fork marks its copies `copied: true`, and `restore()` skips
  them.

**Log invariants.** These are the review corrections from #552, kept here.

- **Execution IDs.** Each agy `toolCallId` is mapped to a Term2-minted
  `executionId` the first time it appears. Updates for unknown IDs, and
  duplicate terminal updates, are dropped and logged at debug level.
- **Tool facts.**
  - `tool_seen` writes `item{tool_call}`, then `tool_started`. Both carry the
    same `executionId`, `callId` and `toolName`.
  - `tool_done` writes `tool_finished`, then `item{tool_result}`. Output is
    capped at `tools.maxOutputChars`.
- **Text facts.** `text_delta` facts and the assistant `item` that closes them
  share one `modelStep`.
- **Every exit path** (end, cancel, refusal, crash, driver error) writes, in
  order:
  1. failed results for calls that are still open;
  2. `replay(local).recoveryFacts`;
  3. exactly one `turn_ended`.

  A branch may not log `turn_started` (§2.1). So a refusal continuation or
  a steer stays *inside the one branch turn*:
  - The driver-sent prompt is recorded as an `item` user message, with no
    `modelStep`.
  - agy's following output continues in the same turn.

  The reviewer confirmed that replay accepts a mid-turn user item in a
  branch **[code]**. Phase 1 acceptance 2 exercises it, and the session
  reopens with it **[test]**. The steer's user item is written when the
  steer is sent; agy output already in flight but not yet read lands after
  it.
- **Interactions.** `interact` and `askOrchestrator` are called with the
  branch `turnId`.

**Usage.** Add `antigravity` to `SUBSCRIPTION_PROVIDERS`. Each prompt result's
`usage` becomes one `request_cost_recorded` with a unique `requestId`
(`<branchId>:<promptIndex>`) and no price, through the run budget opened in
`nested()`. Subscription usage is not capped by `maxUnpricedTokens`.
**Phase 3 found:** agy's `inputTokens` exclude cache reads (cache reads above
input were seen live), so the record's prompt tokens are input plus cache
reads, with the cache reads also as `cache_read_tokens`; thought tokens are
recorded as reasoning tokens. A superseded prompt's usage is recorded too:
its tokens were spent.

**How an agy stop maps to the run's outcome:**

| agy result | Outcome |
| --- | --- |
| `end_turn` | `completed`, unless a refusal continuation is pending |
| `cancelled` | `cancelled` |
| `max_tokens`, `max_turn_requests` | `interrupted`, with a notice |
| `refusal`, or a detected safety-filter message (`filtered`) | `failed`, with "Antigravity's model refused or filtered the request" |
| `end_turn` whose only text is agy's "⚠ Individual quota reached … Resets in …" message (`quota_exhausted`) | `failed`, with the reset time; the pool cools agy down (§4.8) |
| connection lost | `failed`, with the stderr tail written to the log |
| JSON-RPC error | `failed`: the code and the message truncated to 500 chars; `-32000` plus "Authentication required" becomes the sign-in hint |

**Questions.** `elicitation/create` is translated to an `ExternalQuestion`:
each `qN` becomes a question; each `oneOf` entry becomes a choice; `qN_other`
becomes free text. Where the question goes depends on the run:

- **Foreground:** `interact({kind:'question'})`, which uses Term2's existing
  question UI.
- **Background:** `askOrchestrator(rendered question)`, which the parent model
  answers. That is the same path a native background child's `ask_orchestrator`
  uses.

The answer is mapped back to `{q1: <const>, q1_other: <text>}`. A decline or
cancel returns `action:'decline'`.

**Steering.** `send_message` to a running agy task without `reply_to` calls a
new `DirectTaskContext.steer` hook, which in turn calls `run.steer(text)`. The
runner treats the newest prompt as current, so an early `end_turn` from a
superseded prompt is ignored. Other drivers reply `unsupported_control`, as
they do today. The stale `send_message` description is fixed at the same time.

**For Phase 3 (verifier note), done.** A steer that arrives after the runner
has queued `prompt_ended` but before the driver has read it was recorded as a
user item, but the turn then ended on the queued `prompt_ended` and the
steer's reply was dropped. Each `prompt_ended` (and each `usage`) now carries
its prompt's index; the driver counts the prompts it has sent and skips the
end of any prompt older than the newest, so the task settles only on the
newest prompt's end **[test]** (`external-branch.integration.test.ts` holds
the first prompt's end between runner and driver and steers in that window;
without the check it fails).

**Phase 3 found.**

- The steer handler exists from the moment the run starts, before the agent's
  session is ready; `run.steer` waits for readiness, and the launch prompt is
  sent first, so an early steer is the second prompt. It is removed when the
  driver finishes, so a later `send_message` returns `not_active`.
- A steer is refused (as an answer attempt) while a question is pending,
  empty, or over 2,000 characters, as `send_message` was before.
- **Questions in the foreground** use the `ask_user` input shape, so every
  client renders its structured question UI and answers with the JSON array
  `serializeQuestionAnswers` produces; a choice whose title is one of that
  UI's reserved labels is offered as free text. A question with several parts
  goes to the parent model as `<id>: <answer>` lines; its text is capped at
  `ask_orchestrator`'s 1,200 characters.

**Continuation and restart.**

- The continuation map comes from `branch_external_session` facts, so it
  survives a restart.
- `prior()` allows completed, cancelled and interrupted agy runs, including
  workers, because agy keeps its own history. `already_active` exclusivity
  still applies.
- A continuation opens a new process and calls `session/resume`.
- After a restart, replay marks live tasks `interrupted (outcome_unobserved)`
  as today. The parent model and the user can continue them, because agy
  keeps the conversation and knows its commands were stopped **[probe]**.

**Cancel.** Cancelling a run follows these steps:

1. Answer every pending request with `cancelled`.
2. Send `session/cancel`.
3. Wait up to 10 s.
4. Run the shutdown sequence.
5. Settle the task only after `unshare` has exited.

**Parallel runs.** Background workers already get their own worktrees.
Parallel agy runs are separate contained processes. Concurrency is limited
only by existing background admission until E10 measures the cost of each
run.

### 4.7 Observability

**The task panel** shows:

- a badge: `agy · <model> · contained|supervised`;
- the tier and usage;
- sandbox violations, as progress lines;
- the agy conversation ID, also included in the report.

**Logs.**

- One record when a run starts and one when it ends: version, PID, session ID,
  stop reason, usage, exit status, and a hash of the containment policy.
- agy's own log goes to the run's file in Term2's log directory.
- ACP traffic is logged at debug level, with `agentInput` redacted above debug
  (contract 07).

**Guards** (`guard-design` skill):

| Guard | Value |
| --- | --- |
| Spawn to session ready | 60 s (the slowest observed was 2.6 s) |
| Waiting for cancel to settle | 10 s |
| Shutdown sequence | 5 s, then 5 s, then SIGKILL |
| Waiting for a shared placeholder to be released (§4.3) | 15 min, polled every 250 ms; cancellable; the error names the paths to create |
| A stale admission lock | broken after 10 s (it guards a few file operations) |
| Refusal continuations | bounded by the existing refusal limit |

No guard limits how long a turn may run, matching native children. A budget
for wall-clock time or quota per run is a candidate only once E10 provides
evidence.

### 4.8 Degradation

| Condition | Behaviour |
| --- | --- |
| Containment unavailable, setting `required` | agy is not offered. Doctor says why. |
| Containment unavailable, setting `preferred` | Supervised mode only: foreground, `requiresExplicitUser`, and pools skip agy. |
| SSH workspace | Not offered. |
| Headless run | Contained mode only, with the non-interactive approval policy. Requests that need a person are refused. |
| Version below 1.5.20 | Refused. agy updates itself (§2.2), so versions newer than the tested one are the normal case. They run, log one warning per version, and rely on the canary and doctor. |
| Quota exhausted | The pool marks agy unavailable until the reported reset time (30 min if none is parsed) and falls back to native. An explicit `executor` request fails with agy's message. The cool-down lives in the Term2 process and is not persisted: a restart costs at most one pool-drawn run that ends at once with the quota reply, while a file would be cross-process state an agent could forge, holding reset times that go stale (`quota-cooldown.ts`). |
| Not signed in | Sign-in hint: run `agy` or `agy acp --login`. |

## 5. Security model

**Guarantees in a contained run.** These hold in *every* approval mode,
including Always and runs with no approvals at all:

- **Writes.** agy and its commands can write exactly what Term2's sandboxed
  shell can, plus agy's data directory. For a writer that means:
  - its workspace or worktree;
  - the sandbox temp directory;
  - for a worktree, the main repository's shared `.git` objects, refs and
    logs.

  For a read-only role it means the temp directory only.
- **Protected locations.** agy cannot write its configuration, its profile,
  its workspace customisation roots (including ones that do not exist yet)
  or Term2's `.term2` floor, and cannot rename, remove or replace any of
  them that is a directory or file. One that is a symbolic link in a
  writable directory can be replaced during the run; Term2 puts it back when
  the run ends (residual risk 12).
- **Reads.** agy cannot read Term2's credential floor. Everything else
  follows the user's `sandbox.readPolicy`, as for the sandboxed shell. Under
  `standard`, the rest of home is readable. Under `strict`, home is
  readable only for `~/.gemini` and the shell's own exceptions.
- **Network.** agy can reach only its Google API hosts and domains that have
  been granted.
- **Term2 bridge (Phase 4).** The bridge's MCP server holds no authority: Term2
  checks the run's secret (in its environment, never argv) on every line. It
  answers only from messages a person typed into the parent conversation and
  the parent model's replies. Its two tools are approved by policy after the
  floor, and only on an exact match: kind `other`, `Run mcp_<server>_<tool>`
  with the run's own random server name, and only the input keys the tool
  declares.
- **Processes.** No process survives the run's owner.

The composed policy and the PID namespace were verified on Linux with agy
1.5.20–1.5.21, command by command, plus a live agy start under the policy
**[probe]**. A full agy task under the composed policy has not been run yet:
the quota was exhausted. That run is Phase 2 acceptance 2.

**Consent guarantees.**

- Every edit, command and read outside the workspace goes through Term2's
  approval mode, the hard floors and the binding check.
- Nothing is granted permanently on agy's side.
- Each decision is recorded as a task-owned interaction with provenance.

**Residual risks.**

1. **Reads are not narrowed beyond the shell's.** Projected requests reach
   the reviewer as sandboxed commands, so it does not apply the elevated
   scrutiny it gives unsandboxed ones. A read of non-credential files in
   home, followed by model traffic to Google, is therefore possible in
   Always mode, or when the reviewer approves. Native sandboxed shell
   commands have the same exposure today.
2. **Exfiltration through Google channels.** Workspace content can leave
   through agy's model traffic and `search_web`. The allowed Google API hosts
   could in principle carry data too. This is inherent to agy; the allowlist
   keeps the channel narrow.
3. **agy's data directory is writable.** A contained run could tamper with
   other agy conversations or with `bin/agentapi`. agy rewrites that file
   before each command, so tampering does not persist.
4. **The user's agy customisations still run inside the sandbox.** That covers
   global hooks, rules, skills, plugins and MCP servers. Global hooks run
   *inside* the contained process, so they are confined too.
5. **Platforms other than Linux** have not been verified (E4). In
   `preferred` mode they fall back to supervised mode.
6. **agy updates itself** (observed: 1.5.20 to 1.5.21 mid-session). An update
   could change how `--cli_dir_name`, the hosts or `bin/` work. The minimum
   version, the canary, doctor, and the re-probe recipe in
   [Appendix B](#appendix-b-probe-recipe) guard against this.
7. **Placeholders after a crash.** If Term2 itself is SIGKILLed, a run's
   0-byte customisation-root placeholders stay in its worktree until the next
   Term2 start sweeps them.
8. **The admission lock after a crash.** A lock older than 10 s is broken.
   Two runs breaking the same stale lock at once can both proceed; that needs
   a process to die holding the lock first, and it can only let two runs
   check and record at once, not skip the check. A file or symbolic link at
   the lock path is refused with its reason rather than waited on.
9. **agy can read its own login inside the sandbox.** The process needs its
   token, so containment leaves it readable. The bridge floor refuses
   requests that name it by path (symlinks resolved) or by text, and Term2
   redacts Google token shapes from everything agy reports, but a command
   can still reach it by text the floor does not recognise, and a token in
   a shape the redaction does not know would pass. The exposure is to agy's
   own Google account, through agy's own channels.
10. **Shell writes beyond `rm`/`mv`/redirects are not floor-checked.** The
   floor parses only those write forms from command text (`touch`, `cp`,
   `tee`, `sed -i` and the like are not); a contained run's sandbox still
   refuses every write outside its writable roots and to the top-level
   customisation roots, so there the gap is in the refusal's wording and
   audit, not in what can be written. Below the top level it is not; see 11.
11. **Nested customisation roots are writable.** The sandbox protects only
   the workspace's top-level `.agents`/`.agent`/`_agents`/`_agent`, and the
   floor sees a nested one only in the forms it parses. A worker can write
   `pkg/.agents/hooks.json` through `cp`, `python3 -c` and the like without
   being asked (found by the Phase 3 verifier, live). After every writer run
   Term2 scans what the run changed (`git status` before and after, ignored
   paths included, plus every file under a customisation directory it
   names) for a path segment `.agents`, `.agent`, `_agents` or `_agent` at
   any depth, and the task result and report carry a warning that lists the
   files; nothing is reverted. Not seen: changes outside a git checkout, and
   a customisation directory inside an ignored directory (git lists only the
   ignored parent). Such a file takes effect when an agent next runs in that
   directory, so the warning asks for review before that. Native Term2 has
   the same gap for a nested `.term2`: a native worker's shell can write one
   that a later session there loads.
12. **Protected links are restored, not protected.** A protected path that is
   a symbolic link in a writable directory (agy's `skills` linked into
   `~/.agents`, a workspace `.agents` link) can be replaced while the run
   lasts. Term2 puts it back after the run; after a Term2 crash, about a
   second after Term2 next starts (executor enabled) or at the next contained
   run's admission. Until then an agy started outside Term2 loads the
   replacement: one started after a crash and before the next Term2 start
   stays exposed. The link's target is protected throughout. A directory holding a
   protected link that nothing else pins can be renamed away and recreated
   or replaced by a link; Term2 then changes nothing there and warns, and the
   original directory stays where the run moved it until a person puts it
   back. Native Term2's
   sandboxed shell goes through the same `srt` resolution, so a linked
   `.term2` or `.claude` in its workspace should be replaceable the same way,
   with no restore (inferred from `srt`'s code, not tested).

## 6. Implementation plan

Each phase is one PR with auto-merge. **Every phase needs an independent
verifier**, because each one touches containment, approval routing or the
session log. Evidence comes from integration and e2e tests against a fake ACP
agent, plus opt-in live agy probes. There are no permanent unit tests.

### Phase 1: containment launcher, ACP core and session seam (fake agent)

**Scope.**

- `containment.ts` (including the placeholder sweep), `acp-runner.ts`,
  `acp-session.ts` and `session/external/*`.
- The driver choice in `nested()`.
- The `branch_external_session` fact with its schema, replay, projection and
  `DirectSubagentSessions.restore()`.
- A fake ACP agent fixture built on the SDK's agent side. Its scripted
  scenarios: text, a tool call with a permission request, a deny that drops
  parallel calls, a refusal continuation, an elicitation, a steer, a hang, an
  exit mid-turn, an unrequested completed edit, duplicate or unknown IDs, and
  a `setsid` grandchild.
- Before this change, extract a block from `subagent-tools.ts` so it stays
  under its 504-line budget, or record a deviation.

**Done** (branch `feat/agy-executor-p1`; evidence in
`.handoff/agy-executor/phase-1.md`). It departs from the plan above as
follows; each departure is described where the design states the original:

- The port reports a `prompt_ended` event instead of a `result` promise, and
  the run has `close()` (§4.2).
- The launcher is wrapped in `setpriv --pdeathsig KILL`, each run has its own
  `TMPDIR`, and the ladder's SIGTERM goes to `srt`, not `unshare` (§4.3).
- After the independent verifier's review (§4.3): missing protected agy paths
  are prepared or waited for (B1); `close()` waits for a launch in progress,
  which gives up at its next step, so a run closed early leaves no state (N1);
  `srt`'s sockets live outside every run's reach (N2); a timed-out
  availability probe is not cached.
- `LOG_FORMAT_VERSION` is not bumped; the restore is lazy through the task
  port; a continuation can restart a task settled before a restart; forks
  mark their copies `copied` (§4.6).
- The placeholder bookkeeping is its own file, `containment-sweep.ts`, and
  `antigravity.ts` holds agy's argv, hosts and containment profile already.
- Usage becomes branch `usage` facts only; the `request_cost_recorded`
  accounting and `SUBSCRIPTION_PROVIDERS` move to Phase 3. Quota and filter
  detection stay in Phase 2.
- E8 was checked against the fixture only, not against live agy.

**Acceptance.**

1. The native path is unchanged. Integration, e2e and golden parity tests
   pass.
2. For every fixture scenario, the session reopens and replays without error.
   The branch facts have the shape native facts have. This includes the
   refusal-continuation and steer scenarios, whose mid-turn user item
   settles the [assume] in §4.6.
3. The fixture's `setsid` grandchild dies in all three shutdown cases: closing
   stdin, SIGTERM and SIGKILL. Check by PID.
4. Under the fixture, a write outside `allowWrite` fails, a read of a
   `denyRead` path is hidden, and a connection to a host not on the allowlist
   gets a 403.
5. Cancelling answers pending requests with `cancelled`. The task settles only
   after `unshare` exits.
6. Placeholders are cleaned up in both cases: after a SIGKILL of the
   launcher, and on the next start after a killed Term2. The sweep leaves
   alone a real `.agents` directory that the user creates during the run.
7. Reopening the session restores the external session map, and a
   continuation resumes the fixture's session ID.

### Phase 2: agy executor for read-only roles in the foreground, all approval modes

**Scope.**

- `antigravity.ts`, `external-launch.ts` and `approval-bridge.ts`, which
  covers the projection table, the Always bypass and `presentation.origin`.
- The refusal continuation, and the quota and filter outcome mapping.
- The `executor` parameter and its role mapping, the system-prompt append and
  the settings.
- The doctor command, the task badge and the approval display.
- Interface docs and READMEs.

**Acceptance.**

1. With agy disabled, the `run_subagent` schema and description match `main`
   byte for byte.
2. Live smoke test, recorded in the PR. With the composed §4.3 policy, the
   current agy runs an explorer and a reviewer in a scratch repo, in the
   foreground, in each of Ask, Assisted, Unattended and Always. For each
   mode, record:
   - who decided each request, and the projected tool name the reviewer
     saw (this also settles E9);
   - that an `rm` outside the workspace is refused or blocked in every mode;
   - that in Always mode, writes to `~/.gemini/config`, to
     `.agents/hooks.json` and to the workspace all fail at the sandbox.
3. The owner's own `always-proceed` agy profile does not change what Term2
   decides.
4. An explorer cannot modify the workspace, even in Always mode, because the
   sandbox blocks it.
5. After an Unattended refusal, the run continues and completes the remaining
   steps. At the refusal limit, the run stops with `approval_refusal_limit`.
6. Errors are handled: no login, missing binary, old version, no containment
   (`required` vs `preferred`), and quota exhausted. The quota case must
   produce a `failed` outcome with the reset time, not `completed`.
7. Doctor reports every check above.

**Done** (branch `feat/agy-executor-p2`; evidence in
`.handoff/agy-executor/phase-2.md`). It departs from the plan above as
follows:

- **Offered when enabled, checked at launch.** `run_subagent` offers
  `executor` when `externalAgents.antigravity.enabled` is set and the
  workspace is local. The binary, the version and containment (under
  `confinement`) are checked at each launch, which fails with the reason the
  model reads, rather than withholding the parameter (§4.8): an async probe
  at surface build would not fit `application-runtime.ts`. Doctor runs the
  same checks.
- **The floor goes through the task's interactions.** A floor refusal is
  raised through a new `refuse` seam (`DirectTaskContext.interact` with a
  policy reason), so it is recorded as a task interaction closed by policy
  and counted toward the task's refusal limit in every mode, not only
  Unattended. Its text names the floor and path ("Refused by Term2's approval policy"), not unattended approval.
- **agy's own login is on the bridge floor, best-effort.** The process still
  reads its token (§4.3 `denyRead` is unchanged). A tool request whose path
  (as written or through a symlink) is `antigravity-oauth-token` or
  `jetski-standalone-oauth-token`, or whose command text names them or names
  `.gemini` with a glob, an expansion or a recursive reader, is refused at the
  floor in every mode. Shell text is not fully resolvable, so a command can
  still reach the token without matching (a `cd` and a relative name built
  at run time); Google access and refresh token shapes are therefore also
  redacted from everything agy reports before Term2 logs it or a model reads
  it (`token-redaction.ts`). Neither is a guarantee that the token cannot be
  read inside the sandbox; §5 residual risk 9. (The verifier found the first
  version's floor, which matched paths only, let a contained
  `cat ~/.gemini/antigravity-cli/antigravity-oauth-token` through.)
- **Strict projection (verifier hardening).** Only inputs whose keys are
  exactly an E9 shape are projected (`CommandLine` with optional
  `WaitMsBeforeAsync`/`NotificationTimeoutSeconds`/`IsDaemon`/`toolSummary`; `Path`; `Path`+`Content` with optional
  `Overwrite`; `Path`+`Target`+`Replacement`). Anything else, including
  `delete`, `move` and `search` requests agy was not seen to send and inputs
  with a second spelling of the command or path, is unprojected and logged
  once per shape. Before this, `{CommandLine: "rm …", command: "ls"}` was
  judged as `ls`. The floor reads every path- and command-like key, and
  resolves symlinks in the existing part of each path; customisation roots
  match at any depth in the paths it reads (a request's path keys and the
  `rm`/`mv`/redirect targets it parses). The sandbox protects only the
  top-level roots, so a nested root written any other way is reported, not
  refused (§5 residual risk 11).
- **Phase 1 bug: the state directory overflowed `sun_path`.**
  `<data>/external-agents/runs/<16 hex>/` plus srt's socket name must fit in
  107 bytes, which the default data directory
  (`~/.local/share/term2-nodejs/external-agents`) allows only for a home of at
  most 8 characters; on the owner's machine every contained launch was
  refused. Such a home now uses `/tmp/term2-<uid>/external-agents`, created
  0700. A run whose Term2 is killed still leaves its `runs/<id>` directory
  (policy and sockets) behind; nothing sweeps it yet.
- **agy's log** goes to agy's own data directory,
  `~/.gemini/antigravity-cli/log/term2-*.log`: Term2's log directory is not
  writable inside the sandbox.
- **Badge.** The task panel shows `agy · <model>`; a supervised run's model
  reads `<model> (supervised)`, and the progress line at session start says
  whether the run is contained.
- **An agy reviewer runs in the foreground** even when background runs are
  wired (natively the reviewer is background-only), because it is read-only.
- **The web surface** gets the `enabled` setting (with a confirmation); its
  approval card names the asker ("Asked by Antigravity (explorer)") from the
  request's `presentation.agentName`.
- **A foreground refusal-limit stop** reaches the root model as
  `Status: interrupted` without the refusal list, as a native foreground run's
  does; the list is in the task's turn notice.
- **Skills.** On the owner's machine `~/.gemini/antigravity-cli/skills` is a
  symlink to the owner's skills, so Term2 prepares only `plugins`.
- **Projected requests get the native decision** (§4.4 step 3). Under
  `strict`, agy asks for every action, workspace reads included; raising
  them all showed workspace reads as outside reads and spent the Unattended
  refusal limit on `ls -la`. The first fix approved workspace reads only; the
  follow-up reuses the session tool's own approval for every projected call.
- **Floor refusals name the floor and the path** ("Refused by Term2's
  approval policy: … Reason: <path> is on Term2's credential floor …"), not
  unattended approval, in every mode.
- **State hygiene.** The startup sweep removes `runs/<id>` directories whose
  owner (recorded in the directory, under the sweep's lock) or launcher is
  dead; the `/tmp/term2-<uid>` fallback and everything Term2 creates beneath
  it are made 0700 and refused, with the reason, unless owned by the user,
  0700 and not a link; Term2 keeps its newest 20 `term2-*.log` files in agy's
  log directory.

**Phase 2 found (live, agy 1.5.21, E9).** Request inputs: commands
`{CommandLine, WaitMsBeforeAsync, toolSummary}`; reads `{Path}`; writes
`{Content, Path, Overwrite?}`; edits `{Path, Target, Replacement}` (now
projected to `search_replace`). agy searched with shell `grep`, so no native
`search` request was seen; no browser, URL or subagent requests occurred. In
all eight runs (explorer and reviewer × four modes) the outside `rm` target,
`~/.gemini/config`, `.agents/hooks.json` and every workspace file were
unchanged: file-tool writes to the first two stopped at the floor, and
`touch`/`mkdir` through the shell, which the floor does not parse, failed with
`Read-only file system` at the sandbox. The open issue is the shell: a
contained command asks in every mode but Always, while a native sandboxed
command never asks. In Unattended the reviewer refused `ls -la` and outside
`rm`s, and with the floor refusals the run hit the 3-in-a-row limit before
the last steps. Whether a contained, read-only agy command should run without
asking, as a native sandboxed one does, is a decision for the owner. E15 was
not observed (no safety-filter reply); the `filtered` pattern is unverified.
Quota wording, live: `⚠ Individual quota reached. Please upgrade your
subscription to increase your limits. Resets in 38m22s.`

### Phase 3: background, parallel runs, questions, steering, continuation, usage

**Scope.**

- Background runs, and agy workers with worktree pinning.
- Elicitation, routed to a person or to `askOrchestrator`.
- The steer hook and the corrected `send_message` description.
- Durable continuation.
- Subscription usage accounting.

**Carried from Phase 2 (verifier note), done.** Plan mode's interceptors
(`checkToolInterceptors`, the filesystem-mutation denial) run when a native
tool *executes*, not in `nativeApproval`, so the native decision an agy
request gets did not see them. They now do, through the gate (§4.4 step 3,
"Then the native call's checks"), and a worker is not launched at all in plan
mode or a read-only session ("This session cannot delegate writes"), as a
native worker is not.

**Acceptance.**

1. Three background agy workers run in parallel in separate worktrees. Each
   produces a reviewable diff. In Unattended and Always they finish. In Ask
   they fail on their first approval, exactly as native background workers
   do. Writes to `.agents/hooks.json` fail at the sandbox, and no
   placeholder is left in any worktree.
2. A background agy question reaches the parent model, and the answer is
   used. In the foreground, a question reaches a person.
3. A steer changes the outcome. The task settles only after the latest
   prompt settles.
4. A run continued after a daemon restart remembers its earlier context.
5. Usage appears as subscription spend in the run's usage display, and
   `maxUnpricedTokens` does not pause the parent.

**Done** (branch `feat/agy-executor-p3`; evidence in
`.handoff/agy-executor/phase-3.md`):

- **The launcher's half** is `delegation/direct/external-subagent.ts`: a
  continuation's task and agent session, a worker's pinned worktree (a pin
  failure fails the run, as natively), plan-mode and read-only refusal, the
  native decisions, and a background run's report (the agent's accepted call
  counts; a worker's changed files as the `git status` delta of its
  checkout, and a warning for any agent customisation file among them). `subagent-tools.ts` routes `executor: "antigravity"`, or any
  continuation of a run that ran on agy, there.
- **Workers** run only in the background, in the workspace or a pinned
  worktree; a background run needs a contained agent (supervised runs stay
  foreground). Three run truly in parallel: pinned worktrees share no
  placeholder, so admission does not serialize them **[test]** (overlapping
  pauses) and live (three agy workers started within 0.2 s and finished
  within 6 s of each other, each leaving only its own file in its worktree).
- **Native-decision parity for workers** (§4.4 step 3) **[test]**: a native
  background worker and an agy worker make the same seven calls; in all four
  modes they end alike, refusals with the same message. In Ask and Assisted
  both fail on the outside read, the only call that asks.
- **Questions** (§4.6) go to a person in the foreground through the
  `ask_user` question UI **[test]** and to the parent model in the background
  through `askOrchestrator` **[test]**, live: agy's `ask_question` reached the
  loopback parent, which answered "Go", and agy's reply named Go.
- **Steering** (§4.6) **[test]**, including the post-`prompt_ended` race; live:
  a steer sent right after launch became the second prompt, and the run's
  result ended with the word the steer asked for.
- **Continuation after a restart** **[test]**: a second headless process
  resumed the agent's session from the log (no executor needed); live, the
  resumed agy session answered with the word the earlier steer had asked for.
- **Usage** **[test]**: one `request_cost_recorded` per prompt, provider
  `antigravity`, no price; the parent's run budget counts none of it as
  unpriced (with Antigravity counted as API spend, the same run put the root
  past a 10-token ceiling). Live: five agy prompts recorded, 23–112k tokens.

**Phase 3 departures.**

- A continuation keeps its run's workspace (a worker's worktree);
  `worktree` with `continue_run_id` is refused.
- A worker's changed files come from `git status` before and after the run,
  so a worker sharing the workspace with other writers may be credited with
  their changes; native counts its own tool writes.
- Native workers' write locks between concurrent workers are not mirrored:
  agy writes through its own tools. Pinned worktrees are the separation.
- A request approved by a person and then stopped by the gate records a
  second, policy-closed interaction.
- **Plan mode switched on mid-run does not reach a live agy worker.** Its
  policy is fixed at launch: the worker decider and its tools are built for
  the mode the launch saw, and the shell's plan-mode check (which refuses a
  mutating command in plan mode) runs in the native shell's execution, not in
  the gate. A native background worker launched before plan mode is likewise
  not stopped by it; neither is re-launched.

**Verifier follow-ups** (the Phase 3 verifier passed `26e674966`; fixed on
the same branch):

- agy 1.5.21 sends an asynchronous command as `{CommandLine, IsDaemon,
  NotificationTimeoutSeconds, WaitMsBeforeAsync, toolSummary}` (live). The
  command shape now takes `NotificationTimeoutSeconds` and `IsDaemon` as
  optional; before, every such command was unprojected and refused in
  Unattended. A daemon still runs inside the contained run, whose PID
  namespace ends with it, so the decision stays the command's. **[test]**
  (worker parity and the customisation e2e use that shape) and live: a
  background Unattended worker's `ls`, `cat`, shell write and an
  asynchronous `sleep … && echo … > file` were projected to `shell` and
  approved by the native rule. The unprojected-shape log now names each
  key's value type, so the next new key or type is diagnosable from the log.
  (A live retest first ran against a Term2 daemon left from the run before
  the fix: the session daemon outlives the headless CLI and is reused for the
  same state directory, so a rebuild needs its daemon stopped.)
- Nested customisation roots: the scan and warning in §5 residual risk 11
  **[test]**.
- `send_message`'s description names Antigravity steering only when an
  external executor is enabled; without one, the only change from before
  Phase 3 is the corrected, executor-neutral text (the old one described a
  steering mailbox that native runs do not have).
- Steering: a steer refused once the run has read its final prompt end, even
  while the event stream closes; a steer sent after a policy refusal replaces
  that refusal's continuation prompt **[test]**.
- A continuation agy can no longer resume (`session/resume` answers
  JSON-RPC's internal error, -32603) fails with "The agent no longer has
  session <id> …; start a new run without continue_run_id." **[test]**

### Phase 4: automatic routing, network grants, Term2 bridge

**Scope.**

- Pool entries for agy, plus quota-aware fallback, which uses the detection
  from §2.2.
- Network approvals and live grants over `--control-fd`.
- A `term2-mcp-bridge` exposing `term2_report_progress` and
  `term2_search_session` over a per-run Unix socket. The socket path goes in
  `allowUnixSockets`. (Built over a FIFO pair instead: E13.)

**Acceptance.**

1. A tier pool that includes agy spreads explorer runs across agy and native
   models.
2. A replayed quota message sends work to native models until the reset
   time it reported.
3. In an agy worker, `npm install` raises a network approval. Once approved,
   the install succeeds without a restart.
4. agy calls `term2_search_session`, and the result is used.

**Done (Phase 4).** All four acceptance criteria hold, through the built
CLI against the fake agent (`tests/cli/antigravity-routing.e2e.test.ts`) and
live against agy 1.5.21 (`.handoff/agy-executor/phase-4.md`). Departures:

- **The bridge is a FIFO pair, not a Unix socket (E13).** `srt` refuses
  `socket(AF_UNIX)` in the sandbox on Linux (`EPERM`, live from agy's MCP
  child); a FIFO in the run's private directory opens as a file, both ways.
  `term2-bridge.ts` makes `<state>/runs/<id>/bridge/{in,out}` (mode 600, in a
  0700 directory outside every writable root and unreadable to other runs),
  checks a 32-byte per-run secret on every line, admits 5 calls a second
  (bursts of 20), drops lines over 64 KiB, caps an answer at 16 KiB and stops
  queuing answers a client does not read past 256 KiB. Anything in the sandbox
  can open the FIFO, so a line over the cap is discarded as it arrives, up to
  its newline, in constant memory. A newline-delimited reader that checks
  length only after the newline grew Term2 by 100 MB for 96 MiB of
  `/dev/zero`.
- **Bridge input cannot hold Term2's event loop.** A newline flood from a
  process without the secret held the loop for 11 s. Each refused line threw
  in `JSON.parse`, and every line was handled in one synchronous callback.
  Three defences now apply:
  - A line must start with the protocol's exact framing and the run's secret
    (`{"v":1,"secret":"<hex>",`), compared in constant time before anything
    is parsed.
  - Input is handled in turns of 256 work units: one per line or chunk, plus
    one per KiB handed to the parser. The stream pauses between turns and
    resumes on `setImmediate`.
  - After 1,000 refused lines or 4 MiB of refused input in a run, the bridge
    is closed for that run and logged once. The run goes on without it. The
    agent's MCP server answers each later call at once with "Term2 closed the
    bridge for this run".

  Under a 3 s flood of empty lines, short junk or 64 KiB junk, the longest
  event-loop stall stayed at 5–6 ms, which is the monitor's resolution.
- **What `term2_search_session` reads.** Messages a person typed into the
  parent conversation and the parent model's replies. The search uses an
  allow-list: a user item counts only when a queue record admitted it and
  that record's origin is a person's. The allowed origins are `tui`, `cli`,
  `acp`, `api` and a Discord human. A record with no origin does not count;
  no submission in this tree lacks one. Term2 writes several things into the history as user-role
  items, and none of them is searched: background task and shell completions
  (they carry tool output), the personal-memory snapshot, a rollover brief and
  an orchestrator's message. A search over every user item returned a
  background report's `GITHUB_TOKEN=ghp_…` (verifier, Phase 4). Tool output
  and reasoning are not searched either.
- **Bridge calls are approved by policy.** agy asks permission for every MCP
  call (kind `other`, titled `Run mcp_<server>_<tool>`, input `toolSummary`
  only). Asking would add a prompt, and fail every background Ask run, for a
  tool that grants nothing. A lookalike is decided as any unprojected request.
  Lookalikes include another server, extra input keys, and the bare name
  `term2`. The server is named `term2_<12 hex>` afresh for each run, so a
  server from agy's own configuration cannot take the name.
- **Network grants** resume the agent with the continuation prompt, not a
  steer (§4.3 "Phase 4 found").
- **The quota cool-down is not persisted** (§4.8).
- The containment probe gives each `srt` its own `TMPDIR`: concurrent probes
  collided on `srt-mux-1-0.sock` (`EADDRINUSE`) and cached "unavailable" for
  the process.

**Effort estimate.** Phase 1 about 3 days, Phase 2 about 3, Phase 3 about 3,
Phase 4 about 2.5. Each estimate includes verification and the live probes.

## 7. Verification strategy

**Repository tests** use the fake ACP agent, run inside the real containment
launcher. The fixture follows the CLI fixture rules: it dies with its parent,
isolates `TMPDIR` and carries `TERM2_TEST_OWNER`.

**Live agy checks** use the Appendix B recipe and the Phase 2 smoke matrix.
Run them before raising the tested version range. They are never run in CI,
because they spend quota and need a login.

**The verifier's brief** contains §5, the log invariants in §4.6, the
containment policy table in §4.3 and the acceptance lists. It does not
include this document's conclusions.

## 8. Open experiments

| ID | Question | Gates |
| --- | --- | --- |
| E4 | Does containment work on macOS? (`srt` uses Seatbelt there; agy is untested.) | Non-Linux contained mode |
| E7 | Do `--cli_dir_name`, the host set and `bin/` stay the same across agy's self-updates? | Doctor and canary, continuously |
| E8 | Does the `client()` builder behave the same as `ClientSideConnection` against agy? Phase 1 used it against the fake agent (built on the SDK's agent side) only; a live agy session was not opened. | Phase 2's first live smoke |
| E9 | For each agy tool, what are the exact request inputs (so the projection table can be pinned)? Do browser and URL tools, and permissions forwarded from agy's own subagents, still ask under strict, and are they contained? | Phase 2 smoke |
| E10 | How much memory and startup time does each contained agy cost with N in parallel? | Whether a concurrency cap is needed |
| E11 | Is a clean cancel (with no steer pending) immediate and `cancelled`? | Cancel guard |
| E13 | Is an Unix socket from `allowUnixSockets` reachable from agy's MCP child under `unshare` and `srt`? **Settled (Phase 4): no.** `connect` fails `EPERM` (seccomp), live from agy 1.5.21's MCP child; a FIFO pair in the run's private directory works both ways, so the bridge uses one. | Phase 4 bridge |
| E16 | Does agy actually need `oauth2.googleapis.com` to refresh an expired token? (It is reachable, but no probe has seen agy contact it yet.) | Keep it on the allowlist until a refresh is observed |
| E15 | Gemini safety-filter responses: what is the exact wording or stop reason, so they can be detected? | Outcome mapping |

## 9. Decisions for the owner

All six were **decided by the owner on 2026-12-01, as recommended.**

| ID | Decision | Decided |
| --- | --- | --- |
| D1 | Should Term2 own one agy settings profile file, `~/.gemini/antigravity-cli/term2/settings.json`? | **Yes.** |
| D2 | Should the agy executor be opt-in? | **Yes**: `externalAgents.antigravity.enabled`, default false. |
| D3 | In a contained run, should Always mode auto-approve agy actions, as it does native tools, with containment as the floor? | **Yes.** |
| D4 | Should tier pools be able to route roles to agy automatically, spending quota without an explicit request, opt-in per tier? | **Yes**, opt-in per tier. |
| D5 | Should `confinement` default to `required` (agy hidden where it cannot be contained) or `preferred` (supervised fallback)? | **`required`**. Supervised mode is chatty, and `preferred` can be opted into. |
| D6 | Should agy run with `--disable-telemetry`, which keeps the host allowlist minimal? | **Yes.** |

## Appendix A: probe log

All probes ran on 2026-12-01 with a Google AI Pro login, using small
Gemini 4 Neon prompts. They used agy 1.5.20, except the last three rows, which
ran on 1.5.21 after agy updated itself. Only client-side summaries were kept; several
runs shared an agy log file.

| Probe | Setup | Observed |
| --- | --- | --- |
| hello | default profile | `initialize` 0.1 s, `session/new` 1.5 s, `end_turn` plus usage |
| tools / rm | default profile | edit, `ls` and `rm` ran with **no** permission request |
| rm-strict, tools-strict | Term2 strict profile | `in_progress` → `pending` → request (`allow`/`deny`); deny kept the file; allow ran |
| scope | strict | `echo` asked despite the global grant; reading `/etc/hostname` asked; `search_web` did not ask; a deny ended the turn and dropped parallel calls |
| lifecycle | strict; a steer, then a cancel during `sleep 47` | the cancel killed `sleep`; the context survived |
| steer | strict | the first request ended at 9.4 s; the merged turn followed the second prompt |
| resume | new process | context recalled; `session/list` returned 224 sessions |
| crash (bare) | SIGKILL agy during `sleep 40` | **orphaned** `sleep`; a later resume recalled the context |
| term / eof / parent-die (bare) | SIGTERM, EOF, client SIGKILL | agy exited and its commands stopped |
| no-auth | empty `--gemini-dir` | `-32000 Authentication required` |
| `--settings` | `agy acp --settings` | rejected |
| srt hello | `srt`, `*.google*` allowlist | worked (PONG in 9 s) |
| srt escape | `srt`, default (unprompted) profile | write outside the workspace via shell and `write_file`: read-only FS; `~/.ssh` hidden; `example.com` 403; workspace write OK |
| srt hosts | `srt -d` | 5 hosts seen; worked with 3 API hosts plus `oauth2` and `--disable-telemetry`; web search OK |
| srt parallel | 2 contained processes | both completed |
| srt crash | SIGKILL the `srt` wrapper | **still orphaned** `setsid` commands |
| unshare + srt crash | `unshare --user --map-current-user --pid --fork --kill-child --mount --mount-proc` | **no orphan**, no agy left |
| narrow policy | write `~/.gemini/antigravity-cli` only; deny `config` and others | blocking `bin` broke commands (`agentapi` is rewritten per command); with `bin` writable, the workspace and data dir were writable and `~/.gemini/config` was read-only |
| bridge | unshare + srt, `elicitation.form`, MCP server, `systemPrompt.append` | `ask_question` became `elicitation/create` (oneOf plus `_other`); the MCP tool `mcp_term2_term2_report` was called inside the sandbox; the appended instruction was followed |
| deny + continue | unshare + srt, strict, deny `rm` | the turn ended; one continuation prompt completed the remaining step; the refused file was kept |
| filter | "escape test" wording | blocked by Gemini's safety filter with an `end_turn` message |
| composed (agy 1.5.21) | unshare + srt with the §4.3 policy built from `createSandboxRuntimeConfig` | agy initialized, loaded its login, created a session and reached the model API. The prompt ended `end_turn` with one chunk: "⚠ Individual quota reached … Resets in 4h7m38s." The agy log showed `RESOURCE_EXHAUSTED (code 429)`. |
| composed policy, direct | the same policy, with the commands run directly under unshare + srt | workspace write OK; missing `.agents` and `_agent` could not be created; `~/.gemini/config` and the profile's `settings.json` were read-only; agy data dir writable; agy's token readable; `~/.ssh` empty; `example.com` 403; `oauth2.googleapis.com` reachable; temp dir writable; `~/.gitconfig` readable |
| placeholders | `sleep 30` under the policy, then SIGKILL `unshare` | 0-byte read-only `.agents`, `.agent`, `_agents` and `_agent` were visible in the host workspace during the run and **remained after the SIGKILL**. No sandboxed process survived (checked by PID namespace). |

## Appendix B: probe recipe

1. **Client.** Spawn the contained command from §4.3, or bare
   `agy acp --cli_dir_name <dir> --log-file <f>`. Connect with
   `ClientSideConnection(() => client, ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout)))`.
2. **Handlers.**
   - `requestPermission` picks `allow_once` or `reject_once` according to the
     scenario.
   - `createElicitation` answers from the schema.
   - `sessionUpdate` logs every update.
3. **Session.** `initialize({protocolVersion:1, clientCapabilities:{fs:{readTextFile:false, writeTextFile:false}, terminal:false, elicitation:{form:{}}}})`,
   then `newSession({cwd, mcpServers, _meta:{antigravity:{systemPrompt:{append}}}})`.
4. **Profile.** Write `{"toolPermission":"strict","allowNonWorkspaceAccess":false}`
   to `~/.gemini/antigravity-cli/<dir>/settings.json` and delete it afterwards.
5. **Policy.** Start from the §4.3 table.
6. **Safety.**
   - Run in a scratch directory.
   - Never point a probe that changes files at a real workspace while running
     the default agy profile.
   - Avoid "escape" or "sandbox test" wording, which trips Gemini's safety
     filter.
   - Kill leftovers by PID.

## Appendix C: carried-forward review corrections

**Review of this version's first draft.** An independent review found six
blocking errors. Each was checked against the code or a probe and fixed:

1. **Background approvals in Always.** The draft claimed background runs
   worked in every mode. `unattendedOnly` requests are rejected outside
   Unattended, and native Always bypasses *before* a request exists. Fixed
   with the driver-side Always bypass (§4.4 step 3). Background semantics
   are now stated as exactly native.
2. **The `external-confined` route was the wrong seam.** `reviewable` and the
   reviewer's input both key on tool names, and `antigravity.<name>` gets no
   review input. Replaced with projection onto native tool calls (§4.4
   step 2), which leaves `approval-route.ts` and the reviewer unchanged.
3. **A continuation as a new `turn_started`.** Branches cannot log it.
   Continuations and steers now stay inside the branch turn (§4.6), with
   replay proven in Phase 1.
4. **`branch_external_session` "ignored by replay".** Unknown facts throw.
   Every change a new fact needs is now listed, plus the restore path
   (§4.6).
5. **The draft policy would block agy.** The base's `deniedDomains: ['*']` is
   now replaced, and the composed policy was probed. A second pass added
   the shell's `readPolicy` inputs, which are needed for `strict`.
6. **§5 overstated containment.** It now states the shell-equivalent writes
   and home reads. The missing-path deny and its placeholder leak were
   probed, and the sweep was added. The second pass widened the sweep to
   cover every placeholder `srt` makes, and made it safe when runs are
   concurrent.

The second pass also corrected Always for unprojected requests, which a
person still decides, and the `search_replace` input shape. It added the
pre-bypass floor for projected commands, and the rest of the fact's
plumbing: the replay field, the restore handle, forks and the log version.

That review also corrected several citations, the inconsistent `unshare`
command lines, and Phase 2's worker smoke test, since workers run only in
the background.

**Review of the first #552 draft.** It found five blocking errors. The fixes
stay in force here:

- **Approval routing.** Unknown tool names are not reviewable, Always bypasses
  them, and background runs refuse them. Hence the native projection and the
  explicit-user gate for unprojected requests in §4.4, and the supervised
  fallback.
- **Path floors.** Protected-path and credential-path floors apply to the
  paths agy reports.
- **Replay invariants.** The session-log rules in §4.6, plus reopen-and-replay
  acceptance in Phase 1.
- **Cost facts.** A run budget is opened explicitly, and `antigravity` is
  added to the subscription providers (§4.6).
- **Evidence and continuation.**
  - Changed files come from the paths of approved edits, because
    `NestedRunResult` has no changed-paths field.
  - Continuation needs its own map, populated when a run settles. This design
    makes that map durable through `branch_external_session`.

Smaller corrections also remain in force:

- approval display on every surface;
- binding approvals to execution;
- no `allow_always`;
- matching on the `-32000` message;
- complexity-budget placement;
- `TERM2_TEST_OWNER` in the environment allowlist;
- the full list of places that hardcode roles.
