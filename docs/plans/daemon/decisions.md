# Singleton Daemon Decision Log

Each architectural, protocol, or operational decision made during the singleton daemon program is recorded here with its date, context, options weighed, choice, rationale, and link to any follow-up in `worth-revisiting.md`.

---

## D001 — Program plan baseline and state layout (2026-11-27)

- **Context:** Starting the singleton daemon program from `docs/plans/daemon/README.md` (originating on `claude/gracious-goldberg-7pbzpv` commit `8417a42`, cherry-picked onto `origin/main` `46b7a97`).
- **Choice:** Store program state in `docs/plans/daemon/` across `README.md` (status + Resume here), `criteria-and-threat-model.md` (Step 0 & Step 6), `decisions.md` (this file), `progress.md` (step ledger), and `worth-revisiting.md` (owner review items). Subsequent design/spec artifacts (Step 7 comparison, Step 8 scenarios, Step 9 inventory, Step 10 RFC spec, Step 11 zoom notes) live in the same folder.
- **Why:** Keeps `main` always green and resumable by any fresh orchestrator session without polluting the allowlisted repository root (`scripts/check-root.mjs`).

## D002 — Execution order of Step 12 (freeze) and Step 13 (session-list prototype) (2026-11-27)

- **Context:** `README.md` lists Step 12 ("Recheck the draft spec against what the zoom-ins found, then freeze under step 5's rule") before Step 13 ("Prototype the session-list stream against the draft spec and feed what it teaches back into review before anything freezes").
- **Choice:** Run Step 13 (prototype the session-list stream and wire the web sidebar against the draft Client API spec) **before** executing the Step 12 spec freeze, then incorporate prototype learnings into the final review round and freeze.
- **Why:** Step 13 explicitly states "feed what it teaches back into review before anything freezes". Freezing before prototyping would force an immediate reopen/version bump if the first real client uncovers wire friction.

## D003 — Move headless approval policy (`headlessPolicy`) into Host/Runtime (2026-11-27)

- **Context:** In-process `src/app/application.ts:headlessPolicy` currently reaches directly into `session.acceptedHistory()` and `runtime.surface.decideInteraction(...)` because headless clients do not see provider history over the wire.
- **Choice:** Move headless auto-approve / non-interactive approval evaluation inside the daemon/session runtime, configured via an explicit session/attach approval policy rather than running in the client process.
- **Why:** Under Step 6 criteria, keeping approval policy in the client either leaks provider history across the wire or weakens security authority. Keeping all approval policy inside Host/Runtime preserves single-arbiter authority and keeps clients thin.

## D004 — Dual-binding transport auth preserving current security posture (2026-11-27)

- **Context:** `DirectServerTransport` currently requires RS256 `x-term2-assertion` JWTs even over a local Unix socket (`0o660`), while local CLI surfaces (TUI, headless, control, Discord, ACP) run as the same OS user.
- **Choice:** The daemon serves the same core Client API over two transport bindings:
  1. **Local Unix domain socket** (`0700` runtime directory, `0600` socket file) authenticating as the local OS user principal without JWT ceremony.
  2. **HTTP + SSE (LAN / web BFF)** preserving existing `server-auth.ts` (RS256 assertions + `SqliteReplayLedger`), `server-pairing.ts` (OTP), and `server-trusted-clients.ts` unchanged.
- **Why:** Tightens local socket permissions (`0660` -> `0600`) without weakening or inventing new auth machinery, and eliminates unnecessary JWT overhead for local CLI clients while keeping LAN/web security intact.

## D005 — Keep TUI `!` bang-shell client-local (2026-11-27)

- **Context:** `launch-tui.tsx` (`integration.shell`) executes `!` bang-shell commands directly in the TUI process (disabled in SSH mode).
- **Choice:** Keep `!` bang-shell as a local terminal convenience in the TUI client (still disabled on remote/SSH sessions) rather than adding an unapproved arbitrary shell-execution RPC to the Client API.
- **Why:** Preserves local TTY/shell environment ergonomics and avoids exposing an approval-bypassing shell RPC over the Client API. Logged in `worth-revisiting.md`.

## D006 — Stage the Client API TypeScript schema + generated JSON Schema in `src/protocol/client-api/` before graduating to `@qduc/agent-wire` (2026-11-27)

- **Context:** Step 4 calls for one TypeScript schema in `@qduc/agent-wire` with JSON Schema generated from it. `@qduc/agent-wire` is maintained in the separate `qduc/agent-runtime` repository, which is outside this run's mounted project resources (`qduc/term2` only).
- **Choice:** Author the Client API schema as a self-contained, zero-Term2-internal-dependency module under `src/protocol/client-api/` (using Zod v4 + `z.toJSONSchema()` to generate `docs/plans/daemon/spec/client-api.schema.json`), and log its graduation into `qduc/agent-runtime` (`packages/wire`) in `worth-revisiting.md`.
- **Why:** Delivers a single authoritative TypeScript schema and generated JSON Schema immediately without touching an unmounted external repository or patching vendored tarballs (`vendor/README.md`). Keeping the module free of Term2-internal imports makes upstream graduation into `@qduc/agent-wire` mechanical.

## D007 — Unify conversation store and session visibility across local and web principals (2026-11-27)

