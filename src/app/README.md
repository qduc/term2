# Direct app interfaces

This directory wires concrete source services into the native Session. It does
not own provider advancement, task lifecycle, or accepted history. The following
contracts cover its settings and executable tool assembly boundaries.

## Editing a web conversation

`DirectApplication.conversationEditor` delegates to the attached
[session store](../session/README.md#editing-a-conversation-into-a-new-session).
`createServePresentation` checks the principal and workspace grant before
editing and passes a recheck through the store's asynchronous workspace
resolution. Commit also requires write authority on the source. The gateway
checks read authority before returning a child ID and before exposing
`sessionDetails().editedFrom` in [session configuration](../../docs/contracts/14-agent-wire-v2-server.md#conversation-editor).

## Settings and runtime generations

`ProfileSelection` in `tool-contract.ts` carries the model registry dependencies
and a concrete `LoggingService`. The app also passes that logger to the source
`SettingsService`, which configures it; the model registry's narrower
`ILoggingService` contract alone is not sufficient for app assembly.

The direct CLI's headless, interactive, model-listing and shared ACP/server
bootstrap paths let `SettingsService` own logger construction, passing
`loggingServiceOptions` for session context and retrieving the same logger via
`getLoggingService()`. Settings loading uses a silent bootstrap logger until
the validated, merged `logging.disableLogging` policy is known. An explicit
disable option or `DISABLE_LOGGING=true` still disables capture even if the
stored setting is false. Do not construct and inject an enabled logger before
settings load: its file transport creates files immediately, and its provider
traffic store fixes its enabled state at construction. Session runtime bindings
may reuse the already-resolved logger; canonical conversation persistence is
separate and remains enabled. This is startup policy, not a runtime toggle.

`createSettingsService` (`settings.ts`) constructs the concrete
`SettingsService`. The settings owner retains its directory, logger,
and persistence policies.

`createSessionSettings` in `settings.ts` builds the settings copy one session
owns; `createDirectRuntimes` in `application-runtime.ts` calls it and builds
that session's tool generations. `approvalAlwaysAsks` pins the session's saved
shell auto-approval mode to `off`; `requireSandbox` pins `sandbox.enabled:true`
after restoring session configuration. ACP sets both options. These overrides
are in-memory policy and do not rewrite user preferences. ACP v1 can select
another approval mode through the app's idle configuration scope. It rebuilds
the session's approval policy while preserving its sandbox preference. The choice stays in the
live runtime. In Ask and Assisted, a local shell receives its
invocation-scoped escape capability only after the distinct one-time grant.
The web gateway also enables the distinct grant for local writable sessions;
it retains the ordinary sandboxed-shell approval policy. Read sessions cannot
escape. Where supported, direct and scripted `run_code` shells request the same
one-time grant before launch, bound to the command, working directory and
foreground/background mode. Background jobs cannot prompt after launch.
`persistSessionConfiguration:false` also keeps native configuration changes
session-local; ACP opts out while the terminal UI retains saved defaults. The
native generation's install step records settings through `SessionSettingsService`,
whose ordinary writes save through to the global owner. A client-side promise
of session-local selection therefore requires this opt-out at the install step,
not merely an isolated settings snapshot or unchanged initial launch settings.
`createDirectConfigSettings` in `config-settings.ts` produces a read-only, source-schema-validated settings
snapshot; it does not persist selection changes. Its
`prepareDirectSessionConfigurationCommand` validates HTTP selection intent,
retains request identity and expected revision, and rejects unknown or empty
mutations. Reasoning effort has three validators, each reading a source-owned
list rather than its own copy: HTTP configuration uses the output object of the
source agent settings preprocess schema, while the `--reasoning` flag
(`cli.ts`) and the TUI's `/effort` command (`launch-tui-commands.ts`)
check against `VALID_REASONING_EFFORTS`.

`DirectGlobalConfiguration` in `settings-backends.ts` implements the
host's public `SettingsProjection` rather than maintaining another projection
type. Reads redact values through `safeValue`; writes enforce the allowlist,
revision, and persistence result before returning a new projection. The public
value union is not permission to serialize arbitrary settings objects. Provider
rows also carry only non-secret custom-provider display metadata (`type`, a
display-safe `baseUrl`, and `hasBaseUrl`); provider writes accept the v1.1
`keepApiKey`/`keepBaseUrl` retention flags so a client edit can change the form
without resending stored secrets.
`DirectGlobalConfiguration.listModels(refresh, providerId)` refreshes every provider when `providerId` is omitted, or only the named provider when it is supplied. During a provider-scoped load, other providers are read only from their last-known memory/disk caches and are never fetched; a cold cache contributes no models. Ordinary loads and all-provider refreshes retain their existing behavior. Provider catalogs load concurrently, so the request waits at most one provider's fetch timeout; the web model-list route allows longer than that bound before reporting a gateway timeout.

`launchServe` also asks this owner for the default model of a new session: the
launch selection is a stale copy once the browser changes global settings, so a
new chat must start from the value the settings API just wrote.

`createDirectTuiSettings` in `launch-tui-settings.ts` acknowledges hidden profile
compatibility aliases without switching or clearing history. Dropped/unknown
selections remain errors. Its `/auto-approve` and `/sandbox` commands save the applied
preference through `DirectApplication.saveApprovalPreference`, using the global
settings owner for targeted file updates rather than persisting session model or
profile overrides. A rejected rebuild does not save; an uncertain rebuild does
not claim success. A failed file write leaves the applied session value visible
and reports that saving failed. Other direct TUI setting changes remain
session-only. The sandbox preference is retained configuration, not a claim of
direct sandbox execution support. Restart still explicitly carries the live
approval, review-display and sandbox values in its exec environment.
`--approval-mode off|auto|unattended|always` supplies a session policy override,
and `--show-review` independently enables assessment display. The existing
`--auto-approve` flag still controls whether headless runs may execute tools.
The TUI accepts `/auto-approve <mode> [--show-review]`; omitting the flag leaves
the independent display setting unchanged. Saved `advisory` preferences migrate
to `off` with review display enabled.
Interactive startup enables the source settings owner's ordinary file creation,
recovery and schema/default migrations as well as explicit preference saves.
CLI profile/model/reasoning overrides still opt out of persistence. Headless,
ACP and serve startup persistence policy is unchanged.

On CLI resume or fork, resolved explicit model/provider and reasoning flags are
passed separately from launch defaults. `applyLaunchConfiguration` opens the target
and submits a native idle-only configure command before the client connects.
The accepted selection is durable in that session (only the copied session for a
fork). `launch-configuration.ts` scopes launcher authority to this application's
exact session and selected model, then restores ordinary model authorization. It
keeps the runtime's settings writes out of the global defaults; ordinary interactive
configuration still saves normally. No explicit fields, or model/effort fields
equal to restored selection intent, means no configure command. This keeps restart replay byte-identical; reasoning
intent equality is distinct from equality of its model-resolved effective value.
Explicit reasoning wins over a model suffix, which wins over saved reasoning;
a model-only override retains the saved reasoning intent. Ordinary resume retains
the accepted effective request, including cold-catalog reasoning and temperature.

`cli.ts` is the process entrypoint: the Discord bridge's numeric
or numeric-string `process.exitCode` is normalized to the numeric `main` result.

`startDirectHooks` owns one public root lifecycle per app, not per durable native
leaf. First attachment starts it (including an empty resumed leaf); `/clear`,
session switching and client disconnects do not end it. App shutdown drains the
host before emitting the single root end and closing the shared hook runner.
Session observers still retain their native turn/tool correlation; they cannot
close the shared runner. This preserves the root lifecycle contract used by
Herdr registration without treating a new native leaf as a new process.

## Interactive startup admission

The TUI hands Ink a filtered view of stdin (`createProbeInput`), rather than
assuming terminal probe replies arrive during the detection window. Device
Attributes and other solicited replies can arrive in multiple reads after the
composer is live; the filter removes them before Ink's escape-sequence parser
can turn their fragments into text. Bracketed paste bypasses reply filtering.

For a fresh CLI launch with `--goal`, an otherwise admitted interactive start
must persist its native `session_started` and launcher `goal_changed` facts before
refusing a missing terminal. `cli.ts` retains its earlier argument, resume and
home-directory refusals; those are not admitted starts. `runTui` uses the same
Session creation and `setGoal` path as terminal launches, then checks terminal
availability before reading the background colour answer, control sockets or Ink.
The colour query itself goes out earlier: `launch.ts` runs `launch-tui-terminal.ts`
(home-directory confirmation, then the query) before the TUI's modules load, so
the reply, or the timeout of a terminal that never answers, overlaps startup.
Without a TTY no query is sent. `launchTui` does not open MCP for a non-TTY start.
`-i/--interactive` keeps a positional prompt in this launch mode. The initial
composer submits it once when ready, using the same path as Enter; without the
flag a positional prompt still selects the headless launcher.
A no-goal CLI terminal refusal still creates no conversation. Do not restore an
early unconditional terminal return in `cli.ts`: it silently loses the
user-authored goal.

## Startup loading

`dist/src/app/cli.js` is a loader (`scripts/bundle-loader.mjs`) for one esbuild
bundle beside it, `cli.bundle.cjs` (`scripts/bundle-entry.mjs`). Every package
left external, and every builtin, that the bundle's top level requires is loaded
before any term2 code runs, whichever command was given; bundled modules
initialize when their importer does. So a package needed only by one mode
or on demand is imported where it is used: `ssh2` (`SSHService`), the sandbox
runtime (`shell-sandbox-runner.ts`), the MCP SDK (`tools/mcp/mcp-sdk.ts`), the
OpenRouter model adapter (`openrouter.provider.ts`) and `@qduc/web-fetch`. That last one is external: its jsdom stays
out of the bundle and finds its own worker file, which it could not do when it
was bundled. `launch.ts` loads each launcher, the headless one included, only for its
mode. Until 2026-11-07 they were static imports, paid on every start; see
[the measurements](../../docs/plans/engineering/measurements/test-suite-speed-2026-10-22.md#cli-cold-start-2026-11-07).
`dist/cli.js`, the installed `term2`, enables Node's compile cache in term2's cache
directory before importing the loader.

Node's compile cache keeps only the code V8 compiled when it first compiled a
file, so a bundle loaded through it recompiled every lazily compiled function
(module initializers, Ink, React, the first frame) on each start. The loader
compiles the bundle with `vm.Script` instead, and writes the script's V8 code
cache to `term2-bundle/` inside whatever compile cache directory Node reports.
It writes the cache 2 s after start as `<bundle>.settled`, which covers an idle
TUI, or at exit as `<bundle>.exit` when a short run (`--help`, a headless run)
found no usable cache. A settled cache is never rewritten. V8 checks only a
cache's header and the length of its source, so the file name holds the bundle's
size and CRC32, and each file starts with a CRC32 of its data, checked before V8
sees it. Without that check, a cache damaged past its header crashed V8 (exit 133)
on every start, and a same-length bundle could run another's bytecode. A cache
that fails either check, or that V8 rejects, is deleted. Without a compile cache
directory (`NODE_DISABLE_COMPILE_CACHE`, no `NODE_COMPILE_CACHE` when launched
directly), or on a Node without `module.getCompileCacheDir`, the vm loader
constant or `zlib.crc32`, the bundle is `require()`d as an ordinary CommonJS
module. Dynamic `import()` from the script goes through
`vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`; the loader takes the first such
import itself, so Node's one-time ExperimentalWarning for that constant is
dropped and never reaches the terminal.

The bundle pins `react`, `react-reconciler` and `scheduler` to their
production builds. They used to pick a build from `NODE_ENV` at runtime, so the
test suites (`NODE_ENV=test`) ran React's development build, which users do not
run.

## Native CLI conversation discovery

`cli-conversations.ts` lists existing native logical lineages through the shared
[derived catalogue](../session/native-catalogue.md), without opening a
writable Session or creating a runtime. `--resume ls` and `--resume list` show the
last ten matching conversations. `--resume last` and bare `--resume` select the
matching lineage with the newest accepted fact timestamp (not copied-file mtime),
with logical ID as the deterministic tie-breaker. Rotated physical logs list once.
Discovery filters local paths and SSH endpoint identities before selection; the
store/runtime still enforce the current workspace grant on writable open.

Exact native IDs and lowercase raw UUID aliases are resolved before the non-TTY
follow-up-prompt check, so missing
and foreign-project references report their real diagnostic. Model labels
use the latest accepted configuration where present. Goal/profile restoration is
still Session/runtime-owned: discovery neither rewrites facts nor substitutes
launcher defaults. A resumed generation restores accepted effective reasoning and
temperature independently of selection intent; same-model graph refreshes and
rollovers retain those effective values, including an absent temperature. A
model, profile, or explicit setting change can resolve a new effective request.
This matters when model discovery is cold: recalculating from local settings can
otherwise silently change a resumed request. No native log-format changes, legacy log reads, or migration
fallback are part of this boundary. A raw exact UUID normalizes to `conv_<uuid>`,
the standalone migrator's deterministic ID; it succeeds only when that native log
exists and matches the current workspace. Partial, uppercase and otherwise
noncanonical IDs do not alias. Discovery does not read the private provenance map
or old store. Listings count current visible native user messages, deduplicate
observed/derived display by message ID, and do not count hidden restoration input.
They omit text previews so warm listing needs metadata rather than log replay.

`DirectApplication.sessionAccount(sessionId, providerId)` reads the attached
session's current root Model registry. TUI account lists and removal warnings use
that getter, so selecting another stored account does not relabel a registry that
still authenticates with its original pin. Configured generations install their
account getter with the rest of their runtime and retain the logical session's
authentication pin store. Advisory registries share that pin while keeping their
history and cache identity separate. The application owns a credential refresh
coordinator shared across those session stores: sessions sharing a credential file
serialize refreshes and reread their own pinned account inside that queue. Failed
refreshes release the queue so later requests can retry. Independent application
instances/processes require coordination at their shared credential-store owner.

`cli-account-commands.ts` owns global account/catalog ports as well as login and model-catalog subcommands, including
source OAuth prompts and catalogue diagnostics. They do not open a conversation;
`cli.ts` retains process startup, mode selection and signal ownership.

Dropped workflow profiles (Plan, Pair, Mentor, Orchestrator; #149) cannot be selected
through CLI, TUI, native configure, or HTTP. Saved settings and session metadata
fall back to Bare at runtime, without rewriting historical facts or the settings
file. CLI help hides profile inputs; Bare/Standard/Full/Lite aliases remain parseable for compatibility. The direct
tool surface keeps root goal checks but no longer installs goal proposal or
startup workflow notices. On restore, the store expects the identity the runtime
will install: current Bare for these retired profiles, and the current version and
digest for any other built-in, whose prompt edits change its digest between
releases. A stored profile that does not resolve keeps exact validation, as do the
reasoning and temperature checks.
Generic request notices remain supported; retry only reapplies a saved notice
when its original mode matches the current mode, so dropped workflows stay off.

## Tools and delegation

`src/delegation/direct/subagent-tools.ts` owns child preparation, invocation scope and
prepared Session launch authority. Its injected app ports adapt physical tool
contexts, local execution contexts and source registries. Session retains durable
admission and billing remains app-owned. Delegation's `subagent-callbacks.ts` adapts source delegation
callbacks and projects accepted task status/results with actual execution evidence;
it does not introduce a task lifecycle registry or grant child authority.

Local surfaces use the native `LocalExecutionContext` in `tool-contract.ts` for a home/lease, retained
across configured generations. Worktree tools use the existing git inventory and
running-shell guards; `enter`/`exit` never publish a process-wide root. Native
source-tool contexts read that lease for each execution. Child tool graphs
snapshot the current root at admission so a later parent switch cannot retarget
a running child. Bare, read-only, and SSH surfaces do not offer local worktree tools.
The source context stays frozen; native leases must not alter its old-CLI behavior.
Legacy command-safety helpers that default to the process-global root do not
follow these local leases: sibling-worktree reads can require extra approval.
Sandbox configuration and file tools receive the explicit execution root; do not
restore global publication to avoid those extra prompts.

`lib/agent-model-settings.ts` owns provider capability resolution and the
model-facing request settings built from a settings snapshot: output allocation,
retry/stream limits, explicit reasoning/temperature, flex tier and compaction.
`lib/agent-factory.ts` keeps agent/tool graph assembly and invocation wrapping.

`createApprovalModelClient` in `lib/approval-model.ts` bridges the existing
approval evaluator to one tool-free model request. It retains the surface's
cancellation signal and explicit affinity, accepts only a completed model turn,
and prefers completed assistant text over streamed deltas.

`createToolSurface` in `tool-surface.ts` builds the offered tools and matching
execution and approval capabilities together. Source tool and headless approval callbacks
run with their local session’s current workspace root scoped to that async call;
concurrent sessions never retarget the legacy process-wide root. It keeps a mutable copy of the
source's readonly graph for native capability replacement; the source still
owns its original graph. Replacement rebinds the script registry. Memory leaves are adapted into that script graph before the shared source
`isDirectlyCallable` predicate filters their top-level presentation when the
actual surface offers `run_code`; otherwise the leaves remain directly callable. The source
tool spec keeps `description` live: `run_code` binds its catalog after initial
surface assembly, and a copied string silently omits native memory leaves.
`config-memory.ts` binds memory to the replayed Session context the first time
profile, settings and local workspace permit it, including an explicit enable
during empty-chat setup. Later configurations re-adapt the captured leaves even
when none is top-level. Disabled generations hide memory without initializing or
replacing its stores or accepted snapshots. Late source-leaf adaptation retains the raw approval
policy and interceptors registered by `buildAgentTools`; it must not re-register
the wrapped `needsApproval` interrupt marker as the authorization predicate.
Bare suppresses inline memory guidance without changing
access, personal-context opt-in, snapshots, or the local-only store boundary.
When Session owns memory tools/context, `promptMemoryEnabled` builds a
description-only source capability with a marker in the prompt. Source memory
tools remain absent and no second store read occurs; Session substitutes its one
accepted guidance/global-context snapshot at `planDirectInstructions`, so a
populated index and the empty-index wording are both resolved from the real
snapshot rather than guessed.
MCP capture in `mcp-source.ts` reserves the executable `describe` name from the
run-code runtime, the same owner used by tool assembly.

A read session's shell runs only inside the local sandbox (`readSession` on the
shell tool), whatever `sandbox.enabled` says. `createDirectRuntimes` probes
availability once per local read session (`probeSessionSandbox`) before
building it, and passes the answer as `ToolSurfaceOptions.sandboxAvailable`;
configuration rebuilds reuse it. Without `true` (unavailable, probe failed, SSH)
the surface withholds shell from the root and its child agents, keeps the
dedicated search tools, and the prompt carries
a one-line notice (`buildPromptSpec`, `shellWithheld`). The shell guard stays as the backstop
for a sandbox that stops working mid-session.

Any other local session with `sandbox.enabled` waits for the same probe
(`probeSessionSandbox`); the runner answers it once per process. When the
sandbox cannot run (say, `socat` is missing on Linux), the shell tool appends
`sandboxNote` to its description, so the model asks for `sandbox: "unsandboxed"`
(still approval-gated) instead of spending a call on the refusal. The TUI and
headless launchers print the same finding once on stderr (`sandbox-warning.ts`).

`web_search` is offered only when the configured search provider has its key or
base URL (`isWebSearchAvailable`); `web_fetch` needs no configuration and is always
offered with the web capability. Availability is evaluated when the tool surface is
built: at session setup, on a configuration change that rebuilds the surface, and
at each child launch. `getAgentDefinition` decides it once and uses the answer for
both the tool list and the prompt wording (the script tool guidance names only
`tools.web_fetch` without it); a child's role file and tool descriptions are worded
from its final tool list. Adding or removing the key mid-session therefore takes
effect at the next rebuild and changes the tool list once, which is a prompt-prefix
change at that point, not on every request.

`configure_task_check_in` preserves the source's synchronous `target` callback
contract and maps seconds to native scheduler milliseconds. Returning a Promise
here serializes as `{}` in the source tool, while an `id` parameter loses named
aliases; the adapter uses `ConfigureTaskCheckInParams` from the tool schema to keep
that boundary explicit.

`createDirectSubagentTools` in `src/delegation/direct/subagent-tools.ts` exposes source callback
contracts over Session's admitted nested requests and task controls:

- Built-in roles use the session pool selector once per spawn; custom role
  definitions load without being passed to that built-in-only selector.
- Prompt construction passes actual offered definitions, search policy,
  settings, execution context, and skills to source `buildInstructions`.
- Foreground callbacks request foreground execution and return results, not
  background admission handles. Result projection rejects a background receipt
  in these result-only lanes. Background launch returns an accepted run ID,
  role, and the original prepared task input.
- Results preserve accepted outcome and execution evidence. Native budget
  exhaustion maps to the source's budget interruption; known interruption
  causes are preserved. An interruption with no supplied cause stays
  unclassified: the adapter must not invent a provider-continuation cause or
  imply an approval pause. Native task lifecycle remains Session-owned.
- The source prompt builder in `src/delegation/subagents/role-loader.ts` omits
  local memory guidance and context for remote execution. Those optional memory
  sections must not be dereferenced on the remote path.

The compile-time seam matters: changing source callback signatures, schemas, or
host projection types must be reconciled here, not hidden with casts or invented
terminal data. A successful typecheck establishes contract compatibility, not
provider execution, approval/reconnect behavior, or continuation parity.

Native subagent task IDs use the source codename vocabulary so model-targeted
handles remain pronounceable; they are still the Session's canonical task IDs,
not aliases layered over UUIDs. `subagent-tools.ts` inherits output
allocation through the same configured-setting/catalog policy as the source
runner; an explicit role allocation still wins. `itemToInput` canonicalizes
text-only assistant context without rewriting accepted Items or live deltas.
`directTaskNotice` renders accepted child outcomes in the source completion
wording, while persistence keeps native task/branch facts and delivery receipts.

### Async child questions

`createDirectSubagentTools` passes the real source `ask_orchestrator` callback
only for background launches; the source factory still excludes mentor and
reviewer. Foreground/result-only children do not acquire the capability, even
if later moved to background. The callback reaches the executing child's
`ToolContext.app.askOrchestrator`, not a user question or a legacy subagent registry.

`DirectBackgroundTasks` owns one correlated pending question per task. Session
accepts `task_question_opened` together with a planning notice; its existing
idle `drainBackgroundNotifications` admits the orchestrator's silent turn.
The orchestrator must reply before waiting for the child's result. This path
does not preempt an active root turn. `send_message` with a matching `reply_to`
accepts the closure before resolving the exact child call. Wrong IDs and
uncorrelated steering cannot consume it; ordinary steering outside a question
remains unsupported. Stop, settlement and writer failure reject pending waits;
process-loss recovery records interruption and never reconstructs a waiter.
Public task snapshots carry `pendingQuestion` separately from user interactions.

### Local shell task bridge

The default surface follows the frozen old CLI's existing session mode:
local interactive sessions receive the shell registry/output capability; batch
and SSH sessions do not. `createToolSurface` uses the existing `interactive`
signal, not a new feature flag. The unchanged old/direct batch goldens pin prompt
text, shell and `run_code` schemas, and advertised tools only for that mode;
interactive shell jobs require their own actual-session verification.
Subagent background controls are not shell-job controls.

`createDirectShellTools` adapts the source shell's prepared runner to the
engine-injected `ToolContext.app.shellTasks` port. The adapter does not instantiate
the source lifecycle registry: the native Session admits a `kind: 'shell'` task
before running a command, and the source job ID is that task's canonical ID.
Foreground leases use the same task when moved to background. Source command
policy and pre-execution approvals still run before this admission; the bridge
does not grant approval or add a second engine loop. SSH background shell remains
unavailable through this local bridge.

Session stop/close and `/restart stop` wait for the prepared runner **and its
cleanup**, including cleanup of a background admission cancelled before kickoff.
An abort request alone is not a terminal receipt. Shell controls reject other
Sessions' IDs and non-shell tasks; monitor cancellation also resolves the watch's
job through the invoking Session, since a retained surface can serve several
Sessions. The shell adapter keeps only live watch/output
callbacks; terminal state and formatted process results live in Session facts.
Monitor firings use the admitted launch handle's `notify` callback, retaining its
physical execution identity even when a later monitor invocation schedules replay.
Resolving ambient execution identity at timer delivery can instead attribute the
launcher's notification to the monitor and silently fail Session's ownership check.
Synchronous controls still resolve the invoking Session. Monitor firings enter
the existing durable background-notice lane. Raw progress
and watch buffers do not survive process loss; unfinished recovered tasks become
interrupted, not reattached subprocesses. Sandbox post-execution pauses are not
introduced by this bridge.

## Control socket and `/settings`

The direct CLI supports the standalone `control` client and `--control-socket=<name>` interactive startup. Both use the private `XDG_RUNTIME_DIR` advertisement and the same socket protocol; the help must not mark control, or any other dispatched subcommand, as unavailable. A socket is opt-in, not started by a normal launch.

The direct `/settings` command presents a category index and three-item category pages (`/settings <category> [page]`) with descriptions and redacted secret values instead of dumping all settings into the unscrollable notice. Existing `/settings <key> [value]` and reset routes remain the editing interface and retain their session/restart restrictions.

## ACP session resources

`createAcpSessions` in `acp/acp-sessions.ts` owns ACP-supplied MCP managers per native
session. `open` validates the full list, starts connections with explicit cwd,
environment and HTTP headers, and installs the immutable source through initial
creation or an exact accepted native configure receipt. An async-local candidate
is visible only to that creation/configuration, not sibling sessions. MCP calls
remain script-only and require the ordinary native permission exchange. No
client-supplied credentials are persisted in settings. ACP selects the manager’s
`httpRedirect:error` policy so forwarded HTTP headers cannot follow redirects.

Failed preparation leaves the existing source intact. After native acceptance,
the source stays owned even if obtaining a fresh Host view fails. Older managers
are retained until explicit Session drain because older tool generations may
still reference them. `drain` rejects new setup and waits for admitted setup
operations before `app.close`; `shutdown` then closes managers. Host
`closeSession` releases native work/attachments without deleting retained logs.
A reopened session replaces the old entry in `createDirectMcpRefresh` so later
catalog notifications target the new runtime.

## Assistant home

`term2 assistant` enters through `assistant/command.ts`. It initializes a
local Git repo at `envPaths('term2').data/assistant`. `--home` prints the path.
`assistant/home.ts` seeds missing files without replacing edits. Keep customer
instructions in `desk/AGENTS.md`, handoffs in `desk/STATUS.md`, user-requested
notes in `desk/NOTES.md` and isolated checkouts in `desk/projects/`.
The default ignore rules exclude everything except the instructions and ignore
file. Git identity and a remote are unnecessary. No commits are automated.

The local desk’s main prompt in `agent.ts` names the assistant Term2 Assistant
unless the user has chosen another name. The identity stays with the desk when
the model changes and applies to existing homes without rewriting `AGENTS.md`.

The desk binds `assistant/channels.ts` to each root turn through `rootDelivery`.
Wrapping only the initial model registry loses delivery rules when a model or
setting change replaces the registry. On reopening an older desk, the model
can follow the example of earlier plain replies even with the policy restored.
If the latest assistant message lacks the delivery prefix, the adapter puts a
request-only reminder beside the next human question. It leaves the saved
messages and tool receipts intact. A validated `tell_user` message with
`progress: true` or sent alongside work leaves the result outstanding.
For human requests the host supplies a missing update before dispatching work
or on a text or reasoning delta after five seconds. Drafts remain private.
On an unanswered normal stop the engine can take one more model step with
only `tell_user` advertised. The adapter accepts its validated answer directly
and forwards no calls for execution. Background wakeups and worker requests
do not trigger this recovery.

On the first bare interactive launch, `assistant/choose-model.ts` suggests a
configured model with billing guidance. The user can accept it or search
with the existing picker. `--onboard` revisits only that choice. Prompted
runs, `--once`, other management commands and Connect startup skip the picker.

The main desk prompt gives the assistant its chief-of-staff role on both
surfaces, including in existing homes. Discovery belongs to normal turns
with the user's chosen model, tools, session scope and approval policy.
The launcher does not scan other workspaces, submit a starter message or
make a separate inference request. The first message can be a greeting,
a request for a briefing or a concrete task.

Earlier versions saved setup answers in ignored `desk/WORK.json`.
`assistant/work-context.ts` still reads them as background when local project
instructions are enabled, through the same prompt refresh mechanism as
AGENTS.md. It omits activity fingerprints. The launcher leaves the file alone.
Saved answers grant no workspace access and never change model selection.

The desk TUI sends an idle, revision-checked native rollover for `/clear`.
It keeps the logical conversation, so connected clients see the same
`session_rotated` event. Ordinary terminals continue to reset to a new session.
For a manual desk rollover, `application-runtime.ts` calls `assistant/handoff.ts`
under command ownership before preparing the next prompt. The active model
gets the previous handoff, retained text messages and readable summaries.
The review has isolated affinity and no tools. The model may choose an empty
memory. Malformed output, provider errors and concurrent handoff edits reject
the command. The private file is replaced atomically before rotation. If
preparing or committing the rotation then fails, the checkpoint may already
be saved while the old context remains. A successful rotation starts with
empty provider history and the new handoff as project background.

`--add NAME REPO [REF]` resolves the local source relative to the caller before
changing directories. It adds a worktree on `assistant/NAME` and records its base
in the board. A failed registration leaves the checkout intact. `--status` and
`--check` return 0 for clean, 1 for drift and 2 for invalid state.
`--models` refreshes and prints `desk/MODELS.md`. The launcher also refreshes
the generated guide before starting a chat or server. It projects local model
choices and catalog estimates without copying endpoints, keys or chat history.

## Which host a launch uses

The optional `term2 --server --desk <directory>` mode gives Connect a separate
computer registration and web chat store per canonical directory. Its launcher
passes `serve --desk <absolute-path> --state-dir <dedicated-path>`. It admits one static directory
grant, omits the host grant, saved folders and workspace administration,
and retains sandbox and approval checks. `--desk-model provider/model` sets
the new chat model in memory. Local provider accounts
and settings remain shared. This is a separate workspace, not OS isolation.
Use foreground mode. The standard installed service runs the normal gateway.

The assistant launcher sets `TERM2_ASSISTANT_DESK` to the canonical directory
and `TERM2_CONVERSATIONS_DIR` to the desk's dedicated conversations directory
for both terminal and web. The private `assistant-model` file beside the
desk holds only a provider/model identifier. Terminal launches pass it to
the shared daemon in memory, including on resume. New web chats read the
same choice. When a conversation exists, `--onboard` uses the idle-only
launch gate to apply the choice without sending a message. Until a choice
is saved, unattended runs keep their usual Term2 defaults. External launchers
can explicitly override the model with `TERM2_ASSISTANT_MODEL`.
This combination requires the same local daemon on both surfaces. Its
`daemon.serve.start` lease requires a matching `desk` and state directory.
Ordinary launches and first sends serialize selection of the latest
desk conversation, respecting web deletions. An explicit web New chat
uses the same queue with `freshDesk: true` and creates through the existing
workspace grant without opening the old log. Terminal `/new` uses reset
without copying the old goal. Each creates a separate session with no
model handoff. The desk uses automatic context
compaction and skips rollover reminders. Settings overrides are in memory.
Standalone `--server --desk` without this environment remains in-process.

For a local assistant launch, the daemon resolves the sandbox setting on
each launch. Only a local launch with the sandbox explicitly disabled and
no active or closing assistant server lease can use the host shell. The
approval mode is independent. A launch without a local policy, including
a web reopen, requires a sandbox. Shared sessions reject live attempts to
disable it. Lease start checks for existing host-capable sessions and
registration of a local tool surface checks for a racing lease. Neither
client can share an unsandboxed runtime. The same conversation can be
reopened under a different policy after clients disconnect.

Reattaching a terminal carries its last live sandbox setting, even when the
saved preference differs. A local user can change it with `/sandbox`. While
the sandbox is on, requesting an unsandboxed retry does not grant the
assistant host access. A server lease or explicit isolation requirement
also prevents changing that setting. A rebuilt CLI replaces a different
daemon build on the next idle launch, including at the same package version.
A web server holds a lease that prevents replacement. Check the assistant
store's daemon build ID, attached clients and live session settings when
diagnosing a retry after an upgrade.

Daemon mode is the default (D017). `daemonModeEnabled()` in
`src/app/daemon/host-mode/daemon-mode.ts` is false for `--in-process` (stripped
by `takeInProcessFlag` in `cli.ts`, which sets `TERM2_IN_PROCESS=1` so `/restart`
keeps it), `TERM2_IN_PROCESS=1`, `TERM2_DAEMON_MODE=0` and Windows.
`daemonAllowedFor` (`host-mode/in-process-fallbacks.ts`) adds the per-launch
fallbacks for the TUI and headless: SSH, configured hooks, a failed hook check
(fails closed), an unusable socket path and a terminal that answers the
program-status probe. The reason goes to the logger. `term2 serve`
(`launch-serve-daemon.ts`) and ACP keep their own fallbacks (custom issuer or
audience; ACP v1) and print their reason. Session lifetime after a client leaves
is D013 (`closeUnattached`), not a close-on-exit step in the client. An
auto-started daemon passes `--idle-exit-ms 600000` and exits when it has had no
client, session, turn or background task for that long (`daemon.ts`).

## ACP over the daemon

In daemon mode (the default, D017; `--in-process` or `TERM2_IN_PROCESS=1` opts out) `launchAcp` peeks the
client's first `initialize` frame (`acp/acp-version-peek.ts`): a v2 client goes to
`launchAcpOverDaemon`, a v1 client stays in-process (worth-revisiting item 11)
unless `TERM2_DAEMON_MODE=1` forces it. The daemon path hands off to
`launchAcpOverDaemon` (`acp/launch-acp-daemon.ts`), a daemon client behind the
same `createAcpBackend`. Every session it creates or resumes goes through
`session.launch` with `clientMode: 'acp'`; later attaches are plain
`session.attach`. Policy shared by both hosts lives in `acp/acp-common.ts`:
`ACP_SESSION_POLICY` (Ask at every open, required sandbox, no saved-default
writes), `authorizeAcpModel` and the model catalog.

Inside the daemon, `createDaemonAcp` (`acp/daemon-acp.ts`) gives a session that
opened with the ACP flag that policy through `DirectRuntimeOptions.sessionPolicy`,
the ACP model rule, and only the MCP servers its ACP client supplies, never the
daemon's per-workspace pool. `session.acp.set_mcp` runs them through
`createAcpSessions`, so validation, atomic replacement and tool generations are
the in-process ones.

The Unix connection whose ACP launch admitted a session holds it until that
connection ends, as one in-process ACP process holds the writer lock: another
ACP launch onto it is refused (`busy`), only the holder may change its MCP
servers (`forbidden` for anyone else), and a new holder starts in Ask. The
holder's EOF closes every MCP process the session had, including servers it
cleared or replaced, and a session that stays open rebuilds its tools without
them; session close closes them too. While a holder lives, the session reopens
only with the ACP surface, whoever reopens it (`holds`, read by the daemon's
`policyForSession`). The ACP client sends stdio servers its own default MCP
environment (HOME, PATH, USER and the rest that the MCP SDK passes on), so the
daemon's environment never reaches them. No client may put an ACP session in
Assisted or Unattended, which need ACP v1's sandboxed-shell review that a launch
cannot request, or turn its sandbox off. The session's own runtime enforces it:
`DirectSessionPolicy.refuseSetting` is checked on every write to the session's
settings (`SessionSettingsService.refuseValues`) and on every approval-mode
configure, so no route (Unix launch or `settings.update`, the web config route,
a later one) can apply it. `admitLaunch` and `guardV11` refuse earlier with a
Client API error code.

## Serve workspace grants

`DirectWorkspaceAuthority` (`workspace-authority.ts`) owns the server's
workspace grants: `list`, candidate `validate`/`browse`/`select`, and the grant
checks `resolveGrant`/`resolveWorkspace`/`resolveStoredRoot`. `removeGrant` and
`changeGrantAccess` edit one dynamic grant of the calling owner, persist the
grant file and keep the old grant if that write fails; static grants are
refused, and widening makes the checks a `read_write` selection makes. They do
not touch sessions. `serverWorkspaceAdministration` is the surface `launchServe`
hands the server: it runs an edit, then calls
`DirectHost.closeWorkspaceSessions(root)` so live sessions in that root stop and
any reopen goes back through the grant checks. A stored session reopens with
the narrower of the access in its `session_started` `workspaceIdentity` and the
current grant (`bindDirectSessionAccess.resolveStoredRoot`); the session store
refuses a resolved workspace wider than that identity, and the runtime builds
its tools from the resolved one. `sessionConfiguration().workspaceAccess`
reports it. The
wire behavior is in contract 13, "Saved folder edits".

## Web MCP configuration

`createDaemonMcp` owns one MCP manager per admitted local workspace for `term2 serve` and
its daemon leases. The private `mcp_list`, `mcp_write`, `mcp_delete` and `mcp_login` routes
require the local owner and a resolved workspace grant. `mcp-config-files.ts` atomically edits
the user's `mcp.json`, preserving unrelated fields; workspace `.mcp.json` entries remain
read-only in the web UI. Read projections expose transport, connection details and env/header
key names, never env or header values. Writes patch only supplied fields: omitted env/header
keys retain their stored values and `null` removes a key or field. Because user `mcp.json` is
global, editing reloads every active workspace manager, not only the workspace used for the
write. Changed connections drain active calls before teardown; captured request scopes retain
their original connection generation rather than redirecting an old tool call to a replacement.
Browser failure projections use generic diagnostics because SDK and stdio errors can echo
credentials. Stdio processes remain outside the chat sandbox; project stdio/OAuth still requires
the existing workspace opt-in.

## Control socket over the daemon

In daemon mode the TUI's named control socket lives in the daemon, not in the
TUI process. `src/app/daemon/leases/control-bridge.ts` is the TUI's
`DirectControlBridge` there: `/bridge`, `--control-socket`, `/clear`/`/resume`
and `/restart` send `session.control.bind`/`rebind`/`unbind` over the TUI's own
daemon connection. `src/app/daemon/leases/control-lease.ts`
(`DaemonControlLeases`) answers them by opening the same `ControlSocketServer`
an in-process TUI opens (`startDirectControlSocket`), in the daemon's
`XDG_RUNTIME_DIR`, so the standalone `control` client and the Discord bridge
are unchanged. The advertisement names the daemon's pid, and the session's
workspace root as its `cwd`.

A lease lives as long as the connection that holds it (transport-unix.md §5.2):
EOF or `unbind` closes the socket and detaches it from the session without
closing the session. `/restart` calls `unbind` with `pauseForHandoff`: the
socket keeps listening with mutations paused, detached from any connection, and
the lease id reaches the replacement process in `TERM2_CONTROL_HANDOFF_LEASE`;
its startup `rebind` claims the socket and resumes it. A socket nobody claims
closes after 30 s, and a late replacement then binds the name afresh. A failed
`rebind` closes the socket, as in-process. If the TUI's connection drops and it
reconnects, it binds the name again. `rebind` and `unbind` on one lease run one
at a time, so a move in flight cannot lift a handoff pause. Only terminal
sessions get a socket: binding, or moving one, to a session launched headless
or for ACP answers `forbidden`, since in-process only a TUI ever has one.

Discord send for a daemon session's tools comes from the daemon's surface
(`DaemonControlLeases.outbound`, interactive local sessions only, as
in-process): authority resolves at each call to a live, opted-in, unpaused
socket bound to that session.

## Launch posture over the daemon

`session.create` and `session.launch` hand their approval policy and launch flags
(`clientMode`, `requireSandbox`) to the session they start, through
`DaemonLaunchPolicies.withLaunch` (`src/app/daemon/launches/launch-policies.ts`):
an async-local frame, so a concurrent attach of another session never adopts
them. A session's surface reads them once, when it is built, and a live session
keeps that surface and any session-only settings a launch applied
(`approvalMode`, `sandboxEnabled`). In-process, every run builds its own.

What a launch asks for comes from the client. The TUI and headless clients send
the launch choices their own command line and launch environment made
(`launchOverrides` in `src/app/daemon/launches/launch-overrides.ts`): any of
`agent.modelSelection`, `agent.reasoningEffort`, `shell.autoApproveMode`,
`shell.showReview` and `sandbox.enabled` whose source is `cli` or `env`.
`--auto-approve` raising a saved `off` to `auto` is a `persist: false` set, so
it reads as `cli`. An in-process host reads the same values from its own
settings; a daemon client that left them out would run with the daemon's saved
values instead (D014).

`src/app/daemon/launches/launch-gate.ts` makes a daemon launch behave like that:

- A resume or fork that names a live session compares its posture with the one a
  fresh session for this launch would run with: headless or not, auto-approve,
  sandbox requirement, and the saved `shell.autoApproveMode`, `sandbox.enabled`
  and `shell.unattendedEscapeReview` unless the launch sets them itself. When they
  differ, the session is closed and reopened with the launch's values, provided
  nothing uses it: no connection, no turn, open interaction or background task,
  and no other connection's launch still to attach
  (`DirectHost.closeSessionIfUnused` checks and starts the close without
  yielding). Otherwise the launch opens it as it is, and is refused with `busy`
  when that posture is wider than the one asked for, or when another client has
  it open and the launch's own `approvalMode`/`sandboxEnabled` would loosen it
  there. Equal or tighter values still apply to a shared session: tightening never
  lets anything run unasked.
- The gate compares the values a session's tools enforce
  (`DirectApplication.enforcedSettings`): its live settings before any rebuild,
  the copy its last rebuild took after one. A launch's approval mode equal to the
  enforced one is left alone, so re-admitting a session mid-turn sends no
  configure. A different one goes through the session's configure and is set on
  the live settings too, since that configure has nothing to do when only an
  in-session change moved the live value. A configure the session cannot take
  now (a turn or background work running) is refused with `busy`.
- A session-scoped write of `shell.autoApproveMode`, `sandbox.enabled` or
  `shell.unattendedEscapeReview` on a rebuilt session (`settings.update`, or a
  launch's own settings) rebuilds it at once (`launchGate.syncEnforced`), so its
  tools never enforce something other than its settings show. While it cannot
  take that configure, the write is refused with `busy` and rolled back.
- Every launch leaves a reservation for its Unix connection. That connection's
  next `session.attach` of the session opens it with the launch's values if it
  was closed meanwhile, and is refused with `busy` if it now runs wider. Until it
  attaches (successfully or not) or disconnects, no other launch reopens the
  session.
- The daemon TUI's `/resume <id>` runs a `session.launch` resume with the TUI's
  posture flags (`TuiBackend.resumeSession`) before it attaches, as the startup
  `--resume` does. `/clear` successors are attached directly: they continue
  their predecessor's settings. When the TUI reattaches after its
  connection or stream dropped, it launches a resume first too, asking for the
  approval mode and sandbox it last saw (`reattachDaemonTuiSession` in
  `launches/tui-launch-params.ts`), so what it carried survives a reopen and a
  looser reopen by another launch in the gap is undone or refused. A refusal ends
  the reconnect, on the existing connection or a new one; only a failed attach
  for another reason (a dead transport) moves on to a new connection.
- `/resume` therefore refuses what an in-process TUI refuses: a session another
  client is using with a looser posture (in-process, its writer lock is taken),
  and a session of another workspace (`forbidden`; in-process, `canRun`).

ACP sessions are left to `admitLaunch` and the holder rule. A plain attach with
no launch before it (another viewer) sees the session as it is.

## Daemon environment and settings file

An auto-started daemon (`connectOrStartDaemon` in
`src/app/daemon/daemon-bootstrap.ts`) gets an allowlisted copy of the starting
client's environment (`buildDaemonEnv` in `src/app/daemon/launches/launch-environment.ts`):
what term2's own host-side code reads (provider endpoints and credential homes
such as `CODEX_HOME`, `CODEX_BASE_URL`, `GROK_BASE_URL`, `OPENROUTER_BASE_URL`;
logging switches; paths; `NODE_COMPILE_CACHE`; TLS and proxy settings, with
`NODE_USE_ENV_PROXY`) or matched
by a prefix rule (`TERM2_*`, `*_API_KEY`, `OPENAI_*`, `ANTHROPIC_*`, `GOOGLE_*`,
`GEMINI_*`). `TERM2_SHOW_REVIEW` is not forwarded (it was, through `TERM2_*`): the client sends
it per launch, and in the daemon's environment it would become every later client's
default. `SHELL_AUTO_APPROVE_MODE` and `SANDBOX_ENABLED` were never forwarded (no list
or prefix rule matched them) and stay out. A daemon started directly with them in its
own environment uses them as its defaults for clients that send none; that is
unchanged and a deliberate act of whoever starts it. A new `process.env` read in code that runs in the daemon needs
an entry there. The daemon anchors relative host paths to its launch directory
before changing to `$HOME` (or `/` if unset or unavailable). Before launching, local CLI clients
compare their settings, storage, credentials, provider endpoints and other
host inputs against the daemon's startup inputs. A refusal names differing keys,
not values, and does not replace the daemon or start a turn. Use the matching
shell, or stop the daemon and restart it from the intended shell.
`PATH` is inherited from the daemon starter and not compared or forwarded per
launch. A client needing different shell or MCP executables can use `--in-process`.
`TERM2_SUPERVISED=1` instead follows `session.launch`; it never becomes another
client's default.

`pnpm dev:web` uses `TERM2_WEB_DEV` to select the development web build. The web
launcher removes it before spawning `term2 serve` so the shared daemon does not
treat it as a host input. If an older launcher already started the daemon with
this flag, restart that daemon once after updating.

The client respawns a daemon candidate once, and only after the first one has
exited without the socket appearing (a draining daemon still held the lock, or
it crashed). A candidate that is still alive is still starting (400–700 ms).

The daemon's `SettingsService` is built with `startupWrites: false`: starting it
creates, migrates, fills in or quarantines no `settings.json`, as an in-process
headless run does not. A save would also reload memory from the stripped file
(`stripSensitiveSettings` drops `agent.openrouter.baseUrl` and friends), so a
startup save used to drop an OpenRouter endpoint read from the file. Deliberate
changes from a client still save. A daemon TUI whose own settings service does
not persist (`persistsToFile()`, false under a test runner, as for an in-process
TUI) sends its settings writes with `persist: false`.

Local `session.launch` and `models.list` call `SettingsService.reloadIfChangedOnDisk`.
It compares file contents, since an in-place rewrite can keep the inode, length
and modification timestamp. When a reload removes a custom provider it retires
the catalog definition and invalidates that provider's model cache. This does
not rebuild an already-open session's runtime or interrupt an active turn.
