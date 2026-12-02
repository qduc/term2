# External agents: delegation side

An external agent is another coding agent that runs a Term2 subagent task in its
own process: Google Antigravity (`agy`), which reports over the Agent Client
Protocol (ACP), or Claude Code, driven through the official Agent SDK
(`claude/`). This folder implements the session layer's port
(`session/external/external-agent-port.ts`) for both, inside containment, over
one shared contained-process runner (`containment/contained-process.ts`). The
`containment/` subfolder holds what running an agent contained takes: the
launch and policy, placeholders, protected links and live grants. The design
and its rationale are
[docs/plans/subagents/acp-external-agents.md](../../../docs/plans/subagents/acp-external-agents.md)
and, for Claude Code,
[docs/plans/subagents/claude-code-external-agent.md](../../../docs/plans/subagents/claude-code-external-agent.md);
this file states the interface the code keeps.

**Status.** Phase 4: `run_subagent` offers `executor: "antigravity"` for
explorer and reviewer (foreground or background) and worker (background only,
in the workspace or a pinned worktree), in every approval mode, when
`externalAgents.antigravity.enabled` is set and the workspace is local. A
background run can be steered with `send_message`, its questions go to a
person (foreground) or the parent model (background), it continues with
`continue_run_id` (across a restart), and its usage is recorded as subscription
spend. A tier pool entry `{provider: "antigravity", model, reasoningEffort?}`
routes pooled spawns to agy (`routable`) and back to native models during a
quota cool-down (`quota-cooldown.ts`); a contained run's refused connections
raise Term2's own sandbox network approval (`network-grants.ts`), and agy can
call the Term2 bridge's `term2_report_progress` and `term2_search_session`
(`term2-bridge.ts`). The direct launcher's half (worker decisions, worktree
pinning, continuation, the pool draw) is `delegation/direct/external-subagent.ts`.