- **Context:** Today `cli.ts` stores sessions in `<xdg-data>/term2/conversations-next` (unbound `DirectBinding` for local sessions) whereas `launch-serve.ts` isolates sessions in `<stateDir>/conversations` (`<data>/gateway-next/conversations`) with `binding: { client: ownerUserId, id: workspaceId }`.
- **Choice:** In daemon mode, one daemon owns the canonical `<xdg-data>/term2/conversations-next` store (unless overridden by `TERM2_CONVERSATIONS_DIR` / `--state-dir` for isolated test runs). Local Unix-socket owner clients auto-admit their local `cwd` and see all local-owner sessions; HTTP/web clients continue authorizing against explicit workspace grants (`DirectWorkspaceAuthority`), seeing sessions whose workspace root matches an authorized grant.
- **Why:** Required for the core goal ("one long-lived daemon owns every session and every UI is a client of it" — e.g. seeing a TUI session live in the web sidebar and attaching both UIs to the same session) while preserving explicit workspace-grant boundaries for web/LAN clients. Logged in `worth-revisiting.md` for migration of existing `<data>/gateway-next/conversations` history.

## D008 — Freeze Client API v1.0 after Review Round 2b + Step 13 prototype (2026-11-27)

- **Context:** Independent Spec Review Round 1 (2 reviewers across all 4 lenses) found 21 blocking issues; Round 2 found 3 blocking issues + 1 version-negotiation edge case; all were resolved and verified PASS in Round 2b. Both sides of the contract were zoomed (Step 11: Host/Runtime and Web Client), and Step 13 prototyped the full session-list stream end-to-end (`SessionIndex` → `GET /private/agent/v1/sessions/events` → Next.js BFF `GET /api/agent/sessions/events` → browser `session-list-stream.ts` → `server-data.ts` → live web sidebar, verified by conformance tests and 17/17 Chromium browser flows including background-session live updates).
- **Choice:** Freeze Client API `1.0` (`docs/plans/daemon/spec/{client-api,transport-unix,transport-http-sse}.md`, `src/protocol/client-api/client-api-schema.ts`, `docs/plans/daemon/spec/client-api.schema.json`). Any subsequent contract change MUST reopen design/review/freeze and negotiate via connect-time versioning per the standing rules.
- **Why:** All Step 5 freeze gates passed with zero open blocking findings and live end-to-end confirmation across both transport and browser boundaries.

## D009 — Stage TUI migration behind the existing application integration (2026-11-28)

- **Context:** The [TUI zoom-in](zoom/tui.md) found that the terminal UI's app
  adapter reads live runtime settings and owns several lifecycle operations.
  Client API v1.0 alone cannot express every operation the TUI uses today.
- **Choice:** Repair the existing workspace and attachment seams first. Keep
  Ink and terminal input behavior shared. Change the app adapter to consume an
  explicit backend, and reopen the Client API for the missing operations before
  routing TUI traffic through the daemon.
- **Why:** Side-by-side verification can exercise the same TUI in both modes.
  Smaller changes keep the existing entry point usable while the daemon backend
  gains parity.

## D010 — Reopen, review, and freeze Client API v1.1 (Unix minor bump) (2026-11-28)

- **Context:** Per D009 and the TUI + Step 14e surface zoom-ins (`zoom/tui.md`),
  Client API v1.0 lacked additive local-owner operations required for full TUI
  and local-surface parity: `session.launch` (workspace/selection/override
  admission before attach), `session.list { cwd }` + `messageCount`,
  `session.handoff { model }`, scoped TUI `settings.get`/`settings.subscribe`/
  `settings.update` (`view: "tui"`, `sessionId`, `persist`, `reset`, `requestId`),
  per-provider `models.list { provider, refresh }` with favorites/nicknames,
  `providers.upsert { keepApiKey, keepBaseUrl }`, `mcp.login { handoffUrl }`,
  and connection-bound local leases (`daemon.serve.start`/`stop`,
  `session.control.bind`/`rebind`/`unbind`, `session.acp.set_mcp`) gated behind
  the `local_leases` capability.
- **Choice:** Bump the Unix transport protocol version to `1.1` (backward
  compatible with `1.0`, strict connect-time version negotiation rejecting v1.1
  methods/fields on `1.0` connections) while keeping the HTTP+SSE transport
  pinned to `1.0` (`CLIENT_API_HTTP_VERSION = '1.0'`,
  `CLIENT_API_HTTP_CAPABILITIES`). Withhold `local_leases` from `protocol.hello`
  capabilities until Step 14e wires those lease handlers. Freeze `1.1` after two
  independent review rounds (Security/Threat-Model Lens 1 and Protocol/Conformance
  Lens 2 both returned PASS) and full schema + conformance verification.
- **Why:** Keeps v1.0 clients and the HTTP+SSE security boundary unchanged,
  avoids ad-hoc side channels for TUI/serve/control/ACP, enforces secret and URL
  credential/query/hash redaction on TUI settings projections, and honors Step 5's
  contract-freeze rule.

## D011 — Control sockets and ACP over the daemon (Step 14e Part 2, 2026-11-28)

- **Context:** after Part 1 (#475), `local_leases` was advertised while
  `session.control.*` and `session.acp.set_mcp` still answered `unavailable`. The
  daemon-mode TUI had a no-op control bridge, `--control-socket` forced
  in-process mode, and `term2 acp` built its own host.
- **Choice: control sockets.** The daemon owns the TUI's named control socket
  (`src/app/daemon/leases/control-lease.ts`). It is the same `ControlSocketServer`
  as in-process (`startDirectControlSocket`), so the location, file modes (dir
  0700, socket and advertisement 0600) and wire protocol are unchanged.
  - The socket is bound to the binding connection: EOF releases it without
    cancelling the session; `rebind` follows `/clear` and `/resume`.
  - `/restart` sends `unbind {pauseForHandoff}`. The socket stays up with
    mutations paused, and the replacement process claims it with `rebind` using
    the lease id passed in `TERM2_CONTROL_HANDOFF_LEASE`. An unclaimed paused
    socket closes after 30 s.
  - Only terminal sessions get a socket: `bind`, or a `rebind` that moves onto a
    headless or ACP session, answers `forbidden`, because in-process only a TUI
    ever has one.
  - `rebind` and `unbind` on one lease run one at a time, so a move in flight
    cannot lift a handoff pause. Release runs outside that queue, so EOF and
    shutdown never wait on a stuck operation.
  - Discord send reaches daemon interactive sessions exactly as in-process TUI
    sessions; headless and ACP sessions get no `discord_send`.
- **Choice: ACP.** In daemon mode `term2 acp` opens and resumes sessions through
  `session.launch { clientMode: 'acp' }`. The servers an ACP client supplies run
  inside the daemon through `session.acp.set_mcp`, reusing `createAcpSessions`
  (`src/app/acp/daemon-acp.ts`, `launch-acp-daemon.ts`).
  - **Holder model.** The connection whose ACP launch admitted a session holds
    it until that connection ends, like the in-process writer lock. A second ACP
    launch gets `busy`. Only the holder may call `set_mcp` (`forbidden`
    otherwise). When the holder disconnects, every MCP process the session ever
    had is closed, including ones it cleared or replaced. A new holder is reset
    to Ask before any requested configuration, or refused.
  - **Posture lives in the session.** An ACP session's own settings refuse
    Assisted, Unattended and sandbox-off on every write path, and `configure`
    checks requested approval modes against `DirectSessionPolicy.refuseSetting`.
    Per-RPC guards were not enough: the independent verifier reached Unattended
    through the web session-config route after the Unix routes were guarded.
    In-process ACP does not install this refusal, because ACP v1 may choose
    Assisted there.
  - **MCP isolation.** ACP servers never join the daemon's per-workspace MCP
    pool, and their processes get only the six variables the MCP SDK passes on,
    taken from the ACP client, never the daemon's environment (which holds
    forwarded provider keys).
- **Deviations:** bind/rebind return `{ leaseId, name, socketPath,
  discordInputEnabled, startup, pid }`, a result shape the frozen schema does not
  define (it freezes only params). The handoff lease id travels in a
  client-internal environment variable. The daemon-mode startup message reads
  `Control socket on: <name> (daemon)`.
- **Why:** both surfaces move onto the daemon with in-process posture or
  stricter, and the in-process path (`TERM2_IN_PROCESS=1`, or no
  `TERM2_DAEMON_MODE`) is unchanged. Gaps that need a Client API change or an
  owner decision are worth-revisiting items 11–16.


## D012 — Local daemon launch fixes found while preparing the flip (2026-11-28)

Bugs on `main` that matter while daemon mode is still opt-in, split out of the
Step 14f flip work. Each has a built-CLI case in
`tests/host/daemon-local-launch.integration.test.ts` that fails on `d60623817`.

- **State directory of a non-default store.** `resolveDaemonPaths` used the
  parent of `TERM2_CONVERSATIONS_DIR` as the daemon's state directory, and
  `ensureSecurePrivateDir` then made it 0700 and put `daemon.lock.sqlite` and
  `run/` in it. With `TERM2_CONVERSATIONS_DIR=/tmp/convs` that chmods `/tmp`
  (seen as root while running the e2e suite in daemon mode); with
  `~/conversations` it chmods the home directory. Such a store now gets
  `<xdg-state>/term2/stores/<sha256(store)[:12]>`.
  - **Deviation from the frozen Unix binding §1.1** (paths only, no wire
    schema): the spec still says "derived from `$TERM2_CONVERSATIONS_DIR`
    parent". Update the text when the binding is next revised.
  - **Existing opt-in users with a custom store:** the lock and the socket move
    (the runtime directory is `<stateDir>/run`, or under `XDG_RUNTIME_DIR` named
    after a digest of the state directory). A daemon started before the upgrade
    keeps running on the old paths and a new client starts a second one on the
    new paths; per-session writer locks still keep the two from writing one
    session. Running `term2 daemon stop` with the old build (or ending the old
    daemon) once avoids it. The old lock and `run/` stay in the parent and can
    be deleted. The default store is unaffected by this change.
- **One socket for the default store.** Clients pass the store they resolved,
  the default one included, and `resolveDaemonPaths` treated any passed path as
  "another store": auto-starting clients used `<data>/term2-nodejs` as state
  directory and a digest-named runtime directory, while `term2 serve` and
  `term2 daemon status|stop` (which pass no store) used `<xdg-state>/term2` and
  `term2-daemon`. `term2 daemon status` could not find the auto-started daemon,
  and `term2 serve` started a second daemon on the same store, so the web UI did
  not see terminal sessions (against D007). A store now counts as another store
  only when it differs from the default by value, as §1.1 states. Existing
  opt-in users of the default store: a daemon auto-started before the upgrade
  keeps running on the old paths until it is stopped; nothing else moves.