Claude Code: `executor: "claude"` runs explorer and
reviewer read-only in the foreground or (contained only) the background, and
worker only in the contained background in a pinned worktree, in every approval mode, when
`externalAgents.claude.enabled` is set and the workspace is local; it uses the
user's own signed-in `claude` (a claude.ai login; API keys, Bedrock and Vertex
are refused) and the model from `externalAgents.claude.defaultModel`. It
needs `@anthropic-ai/claude-agent-sdk` at exactly the pinned version
installed beside Term2 (an optional peer dependency Term2 does not ship:
`npm install -g @anthropic-ai/claude-agent-sdk@0.3.333 --os=none`, where
`--os=none` skips the SDK's bundled 414 MB binary); a launch or doctor
without it says so. A background run's question goes to the parent model;
its usage is recorded as subscription spend (provider `claude`). `send_message`
streams a new user message to an active background run. `continue_run_id`
reopens the same Claude session, even after a Term2 restart, provided the
transcript still exists in the run workspace's Claude project directory. A
worker continuation requires the original pin still be authorized. For writable
workers, strict `Write` and single `Edit` requests project onto `create_file`
and `search_replace`. `NotebookEdit`, replace-all `Edit`, and unknown shapes
remain unprojected. The worker report warns about changes to Claude
customisation at any depth discovered by the checkout scan, including below
paths ignored by Git. It does not revert them.
Claude's own background work (`run_in_background` on `Bash` or `Agent`) and
`Bash`'s `dangerouslyDisableSandbox` are refused by policy.
`term2 doctor claude` checks it.

- **Pools.** Set a tier pool (for example `agent.cheapModel` for explorers) in
  `settings.json` with an entry `{ "provider": "claude", "model": "haiku", "reasoningEffort": "high" }`.
  An eligible draw uses that model and optional effort in place of the executor
  defaults, not a native Anthropic API model. Disabled, remote, unready,
  supervised, unsupported, unpinned worker and over-quota Claude entries are
  skipped. A mixed pool can draw another eligible executor or a native model;
  if all entries are ineligible executors, the role falls back to its native
  model. Claude's quota reply cools down only Claude, until its reported reset.
  Explicit executor choices and continuations don't take another pool draw.
- **Network.** Contained `WebFetch` and `WebSearch` calls with known input
  shapes project onto Term2's native tool decisions. Tool approval isn't a
  network grant: only a refused connection from srt goes through the shared
  native `sandbox_network_access` flow. After srt applies a grant, Claude gets a
  continuation asking it to retry. Unrepresentable destinations cannot be
  granted; the login-refresh, update and telemetry hosts stay blocked without
  an approval prompt. WebSearch is server-side and its query and domain filters
  do not authorize any network destination.
- **Bridge.** In a contained session with parent history, Claude can report
  progress and search the parent conversation through the two in-process SDK
  MCP tools. No bridge in supervised mode; no project or user MCP servers.
  The launch and per-call checks require the exact randomized server identity
  and SDK provenance. A bridge handler consumes one same-turn permission for
  its tool and effective input before reaching the Term2 host.
- **Claude's own subagents.** In containment, the strict foreground `Agent`
  (alias `Task`) wrapper is approved after the credential floor, but each
  inner call still goes through the usual Term2 approval path and the same
  sandbox. No wrapper is allowed in supervised mode, and `isolation`, `model`,
  `effort`, and `mode` overrides are refused. A result reported as successful
  or accepted without a Term2 allow, or a task reported as backgrounded,
  stops the run. The agent's own `/proc/2/environ` and `/proc/2/mem` reads
  are not separately refused; see the Claude design's §11.4 login read residual.

## Files

| File | Exports | Job |
| --- | --- | --- |
| `containment/contained-process.ts` | `createContainedRunner(options): ExternalAgentRunner`, `ENV_ALLOWLIST`, `AgentConnection`, `ConnectIo`, `PromptOutcome`, `ContainedRunnerOptions` | One contained process per run, for either agent: environment allowlist, policy compose, admission and placeholders, launch, ready deadline, newest-prompt tracking for steers, cancel, the shutdown ladder. The agent's protocol plugs in as `connect(io)`, which may call `io.spawn(argv, env?)` once and returns `{open, prompt, cancel, close, dispose?}`; `continuesAfterRefusal` passes through to the port. |
| `acp-runner.ts` | `createAcpRunner(options): ExternalAgentRunner` | agy's connection over `contained-process.ts`: spawns its argv, opens the ACP session and the Term2 bridge. |
| `acp-session.ts` | `connectAcpSession` | The only importer of `@agentclientprotocol/sdk` here. Translates ACP to port events and back; decides nothing. |
| `containment/containment.ts` | `composeContainmentPolicy`, `containedCommand`, `controlLine`, `CONTROL_FD`, `prepareProfilePaths`, `probeContainment`, `parseRefusedConnection`, `grantPattern`, `ContainmentProfile` | The launch argv (`srt -d`) and the composed `srt` policy, the profile's prepared paths, the control-channel line, a refused connection read from `srt`'s debug output and its grant pattern, and the availability probe (each `srt` with its own `TMPDIR`). A composed policy also denies the other agents' stores its profile does not read (agy's tokens for Claude; Claude's login and `~/.claude.json` for agy), and, composed for a home that is not the account's, every well-known token store in the account's real home (`credentialStorePaths`: SSH, cloud, forge and registry tokens, Term2's and the agents' credentials). |
| `containment/containment-sweep.ts` | `ContainedRunStates` (`new (directory, waitMs?, privateRoot?, onRestored?)`; `admit`, `finish`/`sweepStale` → `RunCleanup {swept, restored}`), `placeholderCandidates`, `placeholderDenies`, `writeDenies`, `writableRoots` | Admits a run only while no live run holds a placeholder it would share, after sweeping runs whose launcher is gone; records which paths may receive one and which protected links it guards; after a run (or on a later admission or start after a crash) removes the placeholders and puts back replaced links. |
| `containment/link-guard.ts` | `guardedLinks(denies, roots)`, `LinkLedger` (`restore(links, roots)`, `unsettled()`), `withoutCovered`, `describeRestoredLink`, `isAtOrUnder`, `GuardedLink`, `RestoredLink` (`restored`, `failed`, `refused`), `DirectoryIdentity` | Protected links: every symbolic link on the way to a write deny whose directory is writable (srt protects the target, not the link), recorded with its root's and directories' identities before launch and, once the run is gone, put back through verified directory descriptors if replaced, or left untouched and reported when a directory on the way changed. See Protected links. |
| `antigravity.ts` | `ANTIGRAVITY_CONTAINMENT`, `antigravityArgv`, `antigravitySessionMeta`, `ANTIGRAVITY_ROLES`, `ANTIGRAVITY_PROFILE`, `writeAntigravityProfile`, `ANTIGRAVITY_MIN_VERSION`, `ANTIGRAVITY_TESTED_VERSION`, `compareVersions`, `antigravityThoughtLevel`, `classifyAntigravityEnd` | Facts about agy from the probes: its hosts, readable and writable data, protected configuration and own login files, argv, system-prompt `_meta`, the Term2 profile (`strict`, no non-workspace access; written atomically before each launch), the version range, the role and effort mapping, and how a turn's end reads (sign-in required, quota with its reset time, safety filter). |
| `approval-bridge.ts` | `createApprovalBridge(options): ExternalApprover`, `Projection`, `NativeApproval` | Every permission request: floor, strict projection onto the native tool, the native decision (or Always bypass), or a task interaction, then the native call's checks. See Approval bridge. |
| `approval-floor.ts` | `floorViolation(approval, projection, options)`, `searchedRoots(projection, home, cwd)`, `FloorOptions` | The bridge's step 1: credential paths and login-file text, searches rooted at or above a credential path, paths through another process's `/proc` view, and (not for reads) Term2's approval floor and the agent's own configuration and customisation roots. A violation is a policy refusal; nothing here asks. |
| `external-asker.ts` | `createExternalAsker(agentName?, origin?): ExternalAsker` | Where a question goes: a person through the `ask_user` question UI (foreground) or the parent model through `askOrchestrator` (background); the answer is mapped back onto the agent's question IDs. |
| `shared/lib/agent-token-redaction.ts` | `redactAgentTokens`, `redactTokensDeep`, `DeltaRedactor` | Google OAuth, Anthropic (`sk-ant-oat/ort/api/admin`) and GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`) token shapes removed from agent reports, outgoing prompts and searchable parent history; a delta holds back a possible token prefix until the next one. |
| `external-launch.ts` | `createExternalExecutor`, `createAntigravityRunner`, `antigravityReadiness`, `resolveCommand`, `agentVersion`, `systemAppend`, `defaultStateDirectory`, `ExternalExecutor`, `ExternalExecutorId`, `ExternalPoolSpawn` | What `run_subagent` calls: `offered(remote)` (the executors offered: `antigravity`, `claude`), `routable(provider, spawn)` (whether a provider's entry may take a pool draw), and `prepare(input)` (`pooled` carries a drawn entry's model and effort). For Claude, dispatches to `claude/claude-launch.ts`; for agy validates the launch, checks readiness, and builds the external nested authority. |
| `quota-cooldown.ts` | `noteQuotaExhausted`, `quotaCooldown` | Per-agent, per-process cool-down after a quota reply, until the agent's reported reset (30 min if none, at most 8 days). Pools skip that executor; explicit choices and continuations don't. Not persisted (reason in the file). |
| `network-grants.ts` | `createNetworkGrants({workspaceRoot, presentation}): ExternalNetworkGrants` | One run's refused destinations, decided by the native `sandbox_network_access` interaction and a per-run native approval scope (project store, allow once, allow for the project); a destination refused once is not asked again; at most 16 asked per run. |
| `term2-bridge.ts` | `openTerm2Bridge({runDirectory, name, host, log?, refusedLimits?}): Term2Bridge`, `bridgeServerName()`, `BRIDGE_TOOLS`, `BRIDGE_TOOL_INPUTS`, `BRIDGE_SCRIPT` | Term2's end of the bridge: a FIFO pair in the run's private directory (`srt` refuses Unix sockets, E13), a per-run secret checked on every line as an exact framing prefix, compared in constant time before any parsing, input handled in turns of 256 work units with the stream paused between them (bridge input never holds the event loop), the bridge closed for the run after 1,000 refused lines or 4 MiB refused (logged once), 5 calls/s (burst 20), 64 KiB lines (a longer one discarded as it arrives, in constant memory), 16 KiB answers, 256 KiB unread cap; nothing a line does reaches the process. `refusedLimits` overrides the abuse limits. `server` is the `mcpServers` entry, named `term2_<12 hex>` per run (`bridgeServerName`, carried on `launch.bridgeServer`); `close()` before the run directory goes. |
| `containment/grant-channel.ts` | `createGrantChannel({granted, policy, write}): Promise<GrantChannel>` (`accepts`, `grant`, `observe`, `close`) | A run's live network grants (it loads srt's package itself, so a CLI launch does not): each checked with srt's `SandboxRuntimeConfigSchema` before it joins the list, written one at a time, and counted only once srt answers `Config updated from control fd` (`Invalid config …` or 5 s without an answer: not applied). |
| `term2-mcp-bridge.mjs` | (script) | The stdio MCP server agy spawns in its sandbox: lists the two tools and forwards each call over the FIFOs; Node built-ins only; secret from its environment, never argv. Copied into `dist/` by `scripts/build.mjs`. |
| `antigravity-doctor.ts` | `diagnoseAntigravity`, `DoctorCheck` | `term2 doctor antigravity [--no-live]`: one line per check, then a live PONG run (120 s bound) that proves the login and the network allowlist. |
| `claude/index.ts` | `createClaudeExecutor`, `createClaudeRunner`, `diagnoseClaude`, `claudeProjectSlug` | Claude Code's public face; the files below are internal to `claude/`. |
| `claude/claude-code.ts` | `claudeContainment`, `claudeEnv`, `forbiddenClaudeEnv`, `claudeProjectionShapes`, `claudePolicyTool`, `claudePolicyRefusal`, `claudeRoleTools`, `claudeToolKind`, `claudeLoginProblem`, `claudeTurnUsage`, `classifyClaudeEnd`, versions | Facts about Claude Code from the probes: hosts, readable and writable data (under the agent's home, only `~/.claude/projects/<slug>` is writable, its `memory/` protected; the login file is `agentReadable`), the pinned environment (no auto-update, nonessential traffic, auto memory or background tasks), the input shapes projected onto native tools, the foreground `Agent` approved by policy, Claude's own background work (`run_in_background` on `Bash`/`Agent`) and `Bash`'s `dangerouslyDisableSandbox` (any value but `false`) refused by policy, login readiness, a turn's usage (the change in the process's cumulative `modelUsage`, so subagents and side calls count; `usage` when it is absent) and how a turn's end reads. |
| `claude/claude-sdk.ts` | `loadClaudeSdk(): Promise<ClaudeSdkLoad>`, `CLAUDE_SDK_VERSION`, `ClaudeSdk` | The only runtime importer of `@anthropic-ai/claude-agent-sdk`, an optional peer dependency kept out of the bundle: resolves it beside Term2, checks the version equals the pin, imports that file once per process; a missing, different or broken install is a typed result whose reason names the install command. Readiness and doctor call it; a launch never imports the SDK at start-up. |
| `claude/claude-session.ts` | `connectClaudeSession(io, options): AgentConnection` | Imports the SDK's types only; `options.sdk` is the loaded module, so `connect` spawns synchronously. Pins the `query()` options (`settingSources: []`, `strictMcpConfig`, `permissionMode: 'default'`, a PreToolUse hook that asks for every call, `canUseTool`), checks the launch (initialize answer and every `system/init`: mode, hooks applied, first-party login, no API key, foreign MCP server, tool or plugin) and the run (successful or accepted tool result without `allow`, or reported background task), turns SDK messages into port events, and fails a pending prompt when the CLI dies mid-turn. |
| `claude/claude-bridge.ts` | `claudeBridgeToolNames`, `claudeBridgeTool`, `createClaudeBridge` | Registers only the two shared bridge capabilities with the pinned SDK for a contained run. Checks the exact tool name, server identity, `source: 'sdk'`, and bounded schema. A handler requires one permission for the effective arguments in this turn even if the CLI sends raw MCP RPC; the adapter bounds outstanding permissions (20) and host calls (5 per second, burst 20). The host owns progress sanitization and parent-history scope. |
| `claude/claude-runner.ts` | `createClaudeRunner(options): ExternalAgentRunner` | Claude's connection over `contained-process.ts` (`continuesAfterRefusal`: a policy refusal is the call's result and the turn goes on). |
| `claude/claude-launch.ts` | `createClaudeExecutor`, `claudeReadiness`, `claudeAuthStatus`, `createClaudeCodeRunner` | Readiness (local, the Agent SDK at the pin, binary, version, environment, slug length, `claude auth status --json` run uncontained with a scrubbed environment, containment; a contained run refuses a login expiring within 15 minutes) and `prepare` (read-only explorer/reviewer; contained background-only worker on a trusted pin; role framing plus project instructions). |
| `claude/claude-doctor.ts` | `diagnoseClaude` | `term2 doctor claude [--no-live]`, as for agy. |

## Runner contract

`createAcpRunner({profile, argv, policy, stateDirectory, env?, sessionMeta?, clientVersion, readyTimeoutMs?, classifyEnd?})`
returns `{ start(launch, host) }`. A run:

- Inherits only `PATH HOME USER LOGNAME SHELL LANG LC_* TERM TZ TERM2_TEST_OWNER`
  plus `options.env`. `srt`'s `TMPDIR`, where its proxy sockets go, is the
  run's own `<stateDirectory>/runs/<run id>`: it must not be shared (`srt`
  names a socket by PID, and every contained `srt` is PID 1), and every run's
  policy denies reading `runs/` except its own directory. The agent's `TMPDIR`
  (`CLAUDE_CODE_TMPDIR`, which `srt` hands on) is `external-<run id>` under
  the sandboxed shell's scratch root.
- When `launch.confined`, creates the profile's missing `prepare` paths, then
  waits (up to 15 min, cancellable) while another live run holds a
  placeholder one of its denies would share, reporting a `waiting` event once;
  see Placeholders. It refuses to start if a writable root of its policy
  contains `stateDirectory`, whose privacy the sockets and state rely on.
- When `launch.confined`, starts
  `setpriv --pdeathsig KILL -- unshare --user --map-current-user --pid --fork --kill-child --mount --mount-proc -- node srt -s policy.json --control-fd 3 -- <argv>`.
  The PID namespace takes the agent's whole tree with it, `setsid` children
  included; the parent-death signal takes the namespace with a killed Term2.
  Otherwise (supervised mode) it starts `argv` bare.
- Reports `session` once the ACP session is open (60 s deadline from spawn),
  then sends `launch.prompt`. `steer` and `continueAfterRefusal` send further
  prompts; only the newest prompt's end is reported, as `prompt_ended`. A
  `session/resume` the agent answers with JSON-RPC's internal error (-32603,
  agy's answer for a session it no longer has) fails the launch with "The
  agent no longer has session <id> (…); start a new run without
  continue_run_id."
- On `host.signal` abort: answers every pending permission or elicitation
  request `cancelled`, sends `session/cancel`, and reports `cancelled` when the
  prompt settles, or after 10 s.
- `close()` closes stdin and waits 5 s, sends SIGTERM to `srt` (the
  namespace's init; `unshare --fork` ignores SIGTERM) and waits 5 s, then
  SIGKILLs `unshare`. It first waits for a launch in progress, which gives up
  at its next step, so a run closed before it launched leaves no state file,
  directory or process. It resolves only after the launcher has exited, then
  sweeps the run's placeholders, puts back any protected link the run
  replaced (reported on the exit as `tampering` and to `onRestored`) and ends
  `events`. It is idempotent.
- `grantNetwork(domains)` writes the recomposed policy to the control channel
  (`grant-channel.ts`) and resolves true once srt has applied it; false for an
  entry srt's schema refuses, a line srt dropped, or no answer in 5 s.
- Reads `srt`'s debug lines off stderr (kept out of the stderr tail): each
  refused destination, except the profile's `unaskedHosts`, is one
  `sandbox_violation {kind: 'network', target, destination}` per run. A host
  srt could never allow (`myhost`, `example.com.`) is reported without a
  `destination`, so nobody is asked for a grant that cannot apply. A
  prompt's end is reported after the event loop's current I/O, so a refusal
  line read in the same turn comes first.
- When `launch.bridgeServer` is set and the host offers `bridge`, opens the Term2 bridge in
  the run directory and passes its server in `mcpServers` of `session/new` and
  `session/resume`; `close()` closes it.

`classifyEnd(stop, text)` lets the agent's facts reread a prompt's end with
the text streamed since that prompt (agy reports a quota stop as an ordinary
reply, and a sign-in failure as a bare `-32000`).

The default state directory is `<Term2 data>/external-agents`; when that path
would make srt's socket paths longer than 107 bytes (any home longer than 8
characters), `external-launch.ts` uses `/tmp/term2-<uid>/external-agents`,
created with every directory beneath it 0700 (`ContainedRunStates`
`privateRoot`); one that another user owns, that is a symbolic link or that has
another mode is refused, and the launch fails with the reason. Each run's
`runs/<id>` is created under the sweep's lock with an `owner` file (the PID);
the startup sweep removes one whose state is not live or, with no state, whose
owner is dead. Each launch keeps Term2's newest 20 `term2-*.log` files in
agy's log directory (`antigravityLogFile`) and removes older ones of that name
only.

Permission answers pick the request's `allow_once` or `reject_once` option,
never an `*_always` one. What to answer is the host's `approve`; this folder
holds no approval policy.

For Claude, `connectClaudeSession()` streams UUID-stamped user messages to the
SDK. A result settles the prompts named in `user_message_uuids` (falling back
to `user_message_uuid`); a result for an older prompt cannot settle a newer
steer. If a successful result names no prompt and more than one is pending,
the run fails rather than treating an unconfirmed steer as answered. A policy
refusal reaches Claude as the tool result, so it can continue in the same turn
without an injected prompt. A person's refusal or the refusal limit still stops
it. Resume uses the logged session ID, never the most recent session, and rejects
an `init` reporting a different ID.

## Policy

`composeContainmentPolicy` starts from `createSandboxRuntimeConfig`, the
sandboxed shell's policy, with the same read inputs. It replaces only the
network domain lists (the profile's hosts plus granted domains, `deniedDomains:
[]`, `strictAllowlist: true`), adds the profile's writable data directory,
denies writes to the profile's protected paths, and, when the workspace is
writable, denies the agent's workspace customisation roots (`.agents` and
friends) whether or not they exist. `srt` cannot protect a deny path that is a
symbolic link in a writable directory; see Protected links.

## Placeholders

For each deny path missing under a writable root, `srt` mounts a 0-byte
read-only placeholder that the user sees in the real filesystem; it removes
them on a clean exit. Each run records its candidates in
`<stateDirectory>/<id>.json` before launch. After the launcher exits, or on the
next `createAcpRunner` for runs whose launcher is gone, a candidate is removed
only if it still looks like a placeholder (a 0-byte file without write bits, or
an empty directory) and no other live run shares its writable root. A real
`.agents` directory the user made stays.

`srt` reuses a deny path that exists, so a run must never rely on another run's
placeholder: that run's clean exit unlinks it. `ContainedRunStates.admit`
therefore checks, under `<stateDirectory>/admission.lock`, that none of the
run's denies (`placeholderDenies`) is at or under a live run's candidate, and
records the run's state in the same critical section; otherwise it polls until
that run's launcher exits. The sweeps take the same lock. A profile's `prepare`
paths (agy: empty `plugins` and `skills`, the Term2 profile file) are created
when missing so that runs sharing agy's data directory never wait on them.

## Protected links

`srt` protects an existing deny path by binding it read-only onto itself, and
pins every directory between it and its writable root the same way, so a
protected directory or file, or a directory holding one, cannot be renamed or
removed inside the sandbox (EBUSY, tested). A deny path that is a symbolic
link is different: `srt` resolves it and protects the target (bubblewrap
mounts on what a link points at), while the link stays an ordinary entry of
its writable directory. agy's `~/.gemini/antigravity-cli/skills` is often
such a link (to `~/.agents/skills`), and a contained run could replace it
with its own directory for a later uncontained agy to load.

So at admission (`build`, under the lock) the run records `guardedLinks`:
every link met while following each write deny (the policy's `denyWrite` and
`srt`'s built-in cwd denies), chain links included, whose directory is at or
under a writable root, with its exact `readlink` text and the device and
inode of its writable root and of every directory between the root and it.
`srt` pins none of those directories (a link's mount is at its target), so a
run can rename one away, links and all, and put a directory or a link to
anywhere in its place: a workspace `.claude` whose `commands` and `agents` are
both links, for instance.

`finish` (after the launcher has exited), every admission (for runs whose
launcher is gone, before this run records anything) and the start-up sweep
check each link (`LinkLedger.restore`). Term2 runs uncontained here, so it
never acts through a path the run could have redirected: it opens the root
and then each recorded directory with `O_NOFOLLOW`, checks each identity, and
acts only through the verified parent's descriptor (`/proc/self/fd/<n>/<name>`,
which the kernel resolves to that open directory). If the link no longer
reads the same, the replacement is renamed into `<stateDirectory>/quarantine/`
(or, across filesystems, into the same directory as
`.<name>.term2-quarantine-<time>`) and the link is re-created (`restored`).
Nothing is deleted, and nothing is written outside the verified directory and
the quarantine. If the root or a directory on the way is not the recorded one
(or is now a link), nothing is done there (`refused`): the warning names that
directory and leaves it for a person. A restore that fails (`failed`) is
reported with the `ln -s` that would do it.

A link that was not restored is kept in `<stateDirectory>/unrestored-links.list`
(`LinkLedger`). While it is kept it is the truth for every run admitted under
its root, as a live run's record is: the new run takes the older record and
records nothing of its own at, under or above it (`withoutCovered`), so a
tampered link never becomes an original, and it checks and warns again when
it ends. A kept link is forgotten once it has settled: walked from its root
through real directories only, it reads its target again, or its name (or a
directory on the way) is simply gone.

The run's exit carries one sentence per changed link (`tampering`), and
`createAntigravityRunner` and `createClaudeCodeRunner` log them (`onRestored`,
a crashed run's included). With either agent enabled (both share the state
directory), `createExternalExecutor` also sweeps crashed runs
once per process, 1 s after start-up on an unreferenced timer, when the state
directory exists, so a Term2 killed mid-run leaves its links replaced only
until Term2 next starts, not until the next agy run.

Detection, not prevention: while the run lasts the replacement stands, so an
agy started outside Term2 in that window loads it. Design §5 residual risk 12.

## Approval bridge

`createApprovalBridge({agentName, origin, profile, cwd, confined, mode, native, home, env, logBypass, logUnprojected, bridgeTool?, policyRefusal?, shapes?})`
answers each request in order (design §4.4). After the floor, a request
`policyRefusal` names a reason for (Claude: `claudePolicyRefusal`, its own
background work and `dangerouslyDisableSandbox`) is refused by policy through `refuse`; then a request
`bridgeTool` names (agy: `antigravityBridgeTool(launch.bridgeServer)`, an
exact `Run mcp_<server>_<tool>` for the run's own server, of kind `other` with
only `toolSummary` and the tool's declared input keys; Claude: a foreground
`Agent`) is approved by policy and logged (rule `bridge`):

1. **Floor.** The paths a request names (its locations, every path-like input
   key, and for every command-like key the `rm`/`rmdir`/`unlink`/`mv`
   arguments and write redirects found by `unbash`) are resolved against the
   run's `cwd` with `~` expanded. Each is checked in every form it takes on
   the way to its file (`shared/lib/path-forms.ts`): normalised as written,
   after each symbolic link it passes (walked as the kernel walks it, so
   `link/..` climbs from the link's target), and fully resolved. Any form
   under another process's view, `/proc/<pid|self|thread-self>/[task/<tid>/]{root,cwd,fd,map_files}`
   or `/dev/fd`, is refused for every kind: Term2's own process cannot
   resolve it (`/proc/2/root` is the agent's sandbox root inside srt's PID
   namespace and missing on the host), so no floor could be checked there. Term2's credential floor
   (`agentCredentialPaths`) and the profile's `ownCredentials` are refused for
   every kind, as is a command whose text names the login files or names
   their root with a glob, expansion or recursive reader
   (`ownCredentialText`, best-effort); for anything but a read or search, so
   are Term2's protected writes, the profile's `protectedWrites` and its
   workspace roots at any depth in the paths the floor reads (the sandbox
   guards only the top-level roots; a nested one written another way is
   reported after the run, design §5 residual risk 11). A search is also
   refused when its root (its path, or a glob's fixed leading directories,
   one per brace alternative, in every form above) contains a credential
   path, so `Grep ~`, `Glob ~/.claude/**` and `Glob {~/.claude/*,x}` reach
   the floor in every mode. A shell command can still read the login
   by a spelling the text check misses (Claude design §11.4). Other `/proc`
   entries of the agent (`/proc/2/environ`, `/proc/2/mem`) are not refused:
   they reach nothing an approved shell command cannot (the same residual). A floor hit goes through the approval
   context's `refuse`, so it is recorded and counted toward the task's refusal
   limit in every mode; the Always bypass never sees it.
2. **Projection** (contained runs only, strict): only an input whose keys are
   exactly an E9 shape (agy 1.5.21, live) with those value types is projected:
   `execute` `{CommandLine, WaitMsBeforeAsync?, NotificationTimeoutSeconds?, IsDaemon?, toolSummary?}` → `shell
   {command}`; `read` `{Path}` → `read_file {path}`; `edit` `{Path, Content,
   Overwrite?}` → `create_file {path, content}`; `edit` `{Path, Target,
   Replacement}` → `search_replace`. Anything else (an extra or decoy key,
   `delete`, `move`, `search`) is unprojected, and its kind and keys, each
   with its value's type, are logged once per run (`logUnprojected`).
3. **Native decision.** A projected request gets the decision the native tool
   would make for the same call (`native`: the same parse, policy, Always
   bypass and `needsApproval`). For a read-only role that is the session
   registry's `nativeApproval` (wired from `tool-surface.ts` as
   `sessionDecisions`); for a worker, a native background worker's own tools,
   built for its workspace and never run (`direct/external-subagent.ts`).
   `none` is approved by policy and logged; `ask` is raised; `deny` is refused
   through `refuse`. A contained shell is judged by the native (sandboxed)
   shell.
4. **No native tool.** A projected request the session has no tool for, or
   whose input the tool rejects, is approved only by the Always bypass. A
   projected search (`glob`, `grep`: Claude's Glob and Grep) in a session
   whose search runs through the shell gets instead the native `read_file`
   decision for every directory it may walk (`searchedRoots`: its path, and
   a glob's fixed leading directories per brace alternative, each in every
   form on the way): all `none` is approved by policy, a `deny` refuses,
   anything else is raised, and no `read_file` tool leaves the Always rule. A
   native subagent's search tools keep the same workspace boundary as
   `read_file`, so a workspace search passes and one outside asks (and
   fails a background run in Ask mode), as natively.
5. **Interaction.** Otherwise a task interaction: projected requests carry the
   native tool name and input; an unprojected one (or any request of a
   supervised run) is `antigravity.<slug>` with `requiresExplicitUser`, which
   only a person answers (Unattended refuses it). `by` is `reviewer` in
   Unattended and `person` otherwise, so a person's deny ends the run and a
   policy or reviewer deny continues it.
6. **Gate.** A projected request approved by any route then meets `gate`, the
   registry's `nativeGate`: the interceptors (plan mode) and the tool's own
   `executeGate` (a worker's write boundary, its shell's RED/YELLOW fallback
   and write targets), which the native `execute` runs first. A message
   refuses the request by policy with that message as its reason; a failure to
   check refuses too.

Everything agy reports (text and thought deltas, tool titles, inputs and
output, permission requests, questions, stderr) passes the shared agent-token redactor
first. It replaces recognized Google, Anthropic and GitHub token shapes, with
a delta's open tail held until the next event so a token split across deltas is
caught too. Every prompt end's message
(the agent's error or result text) is redacted in `contained-process.ts`
before it becomes the turn's end or a parent's notice.

Every interaction carries `presentation.origin: "antigravity"` and
`presentation.agentName: "Antigravity"`, which the TUI and the web approval card
use to name the asker ("Antigravity (explorer)"). A policy refusal (floor or
native deny) reads "Refused by Term2's approval policy: …", in every mode.

## Tests

`tests/delegation/external/containment.integration.test.ts` (containment,
shutdown, cancel, placeholders, protected links and protected directories and
files, the `scenario:tamper` fixture) and
`tests/session/external/external-branch.integration.test.ts` (the session
branch) run the scripted agent `tests/fixtures/acp-agent/fake-acp-agent.mjs`
under the real launcher. `tests/cli/antigravity-executor.e2e.test.ts` runs the
built CLI with a wrapper standing in for `agy` (the same fixture): the bridge in
Ask, Unattended and Always, the refusal limit, and the quota mapping.
`tests/cli/antigravity-routing.e2e.test.ts` covers Phase 4: pool spread, the
quota cool-down and its reset, network grants per mode, the Term2 bridge and
lookalike bridge calls. `tests/delegation/external/term2-bridge.integration.test.ts`
runs the real MCP server script over real FIFOs, with hostile clients (no or
a wrong secret, oversized and malformed lines, a flood). Claude Code:
`tests/delegation/external/claude-runner.integration.test.ts` (pinned flags,
containment, the launch and run canaries, refusals, questions, cancel, quota,
steering, per-turn usage) and `claude-runner-faults.integration.test.ts` (overlap, cancel at
each await, crashes at each step, a symlink to the login file) drive the real
Agent SDK against the scripted stream-json CLI
`tests/fixtures/claude-agent/fake-claude.mjs` (world in
`tests/helpers/fake-claude-world.ts`) under the real launcher;
`tests/cli/claude-executor.e2e.test.ts` runs the built CLI with it in each
approval mode, and `tests/cli/claude-background.e2e.test.ts` runs background
explorers through the headless CLI (searches decided as native reads in Ask
and Unattended, the background-work refusal, a question to the parent model,
usage as subscription spend). Linux only.