- **Local sessions on the web's outside-sandbox path.** The daemon's surface
  gave local TUI and headless sessions `shellEscapeApproval: true` and
  `preserveSandboxedShellApproval: true`, copied from the web surface in 14a.
  With them a `shell` call with `sandbox: 'unsandboxed'` gets the requirement
  "Run shell command outside sandbox once" (`grants: ['unsandboxed-once']`), and
  `execute` runs it only with that grant for the current directory
  (`source-tools.ts`). The TUI's approval prompt answers with a plain allow, so a
  command the person approved (after the reviewer declined, or in `off`) was
  refused with "An explicit outside-sandbox grant for the current working
  directory is required." The flags never ran anything in-process would not:
  where a person's approval was needed they failed closed, and `always` (no
  review) and `auto` (after a passing review) ran as in-process does. Local
  sessions now take the in-process path (neither flag set); the web surface
  keeps its grants, and ACP never had them. An independent parity run over 61
  headless and TUI cases matched in-process except `off` with
  `--auto-approve`, where the daemon stays stricter (already so on `main`).

## D013 — A log writer never writes over bytes it did not write; an unchanged explicit profile is no configure; idle daemon sessions close (item 12) (2026-11-28)

Two bugs on `main` found while chasing daemon-only suite failures. Each has a
built-CLI case that fails with its fix taken out of `dist/src/app/cli.bundle.cjs`.

- **The log writer wrote at a stale offset.** `createLog` opened a new log with
  `'wx'` and `append` wrote with no position, so writes landed at the
  descriptor's own offset. If another program changed the file meanwhile (a
  manual repair, a backup restore, a sync tool, a git checkout of the
  conversations directory), the next facts landed mid-file or past a hole, and
  `readFacts` then threw (`:12: invalid JSON`), losing the whole conversation.
  In-process this needed the change while a TUI held the session; the daemon keeps
  a session live after its client leaves and re-attaches without re-reading the
  file, so the window was unbounded. Opening in append mode alone (`'ax'`) is not
  a fix: the writer keeps numbering from memory, so the log gets a duplicate seq
  and `readFacts` throws `sequence gap`.
  - Now (`src/session/log.ts`): logs open with O_APPEND (`'ax'`, `'a'`); the writer
    keeps the file's dev/ino and where its own last write ended, and before each
    append checks with `fstat` on the descriptor and `stat` on the path that the
    file is the same one at that length. Otherwise it refuses: nothing is written,
    the log is dead, and `ConversationLogChangedError` names the file. `openLog`
    refuses a file that changed between the read and the open the same way.
  - The writer also keeps the last 64 bytes it left at the end of the file and
    reads them back (one positional read) before each append. A rewrite to the
    same length is refused unless it keeps those last bytes unchanged; one that
    changes only earlier bytes is not detected. O_APPEND still keeps the writer
    from writing over it, but the file may already be unreadable, and the next
    open reports that. Hashing the whole file per append would close the gap at a
    cost that grows with the log, so it was not done. Modification time is not
    compared: our own unsynced `text_delta` writes and network filesystems can
    move it, and a refusal there would be a false positive.
  - Rollover is guarded the same way: `createDirectRollingLog` checks the current
    file with `unwritable()` before it creates the successor, so a predecessor
    another program changed is refused before any new file exists. Otherwise the
    successor's `predecessor.throughSeq` would name a boundary that no longer
    matches the predecessor's bytes.
  - Recovery: a fresh open reads the file as it is. The store reports
    `unwritable(id)` for a live session whose writer failed, refused, or finds
    its file changed since its last write; the host's `attachment()` closes such
    a session and opens it again from disk when nothing uses it (no connection,
    not closing, no running turn, open interaction or active background task, the
    same test as `closeSessionIfUnused`). So a resume after a refusal reloads the
    file, and a resume of an idle daemon session whose file was changed while no
    client held it reloads it instead of failing its first write. A session still
    running a turn with no client is refused at its next append and reopened at the
    first attach after that. The reopen happens inside the caller's `withLaunch`
    for launches, and every attach still goes through the launch gate's posture
    comparison afterwards, so it cannot widen a posture (item 18).
  - Legitimate term2 writers checked: one writer per session (the store's
    `remember` and the SQLite writer lock; fork and import take that lock for the
    session they create); rollover writes a new file (`createLog`) and never
    touches the predecessor; the torn-tail truncate is done by the writer itself
    and accounted for; import appends only to its own staged file, `chmod` changes
    no size or identity, and it publishes with an exclusive `link`; fork only reads
    the source and writes new files (`'wx'`); the v3 migration publishes through
    import. None changes a file a live writer holds.
  - Cost: two stat calls and one 64-byte positional read per append, a few
    microseconds (about 2.4–3.9 µs for the stats and 0.7–1.1 µs for the read on
    the dev container, under load) against an append of tens of microseconds
    (`text_delta`, unsynced, 16–29 µs with the checks) or milliseconds (fsynced
    facts).
  - `dropped-profile-restart.blackbox.ts` rewrote a log a live writer owned. Over
    the daemon it never tested the migration it names. It now stops that world's
    daemon and waits for the writer lock to be free before seeding the history.
    `tests/session/log-outside-change.integration.test.ts` covers the refusal and
    both reopen paths in both modes.
- **An explicit but unchanged profile appended a configure on every daemon resume.**
  `applyLaunchConfiguration` treated any `profileId` as a change, so a daemon
  launch with `--profile bare` (new sessions too, and `/restart`, which carries
  the profile) appended `command_started`, `configuration_changed` and
  `command_finished` with values equal to the header. In-process appends nothing.
  A named profile now counts as unchanged when it resolves to the identity the
  session runs (id, version and digest; the runtime record now carries it).
  - Same id with another version or digest: in-process a resume rebuilds the
    session from the profile as it is today and records nothing (the store's
    `restoreProfile` expects today's identity). A daemon session built in this
    process already runs today's identity, so it is a no-op too; checked with a
    header carrying an earlier digest in
    `tests/app/resume-explicit-profile.integration.test.ts`. Only a profile whose
    content changed under a running daemon would differ, and that goes through
    configure and is recorded. Today `builtin:bare` is the only selectable profile
    and its prompt is read once per process, so that case cannot arise yet.
  - The launch gate is unchanged: the approval-mode comparison and the
    rebuild-on-posture-change still run.
- **Item 12 (owner's decision): an idle daemon session closes when its last client leaves.**
  The daemon's host gets `closeUnattached` (`DirectHostDeps`, set in `daemon.ts`;
  in-process and `term2 serve` leave it unset, so nothing changes there). A live
  session closes once nothing uses it: no connection (live or replay), no
  `connect` or `sendCommand` in flight, no running turn, open interaction or
  active background task. The check runs on the next turn of the event loop after
  a connection closes, a connect or command finishes, or the session's projection
  changes (a turn, approval or task settling), and starts the close without
  yielding once it decides. The next resume reopens the session from disk, as
  in-process does.
  - Kept open: while a launch reservation waits for its attach (item 18:
    `awaitedByAnother(id, undefined)` vetoes the close), and while ACP holds the
    session. A reservation that ends (attached, replaced or its connection gone)
    asks the host to check again (`DaemonLaunchPolicies` takes an
    `onReservationEnded` hook; `launch-gate.ts` is unchanged).
  - Interleavings: an attach while the close is in flight waits for it and opens
    from disk (`attachment()` awaits the close, also when the close failed); an
    attach that started first counts as in use and wins; a turn ending as the last
    client leaves closes the session at its settle; a reconnect in the same
    instant is counted before the deferred check runs; a launch's own connection
    closing after `reserve` leaves the session to the reservation.
  - Not covered: an ACP hold that ends after its connection closed does not ask
    for a new check, so that session stays live until something else touches it;
    a control socket or web client between connections reopens the session on its
    next command, from disk.
  - The reopen-on-unwritable path above stays as a cheap safety net (two stats
    per attach when an idle session is still live); with item 12 it mostly runs
    for sessions some client attaches to again before they close.
  - Tests changed for the new lifetime: `daemon-unix-conformance` (the `run`
    helper reads a launch's settings while attached), `daemon-tui.e2e` (a session
    the TUI leaves, or a killed TUI's idle session, closes), `cancel-resume.e2e`
    (over the daemon the killed TUI's turn keeps running: a second client
    interrupts it before the resume that shows the hint).

## D014 — Daemon launches run with the client's posture, environment and settings file (2026-11-28)

Three daemon-only gaps that blocked the Step 14f flip, plus one auto-start defect.
Each has a built-CLI case in `tests/host/daemon-local-launch.integration.test.ts`
that fails on `716f6ec23` over the daemon and passes in-process.

- **Headless posture.** `runHeadlessOverDaemon` sent no `approvalMode`,
  `showReview` or `sandboxEnabled`, so a headless run kept the daemon's saved
  values: `--approval-mode off` over a saved `always` ran a command in-process
  refuses, and a client's `SANDBOX_ENABLED=true` over a saved `false` ran it
  unsandboxed. `--auto-approve` raising `off` to `auto` was dropped too (stricter,
  but it broke the provider tool-retry and run-code cases).
  - **Choice:** both local clients build their launch from one function,
    `launchOverrides` (`src/app/daemon/launches/launch-overrides.ts`): a setting
    whose source is `cli` or `env` is a launch choice. The launch gate (item 18)
    applies them unchanged, so a headless launch is held to the same rules as a
    TUI's: it cannot loosen a session another client holds, a refused launch rolls
    its settings back, and the posture in force is `enforcedSettings`.
  - **Not fixed:** `TERM2_SUPERVISED=1` budget caps are daemon-wide, set by
    whichever client started the daemon (worth-revisiting item 23). A per-launch
    field needs a Client API change.
- **Settings file.** The daemon's `SettingsService` rewrote `settings.json` at
  startup (missing defaults, migrations) because `createDirectProductPorts`
  forces persistence on. The save reloads memory from the written file, which
  `stripSensitiveSettings` had stripped of `agent.openrouter.baseUrl`, so
  OpenRouter requests left for openrouter.ai instead of the configured endpoint.
  - **Choice:** `SettingsService` takes `startupWrites: false` (the daemon only):
    loading never creates, migrates, fills in or quarantines the file. Deliberate
    client changes still save, as in-process. `term2 serve` in-process keeps its
    startup writes.
  - **Test runners:** an in-process TUI under a test runner never writes the file
    (`isTestEnvironment` is its settings service's default). The daemon TUI now
    asks its own settings service (`persistsToFile()`) and sends `persist: false`
    when it would not save. No new test switch: the rule stays where in-process
    applies it. `tests/cli/daemon-tui.e2e.test.ts`, which asserts persistence over
    the daemon, now runs its TUI as `NODE_ENV=production`, like the persistence
    case in `settings.e2e`.
- **Daemon environment.** `buildDaemonEnv` forwarded a fixed list plus `TERM2_*`,
  `*_API_KEY`, `OPENAI_*`, `ANTHROPIC_*`, `GOOGLE_*`, `GEMINI_*`, and dropped
  `CODEX_HOME`, `CODEX_BASE_URL`, `CHATGPT_LOCAL_HOME`, `GROK_HOME`,
  `GROK_BASE_URL`, `OPENROUTER_BASE_URL` and others. A dropped `CODEX_HOME` made
  the daemon read `~/.codex`, which can be another account's login, and made the
  sandbox hide the wrong credential file (`agent-credential-paths.ts`).
  - **Choice:** forward exactly what term2's host-side code reads, by name, plus
    the old prefix rules (`FORWARDED_DAEMON_ENV_KEYS`). `TERM2_CACHE_DIR`,
    `TERM2_CONFIG_DIR` and `TERM2_GROK_API` already travelled by the `TERM2_*`
    rule. Also added: `NODE_COMPILE_CACHE` (about 200 ms per cold start) and
    `NODE_USE_ENV_PROXY`, without which Node's fetch ignores the proxy variables: with
    every provider variable forwarded, three Grok client-version cases in the
    provider suite still sent `1.0.92`, a version none of the fixture's sources
    holds (the daemon's fetch went around the fixture's refusing proxy, so most
    likely online), until it was. `TERM2_SHOW_REVIEW` is
    no longer forwarded: it was, through the `TERM2_*` prefix, and in the daemon's
    environment it became every later client's default; a client sends it per launch.
    `SHELL_AUTO_APPROVE_MODE` and `SANDBOX_ENABLED` were not forwarded on `main`
    either (they matched no list and no prefix rule); they are now named in
    `DAEMON_LAUNCH_ONLY_ENV_KEYS` so a future prefix rule cannot start forwarding them.
    A daemon started directly (`term2 daemon`) with `SANDBOX_ENABLED` or
    `SHELL_AUTO_APPROVE_MODE` in its own environment still uses them as its defaults
    for clients that send none: unchanged from `main`, and a deliberate act of
    whoever starts the daemon. Terminal identity (`TMUX`, `TERM_PROGRAM`, `SSH_*`) and
    `SSH_AUTH_SOCK` (item 6) stay out. Whole-environment forwarding (the parked
    flip branch) was not chosen: the daemon outlives the client and serves others.
  - Unsandboxed shell commands in a daemon session see only this environment, not
    the user's whole shell (for example `GITHUB_TOKEN`, a virtualenv's variables).
    Recorded with item 9.
- **Duplicate daemon on a cold start.** `dialWithAutoStart` respawned at its
  fourth retry (about 375 ms), before a daemon finishes starting (400–700 ms), so
  every cold start spawned two daemons, the second losing the lock. It now
  respawns once, only after the first candidate has exited (`exit` or `error`)
  and the socket is still absent, which is the draining-peer case §4.3 names.
  Interleavings it must survive, each checked: candidate still starting (no
  respawn; the cold-start case counts one daemon), candidate exited on a lock
  another daemon holds (respawn once), candidate failed to spawn (`error` event:
  counted as exited, and no longer an unhandled error), candidate exits after the
  client connected (listener inert, child stays unref'd).

## D015 — Small daemon-mode fixes found by the daemon-only e2e failures (2026-11-28)

- **Launch model at creation.** A launch's `-m` model (a `new` selection's
  `params.model`) is now carried in the launch values (`DaemonLaunchValues.model`);
  the daemon's default-model resolver returns it for the session being created
  (`DaemonLaunchPolicies.launchModel()`), so `session_started.fact.model` records
  the launch model, not the saved default. The configure that follows is unchanged.
  The creation model also goes through `authorizeModel` (launch against the saved default), as the
  follow-up configure used to. That lock is scoped to serve-lease request contexts, so a local launch is
  not subject to it either way; the call keeps the creation path from becoming a way around it.
- **Socket location follows the lock holder.** The daemon holding a state
  directory's lock writes its socket path to `<stateDir>/daemon.socket-path`
  (0600, atomic rename, removed on shutdown if it still names its socket).
  `resolveDaemonPaths` uses it when no explicit socket (`socketPath`,
  `TERM2_DAEMON_SOCKET`) or runtime directory (`TERM2_DAEMON_DIR`) is given, so
  a client with a different or no `XDG_RUNTIME_DIR` dials the daemon that owns
  the lock instead of auto-starting one that finds the lock busy.
  - **Trust:** the pointer is read only from a real, owner-only state directory
    and a regular 0600 file owned by this user. It is used only when the
    target's parent is already a real, user-owned 0700 directory and the target
    passes `verifySocketOwnership`; otherwise it is ignored and the client falls
    back to the runtime-directory path. So a pointer never causes a directory to
    be created or chmodded (a daemon started on a pointer-named path would
    otherwise chmod it), and a stale or hostile pointer cannot fail a client.
    Explicit `socketPath`, `TERM2_DAEMON_SOCKET` and `TERM2_DAEMON_DIR` skip the
    pointer and keep their hard failures. Whoever can write the pointer can
    already write the lock.
- **Headless MCP notice.** A headless run over the daemon reads the MCP config
  itself, read only (`announceHeadlessMcpNotices`), and prints the `MCP:` notices
  the daemon's loader sends to its log; `--quiet` suppresses them as in-process.

## D016 — Typed command outcomes ride in the error `details` (2026-11-28)


- **Context:** `session.command` (frozen in D010) returns `{ result }` only for a
  successful command. A failed `WireCommandResult` was thrown as an RPC error, so
  `command_rejected` and `command_interrupted`, which carry a durable receipt, reached the
  TUI as `unavailable`. `nativeResult` then showed "Command … uncertain: unavailable …
  Outcome may be unknown" instead of "Nothing to compact", "No tool call to retry" or
  "Context compaction failed".
- **Choice:** No wire shape changes. For those two codes only, the error keeps its
  mapped code and message and adds `details.commandFailure`, the original failure
  result (code, message, `commandId`, receipt). `createRemoteDirectHost` returns it as
  the command's result when it finds a failure of one of those two codes there; every other
  failure maps as before.
- **Why:** `details` is already optional on every error in v1.1, so a v1.0 or v1.1 client
  that ignores it behaves as before. Changing `session.command` to return failures in `result`
  would have reopened the frozen contract.

- **Evidence note (from the independent review):** E1 (catalog errors surfaced) and E2 (the provider filter reads the daemon's own status) are a coupled pair. Reverting E1 alone regresses `/model <provider>/<model>`, and the e2e fixture passes on `716f6ec23` without either, so the pair has no base-red e2e evidence; each has red proofs only against the branch.
- **Wire note:** `details.commandFailure` rides inside the existing `ClientApiError.details` record (`looseObject`), so a client that ignores `details` sees the same `code` and `message` as before; `session.create`'s configure failure carries it to its creator the same way.

## D017 — Daemon mode is the default; in-process is the escape hatch (Step 14f, 2026-11-28)

- **Context:** after Step 14e every local surface could run over the daemon, opt-in
  through `TERM2_DAEMON_MODE=1`. The parity gaps the opt-in suites had not reached were
  fixed on their own branches first (D012 launch fixes, D013 log
  guard and session lifetime, D014 launch parity, D015 small fixes, D016 typed command outcomes); this entry
  is the switch itself.
- **Choice: the default and the escape hatch.** `daemonModeEnabled()`
  (`src/app/daemon/host-mode/daemon-mode.ts`) is true unless `--in-process`,
  `TERM2_IN_PROCESS=1` or `TERM2_DAEMON_MODE=0` asks for in-process. `--in-process` is a
  global flag (`takeInProcessFlag`) that sets `TERM2_IN_PROCESS=1` for the process, so a
  TUI `/restart` keeps it. `TERM2_DAEMON_MODE=1` restates the default and also sends ACP
  v1 clients to the daemon; it cannot override a fallback the daemon has no way to serve.
  A daemon that cannot be reached fails with the reason and the `--in-process` hint.
- **Choice: automatic in-process fallbacks**, each with a stated reason (printed on stderr by
  headless, the TUI before it takes the screen, `term2 serve` and `term2 acp`, and also logged):

  | Launch fact | Why it stays in-process | Where recorded |
  | --- | --- | --- |
  | SSH (`--ssh`) | the daemon has no SSH execution target | |
  | Configured public hooks (user, or trusted project) | the daemon composes no hook runtime | item 27 |
  | Hook discovery itself failed | **fails closed**: unknown means stay in-process, with the error in the reason, never the daemon where hooks would silently not fire | item 27 |
  | Terminal answers the program-status probe (OSC 7501) | only the launching process owns that terminal | item 27 |
  | Socket path longer than `sun_path`; Windows | no usable daemon socket | |
  | `term2 serve` with a custom issuer or audience | the daemon's gateway listener takes the defaults | item 10 |
  | ACP v1 client (peeked from the first `initialize` frame) | over the daemon v1 loses "Run outside sandbox once" and cannot choose Assisted or Unattended | item 11 |

  `term2 serve` and ACP compose no hooks in-process either, so they need no hook check.
  The public-hook and OSC 7501 rows describe the initial default switch; #497 later moved hooks
  into the daemon and status output into the launching client (see worth-revisiting item 27).
- **Choice: an idle daemon of another term2 version is replaced** by the next client
  (`replaceIdleDaemonOfOtherVersion`: no turn, no background task, no other client). A
  busy one keeps serving and the client says so. Before, an upgrade kept running the old
  daemon's code. This needs `socket.resume()` in `sendSingleRpc`, because the handshake
  leaves the socket paused.
- **Choice: unreadable logs keep their reason, for every client.** A listing skips a corrupt or
  unsupported-version log, so a lookup by id used to answer `not_found`. The daemon now checks the
  file read-only (`unreadableLog`, `logReadFailure`) when a requested id is not listed and answers
  `invalid_request` whose message is the reader's (`<file>:<line>: <reason>`), with
  `details: { sessionId, unreadableLog: { path, reason } }` (informative note in
  `spec/client-api.md` section 4.1; no new code). `session.launch` (TUI, headless, ACP launch),
  the ACP daemon client's session lookup and `app.sessionRoot` (web resume) all use it. The
  headless client no longer reads the log itself. The version notice for a daemon that stays in
  use now says "in use" (an active turn or another attached client), not "busy".
- **Choice: an auto-started daemon exits after ten idle minutes** (owner decision).
  `spawnDetachedDaemon` passes `--idle-exit-ms 600000`; `term2 daemon` started by hand
  has no idle exit unless given the flag. Idle means `daemon.status` shows zero attached
  clients, zero sessions, zero turns and zero background tasks, held for the whole
  duration (a poll in `daemon.ts`, unref'd, reset by any non-idle observation). Then it
  shuts down gracefully through `performShutdown`, which also removes `daemon.json`, the
  socket and the socket-path pointer. A client dialling during that shutdown takes the
  existing draining recovery. It depends on item 12 (D013): idle sessions close when the
  last client leaves, so `activeSessionCount` reaches 0. The next cold start also picks
  up a fresh environment, which bounds items 9 and 26. Covered by
  `tests/cli/host-mode.integration.test.ts` with a one-second window. Worth-revisiting
  item 28 records what to revisit.
- **Not ported from the parked flip branch:** whole-environment forwarding to the daemon
  (D013 forwards what term2 reads, by name, and never the posture variables) and the
  close-on-exit machinery (D013's `closeUnattached` replaces it).
- **CI:** the behavioural lanes run daemon mode, the default. The escape hatch is covered
  by the automatic fallbacks (SSH, hooks and ACP v1 cases keep running in-process), by
  tests that construct in-process applications directly, and by
  `tests/cli/host-mode.integration.test.ts`. A second full run per lane with
  `TERM2_IN_PROCESS=1` would double every lane past the budget. The owner's decision stays:
  the 120 s budget (`scripts/ci-budget.json`); lane timing in daemon mode is
  recorded in the progress ledger, and bringing it under budget is separate work.
  That decision chose two shards; the shard count later became three per tier
  (integration, e2e, provider-black-box) in qduc/term2#494.
- **Why:** the plan's step 0 makes "works like now" the flip criterion. Where the daemon
  cannot yet behave like today, the launch stays in-process automatically rather than
  changing behaviour silently.

## D018 — Accepted/settled acks: correlation by id and read-your-writes by seq, no wire change (2026-11-28)

- **Context:** Daemon flakes came from treating a side effect (the screen, a cleared input box, process exit, the
  optimistic footer) as proof of an event the session had not yet made durable. Client and session are separate
  processes, so those effects drift from the events they stood for.
- **Choice: no wire change.** The log is single-writer with a strictly increasing `seq`, and every command a client
  sends already leaves an accepted fact that carries the id it sent: a `submit`'s `requestId` is the
  `queue_changed` / `queue_submitted` record's `clientRequestId`; a native command's `commandId` (the spec's
  `clientRequestId` for `configure`) is `command_started` / `command_finished` `receipt.request.commandId`. A
  turn's `queue_settled` carries its `turnId`. The client library (`src/host/session-acks.ts`, `connection.acks` on
  every host connection, remote and in-process) folds each batch into local state and offers
  `awaitAccepted(id)` (resolves with the batch's `seq`; rejects on a rejected admission, a rejected or interrupted
  `command_finished`, a refused command result, disconnect or deadline), `awaitSeq(n)` and
  `awaitSettled({ atLeastSeq?, turnId? })` (idle, no active turn, queue at rest; or that turn's `queue_settled`).
  Every wait has a deadline (default 15 s) and ends on disconnect. "Applied" means folded into the connection's
  state, not rendered.
- **Not done:** an additive result field carrying the seq. Correlation by id was possible everywhere it was needed.
  A duplicate admission or a replayed receipt answers an older fact that may predate the connection, so its wait
  can only end by deadline; callers skip the wait for those results.
- **Informative note:** `spec/client-api.md` section 6.2 notes that `session.accepted` facts carry the request ids above.

## D019 — A large frame is not a stalled reader (2026-12-07)

A session snapshot is one frame, and the Host publishes it on attach, at the end of a replay, and after
every submit, command and turn. The Host closed a client when `unsent + this frame > 8 MiB`, while the
frame cap allowed 16 MiB: any frame between the two always disconnected a healthy client. A TUI session
with delegated workers reached a 9.9 MiB snapshot in about half an hour, lost its connection at a turn's
end and could not attach again. Frames over 16 MiB were skipped without an error.

- The buffer cap now counts what is queued beyond the largest frame still being sent. Memory held for a
  client that stops reading stays bounded, and the 10 s drain timeout is unchanged.
- The outbound frame cap is 256 MiB on both ends. Exceeding it closes the connection.
- Splitting snapshots into chunks was considered and not done: the whole snapshot is built and held in
  memory on both ends either way, so chunking would add a protocol feature without removing a cost.
- Compatibility: a client from before this change still refuses frames over 16 MiB and closes. A terminal
  left running across a daemon upgrade, on a session that large, could reconnect and be dropped again and
  again until it is restarted (inferred from its reconnect logic, not reproduced). Before, the frame was
  skipped and the connection stayed up with stale state.
- Slimmed in follow-up: live `task.progress` is now bounded to an 8 KiB tail (`MAX_TASK_PROGRESS_CHARS` in
  `src/protocol/fold/reducer-nested.ts`) and dropped when a task settles (`task_finished`), and
  `publicToolDisplay()` (`src/protocol/public.ts`) omits `output` from command-message `display` entries when
  it duplicates `tool.output` (`ToolCall` already falls back to `tool.detail`).

