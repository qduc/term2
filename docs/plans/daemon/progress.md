# Singleton Daemon Progress Ledger

Tracks every step of [the singleton daemon plan](README.md), its status, key artifacts, and merge commits on `main`.

| Step | Description | Status | Artifacts / Notes | Merge Commit |
| --- | --- | --- | --- | --- |
| 0 | Goals, non-goals, threat model, "works like now" | Done | `criteria-and-threat-model.md` | `65db33e` |
| 1 | Shape (4 parts, 2 contracts) | Done | `README.md` | `65db33e` |
| 2 | Start small (session-list stream first) | Done | Implemented in Step 13 | `3c37277` |
| 3 | RFC-style spec governs Client API | Done | `spec/client-api.md` (v1.0 Frozen) | `3c37277` |
| 4 | MCP/LSP spec format + TypeScript schema + JSON Schema | Done | `src/protocol/client-api/`, `spec/client-api.schema.json` (D006) | `3c37277` |
| 5 | Design-then-review rounds & freeze rule | Done | Round 1 (2 reviewers, 21 blockers fixed) + Round 2/2b PASS | `3c37277` |
| 6 | Fix comparison criteria before Step 7 | Done | `criteria-and-threat-model.md` | `65db33e` |
| 7 | Ownership boundaries (Branch A code-blind vs Branch B code-derived) | Done | `step7-ownership-comparison.md` | `65db33e` |
| 8 | Scenario validation against chosen boundaries | Done | `step8-scenarios.md` (10/10 scenarios pass) | `65db33e` |
| 9 | Client API inventory (names & directions only) | Done | `step9-client-api-inventory.md` | `65db33e` |
| 10 | Draft RFC spec + conformance suite + review rounds | Done | `spec/*.md`, `tests/host/client-api-conformance.integration.test.ts` | `3c37277` |
| 11 | Sub-module zoom-ins (Host full, Web client, Runtime shallow) | Done | `zoom/host-and-runtime.md`, `zoom/web-client.md` | `3c37277` |
| 13 | Prototype session-list stream (web sidebar) & feed back into review | Done | `SessionIndex`, `GET /sessions/events`, BFF + web sidebar live push (17/17 browser flows pass) | `3c37277` |
| 12 | Recheck draft spec & freeze Client API v1.0 | Done | Frozen 2026-11-27 (D008) | `3c37277` |
| 14a | Daemon core (Unix socket + lifecycle + headless policy + sandbox lease fix) | Done | `DaemonUnixServer`, `DaemonRpc`, `GlobalMutationCoordinator`, `startTerm2Daemon`, `connectOrStartDaemon`, `term2 daemon [start\|status\|stop]`, D003 session-owned headless approvals, scoped sandbox leases | `bf0ef68` |
| 14b | Remote `DirectConnection` over Unix socket | Done | `UnixRpcClient`, `createRemoteDirectHost`, `connectRemoteDirectHost`, `remote-direct-host.integration.test.ts` | `7a2c636c0` |
| 14c | Headless client over daemon | Done | Opt-in `TERM2_DAEMON_MODE=1` in `launch-headless.ts` + built-CLI headless-over-daemon integration test | `7a2c636c0` |
| 14d | TUI zoom-in + TUI client over daemon | Done | `TuiBackend`, `daemon-tui-backend.ts`, `DaemonTuiSettingsStore`, `daemon-tui-providers.ts`, `daemon-tui.e2e.test.ts` (independent verifier: `accept`) | `54fb732` |
| 14e (Part 1) | `term2 serve` & web UI over daemon (`daemon.serve.start`/`stop`, `local_leases`) | Done | `DaemonServeLeaseManager`, `launchServeOverDaemon`, unified D007 store/`SessionIndex`/`GlobalMutationCoordinator`, `daemon-serve-lease.integration.test.ts`, 35/35 Playwright browser flows under `TERM2_DAEMON_MODE=1` (independent verifier: `accept` on `9b3772a`) | `93be5b603` |
| 14e (Part 2) | Control socket, Discord, and ACP over daemon (`session.control.*`, `session.acp.set_mcp`) | Done | `control-lease.ts`, `control-bridge.ts`, `daemon-acp.ts`, `launch-acp-daemon.ts`, `DaemonLaunchPolicies`; daemon TUI e2e control case, `tests/clients/acp/daemon.integration.test.ts` (D011; independent verifiers: `accept`) | `422b48691` |
| 14f | Default flip to daemon mode + in-process escape hatch + full verification | Done | Merged in `3097545a0` (qduc/term2#489; D017 on top of D013-D016) with every CI lane under the 120 s budget at the unchanged shard counts. The [first flip attempt](../../lessons/2026-11-28-daemon-step14e-orchestration.md) found daemon-only suite failures. | `3097545a0` |

### Step 14d workspace and discovery

The Unix catalog's local workspace IDs work for creation across daemon
restarts. Skills and file reads accept session or workspace scope and reject
malformed scope instead of using the daemon's working directory. These are
implementations of existing v1.0 operations.

The independent verifier reproduced create-by-alias failure on `7a2c636c0`.
It also found that malformed skill requests had silently defaulted to the
daemon's working directory. The corrected candidate passed independent Unix
socket checks for the restart, scoped discovery, and malformed requests, and
the three daemon and Client API integration suites.

### Step 14d attachment seam, capability enforcement, and v1.0 runtime operations

- Repaired `RemoteDirectHost` attachment/replay seam (`remote-direct-attachment.ts`,
  `daemon-streams.ts`, `DirectEventQueue.finish()`): `cut()` now pairs the
  folded snapshot with its exact batch ordinal, empty-event accepted facts
  advance `seq`, state-sync snapshots stay non-transient under slow-consumer
  backpressure, and `DirectReplayConnection.replay.toSeq` is `number | null`.
- Enforced connection-scoped negotiated capabilities and matching stream-close
  methods in `DaemonUnixServer` (`requiredClientApiCapability`).
- Wired daemon-owned per-workspace MCP (`daemon-mcp.ts`), `quota.get`,
  `set_goal` (host-attached with strict validation and `expectedGeneration`
  CAS), server-resolved `skill` on `submit`/`preview`, settings fanout on
  provider/credential/OAuth commits, and `SettingsService.settingsDir`
  forwarding in `createSessionSettings` (PR #472).

### Step 14d Client API v1.1 freeze (D010)

- Reopened, independently reviewed across Security (Lens 1) and Protocol/Conformance
  (Lens 2) through two rounds (both returned PASS), and froze Client API `1.1`
  on the Unix binding while keeping HTTP+SSE pinned to `1.0` (`CLIENT_API_HTTP_VERSION`).
- Implemented version-gated v1.1 schemas, generated `client-api.schema.json`,
  `session.launch`, `session.list { cwd }` + `messageCount` + scoped cursors,
  `session.handoff { model }`, scoped TUI `settings.get`/`subscribe`/`update`
  (redacting `SENSITIVE_SETTING_KEYS` and URL userinfo/query/hash, non-resurrecting
  live inspection, unified durable `SettingsService`, `requestId` idempotency,
  and live `settings.changed` fanout), per-provider `models.list`, `providers.upsert`
  key/baseUrl retention, and `local_leases` gating (unadvertised until Step 14e).
- Verified with `daemon-unix-conformance.integration.test.ts` and all 4 host
  conformance integration suites (13/13 passed) plus all repository quality gates.

### Step 14d TUI client over daemon

- Introduced explicit app-layer `TuiBackend` seam (`src/app/lib/tui-backend.ts`)
  and Client API v1.1 Unix daemon backend (`src/app/daemon/daemon-tui-backend.ts`,
  `daemon-tui-settings-store.ts`, `daemon-tui-providers.ts`), keeping
  `launch-tui.tsx` under 500 lines and `TuiSession` within its existing ceiling.
- Wired opt-in `TERM2_DAEMON_MODE=1` interactive TUI launch (respecting
  `TERM2_IN_PROCESS=1`), headless v1.1 `session.launch` overrides, flushed/refreshed
  scoped settings & provider projections (normalizing wire `credential.configured` /
  `active` / `disabled`), server-resolved workspace `/skills`, `/mcp`, `/goal`,
  `/resume`, `/model`, client-only `/restart`, retryable reconnect on daemon restart,
  and terminal non-reconnecting close on explicit `session.close` / `workspace_revoked`.
- Added built-CLI e2e suite `tests/cli/daemon-tui.e2e.test.ts` (zero fixed sleeps).
  Independent verifier caught 4 defects on `19002d1` (`WireGoal.text` mapping,
  terminal `session.close` reconnect, OAuth `isInUse`, parallel `/resume` picker
  readiness); all 4 were fixed and independently verified `accept` on `ec3b19d32`.

### Step 14e Part 1 (`term2 serve` & web UI over daemon)

- Implemented connection-scoped `daemon.serve.start` / `daemon.serve.stop` local leases
  (`src/app/daemon/leases/{serve-lease,serve-lease-helpers,launch-serve-daemon}.ts`,
  `src/host/daemon/{daemon-rpc-v11,daemon-rpc,daemon-streams,daemon-unix}.ts`),
  advertising `local_leases` on Unix v1.1+ only (gated off on Unix v1.0 and HTTP+SSE `1.0`).
- Composed HTTP+SSE listeners directly over the daemon's ONE `DirectApplication`, ONE
  conversation store (D007), ONE `GlobalMutationCoordinator`, and ONE `SessionIndex`,
  with connection-scoped `serve.pairing_otp` delivery, race-free EOF mid-start teardown,
  Symbol-tagged per-lease `SessionIndex` subscriber isolation, ALS-only `activeLease()`,
  shared `findMatchingLocalGrant` ordering (preferring explicit directory grants over static
  `host`), and live session posture enforcement (`enforceLivePosture`) preventing read-only
  or sandboxed web leases from executing writes on wider live local or resumed bound sessions.
- Routed opt-in `TERM2_DAEMON_MODE=1` `term2 serve` and `term2-web` (`scripts/start-web.mjs`)
  through `launchServeOverDaemon` (recording custom `--issuer`/`--audience` in-process fallback
  in `worth-revisiting.md`).
- Verified with `daemon-serve-lease.integration.test.ts`, `daemon-unix-conformance.integration.test.ts`,
  `tests/host/gateway/*` (both default and `TERM2_DAEMON_MODE=1`, 27/27 passed), and
  `TERM2_DAEMON_MODE=1 pnpm test:web-browser` (35/35 Playwright Chromium flows passed).
  Independent verifier caught 5 defects on `a5233ba` and 1 bound-session posture gap on `48ffd16`;
  all were fixed, covered by regression tests, and independently verified **`accept`** on `9b3772a`.

### Step 14e Part 2 (control socket, Discord, ACP over daemon)

- Two parts built in parallel worktrees and combined: control socket and Discord
  (`src/app/daemon/leases/control-{lease,bridge}.ts`) and ACP
  (`src/app/acp/{daemon-acp,launch-acp-daemon,acp-common}.ts`). Design in D011.
- A first version of both was built on a duplicate Part 1 (closed PR #476) and
  ported onto #475's layout; only the ported versions were verified.
- Evidence:
  - Control: one built-CLI journey in `tests/cli/daemon-tui.e2e.test.ts` (daemon
    pid owns the socket, in-process location and modes, `term2 control submit`
    reaches the session, `/clear` moves it, a killed TUI releases it, `/restart`
    keeps the same socket) plus a conformance case (terminal-only `bind`,
    non-holder refusals, move plus pause). Eight mutations of the fix in the CLI
    bundle each fail a check.
  - ACP: `tests/clients/acp/daemon.integration.test.ts` drives two ACP processes
    and an observer: daemon-owned MCP child processes, client-only environment,
    holder refusals, Ask reset for a new holder, foreign close reopening in Ask
    with the sandbox on, the web config route refusing Unattended, and an
    unchanged `settings.json`. Eighteen bundle mutations each fail it.
- Independent verification: control was accepted on `960da4159`, and its
  follow-ups (terminal-only binds, per-lease serialization) on `003eab871`. ACP
  was rejected twice before acceptance on `1cb7bc80a`:
  - round 1: MCP processes outliving their owner after a clear, approval mode
    inherited on resume, and a config write after a foreign close persisting to
    `settings.json`;
  - round 2: the web session-config route bypassing the per-RPC guards, which
    moved the ACP rule into the session runtime.
- Debugging trap: the subagents first shared one scratchpad folder, and one
  overwrote another's backup of `dist/src/app/cli.bundle.cjs` mid red-proof. Keep
  bundle backups in a per-agent folder and confirm restores with `cmp`.


### Step 14f prerequisite: launch parity (D014)

- Branch `claude/daemon-launch-parity` (base `716f6ec23`): headless posture,
  daemon environment, settings file, and the duplicate cold-start spawn.
- Evidence, all under isolated HOME/XDG/TMPDIR (private mount namespace):
  - `tests/host/daemon-local-launch.integration.test.ts`: posture rows,
    Codex environment, settings file and one-daemon cases fail on the base over the
    daemon and pass in-process; each fix reverted alone in
    `dist/src/app/cli.bundle.cjs` fails only its own case(s).
  - Under `TERM2_DAEMON_MODE=1`, the six named e2e files went from 22 failures
    (of 69) to 3, and fourteen provider files (tool retries, run-code, Bare file
    tools, OpenRouter, Codex Responses, resilience, Grok client) from 79 (of 143)
    to 0 once `NODE_USE_ENV_PROXY` was forwarded too.
- Still failing only in daemon mode: the two `/usage` e2e cases, the quiet-profile
  MCP notice case (item 20), and `grok-http.native-error` in
  `provider-session-grok.blackbox.ts` (a partial reply stays on screen after the
  native error; it timed out before it got that far on the base).
- Debugging trap: suites that share one bind-mounted `/tmp` across runs leave
  state in the runner's HOME; `cli.e2e`'s skin cases then fail differently from a
  fresh run. Give each comparison run its own `/tmp`.

### Step 14f: the flip (D017)

Default mode, isolated HOME/XDG/TMPDIR, `scripts/run-ci-lane.mjs` with `--shard=i/2` (3 workers), a
host shared with other test runs. Revision: the flip branch before the merge of `origin/main` #484 (a
content-identical merge). Wall time is the whole command (it includes the build); vitest duration is
the figure the CI budget reads.

| Lane shard | Wall | Vitest duration | Files | Result |
| --- | --- | --- | --- | --- |
| e2e 1/2 | 123 s | 114 s | 25 | 9 failed, 96 passed |
| e2e 2/2 | 201 s | 189 s | 25 | 7 failed, 140 passed |
| provider-black-box 1/2 | 158 s | 147 s | 39 | all passed |
| provider-black-box 2/2 | 152 s | 135 s | 39 | 2 failed |

Over the 120 s budget: e2e 2/2 and both provider shards. Slowest files (summed test time): e2e
`approval-mode` 104 s, `cancel-resume` 88 s, `slash-commands` 88 s, `unattended-tui` 66 s,
`restart-native` 51 s; provider `provider-session-resilience` 45 s, `provider-session-responses-failures`
45 s, `conversation-loop` 44 s, `effort-change` 40 s.

Failures: 7 `cli.e2e` skin cases are an artefact of the isolation (those tests read settings under
`resolveSettingsDirectory({ homeDir })` and ignore `XDG_STATE_HOME`); the rest were not triaged here. The
lane timings and failures are to be read as a first measurement, not a verdict on the flip.


Triage rerun of the failing e2e files (default vs `TERM2_IN_PROCESS=1`, same isolation): daemon-only are
`resume-picker` ("a failed resume leaves the composer usable at 160 columns", "restores a synthetic saved
Codex configuration at 160 columns"), `slash-commands` (`/model` picker) and `unattended-tui`
(`/auto-approve` refusal). `first-run-setup` (two Ollama cases) fails in both modes, so it is not the flip.
`tool-output` passed on rerun (load). The other lane failures (`approval-mode` root unsandboxed review,
`cancel-resume`, `restart-native`, and two provider cases in `conversation-loop` and `provider-cli`) were not
rerun.

Root causes of the daemon-only failures (default vs `TERM2_IN_PROCESS=1`, same isolation):

- `resume-picker` (both cases): the daemon's session index learned dormant sessions at startup and from
  lifecycle events only, so a project `session.list` (the resume picker) showed the model of the last event the
  daemon saw, not the log's current configuration. A cwd-scoped `session.list` now refreshes the dormant records
  first (`src/host/daemon/session-index.ts`). Both cases pass.
- `slash-commands` `/model` picker: two causes. The daemon's projection-backed settings store announced every
  snapshot to its listeners without a key, and the menu settings wrapper dropped the key it was given; the model
  picker answers a keyless change by clearing its provider catalogs, so every favorite or nickname write (which
  the daemon echoes back) reloaded the list and reset the selection to the current model. Both now carry the
  changed key (`daemon-tui-settings-store.ts`, `launch-tui-menus.ts`). The test passes.
- `cancel-resume` "continuation hint after resuming an interrupted turn": the test took its daemon branch only
  under `TERM2_DAEMON_MODE === '1'`; the flip made daemon mode the default, so it ran the in-process sequence
  against a daemon that keeps a killed client's turn running (D013). The condition is now "not in-process". No
  product change.
- `approval-mode`, `restart-native` and the `provider-cli` headless resume pass in both modes at `bb88054b3`
  (the earlier failures were fixed by D014/D015 or were load).
- `unattended-tui` `/auto-approve` refusal: the menu controller now holds keys typed while a menu intent is in
  flight and replays them after the result (`menu-controller.ts`). Passes in both modes (worth-revisiting item 29).
- `conversation-loop` steering across two approvals: the test's composer-clear waits did not prove the steer was
  admitted; it now waits for the queued-steer row after each steer (`conversation-loop.blackbox.ts`). No product
  change (item 30).
- `restart-native` "reloads real native command code" (timed out waiting for PTY child state in daemon mode under
  3-worker load, 3 of 3 runs; in-process passed 2 of 2): after `/clear` the test typed `/restart` as soon as the new
  log file appeared. Over the daemon the replacement session is published after `/clear`'s send settled, so for a
  moment the old keyed session component was released (composer active, idle flag published) while still mounted.
  The `/restart` and its Enter went to the component that was about to unmount, and the new session never saw
  them (the screen showed "Still sending the previous message" or an unsent `/restart`). Product: `session.tsx`
  keeps the component busy once `/clear` has attached its replacement, so the old composer never looks ready.
  Test: it now waits for the replacement session's opening line before typing. Note the idle file flickers while
  a slash command is typed (the slash menu briefly owns input), so an idle generation read before Enter cannot
  prove `/clear` finished.
- `restart-work`: `ENOENT owned-child.pid`. A background task reporting `running` only means the shell started; the
  node child writes the pid file after booting, which can lag under load. The test polls for the pid file.
- `cli.e2e` skin cases (`'bare'`/`'lite'`, empty output in daemon mode): not test isolation. The idle file is
  written when the composer mounts, before Ink flushes that frame to the PTY, so `getVisibleOutput()` read right
  after the idle wait can be empty. The test now polls for the header (`mock-alpha`) first.
- `task-menu-row-wrap` and `tool-output` did not reproduce in 15 loaded daemon runs each at 3 workers (after the
  fixes above: 10 of 10; `tool-output` failed once, in a run before them: "reasoning follows display mode",
  `tok/s` absent while the turn still showed "Waiting for model", a load-sensitive wait). Open: `restart-native`
  "retains a real native paused text admission" failed once in about 20 loaded daemon runs: `/restart` typed
  right after "Queue paused" is drawn timed out waiting for the composer acknowledgement; the paused prompt's
  `useInput` mounts after its frame is visible and there is no harness readiness signal for it. Not fixed.

- Fixed: a headless run over the daemon could exit before its session log held `queue_settled`
  ("codex-websocket.incomplete-stream fails without fabricated completion" failed once in 5 daemon runs at
  `queue_settled` missing while the failed turn fact was present). Cause (from the code): the session appends
  `queue_settled` in `drain` after the turn's `turn_ended` is yielded, and the headless client returned on
  `turn_ended` and closed; over the daemon the client process then exits while the daemon is still writing, and a
  reader sees the log in between. In-process `application.close()` waits for the same drain, so it never shows.
  Fix: `runDirectHeadless` (`src/clients/headless/direct.ts`) tracks the `queue_changed` `queue_settled` event for
  the turn and, on every end after a turn ended (success, failed, cancelled/Ctrl+C, interrupted, blocked), waits for
  it before returning, bounded to 2 s so a faulted or closing session (which never settles) still exits promptly
  with the same exit code and stderr (stderr is written before the wait).

Step 14f, short-directory run (after `41a87ce5b` made the black-box worlds really run over the daemon):

- `conversation-time-gap-rollover` / `-native-rollover` ("invalid baseline", "missing receipt", "invalid receipt"; a
  time-gap notice on request 4, which cases failed varied per run; in-process passed). Not the D013 idle close
  (traced: the session did close and reopen from disk at the resume) and not the dormant record refresh as such.
  Cause: `readDirectLogLineage` cached a parsed lineage with file stamps taken AFTER reading the segments. The
  daemon re-reads a closed session's lineage (listing and index refresh) at the moment the client has gone and the
  test edits the predecessor log; an edit landing between the read and the stamp left stale content (the receipt just
  deleted) under the new stamp, and the resume reused it (the notice named the first human's receipt as the previous
  one). In-process nothing re-reads the lineage in that window. Fix: stamps come from the stat taken before the read
  (`readFactLinesStamped` records `stamp`; `rolling-log.ts` caches it), so a change during or after a read never
  matches. Evidence: before the fix 3 of 6 daemon runs failed one of the cases; after it, 0 assertion failures in
  more than 30 daemon runs.
- Fixed: the `rollover` case (legacy/invalid baseline) timed out about 1 in 10 daemon runs at 3 workers in `send()`
  waiting for an idle generation (`got 5`) while the screen showed the finished reply and an idle composer. Cause:
  `useHarnessInput` published a generation only on a rendered busy-to-idle edge. The Discord-driven turn never sets
  the composer's local busy flag, so only `activeTurnId` marks it, and over the daemon `turn_started` and
  `turn_ended` can arrive in one burst that React batches into a single render. Trace (temporary logging of wire
  `activeTurnId` transitions and of each effect run, in the failing run): `turn_started` and `turn_ended` at the same
  millisecond for turn-7, no render between them and none after, while every earlier turn showed
  render idle=false then idle=true. Per process, idle edges = turn ends + 1 in every passing process and = turn ends
  in the failing one. Fix: `useClient` counts turns seen ending event by event (`turnsSettled`) and
  `useHarnessInput` also publishes when that count advanced and the rendered composer is idle now, so every
  completed turn yields a new generation. Idle is still published only when `active && !processing`, never during a
  turn or with the composer disabled. Evidence: 12 of 12 daemon runs of both time-gap files at 3 workers pass (3
  of 3 failing runs reproduced the timeout within 3 runs before); in-process passes; `cancel-resume` and
  `slash-commands` e2e pass in both modes.
- Grok `native-error` / `incomplete-stream` `PARTIAL`: not a daemon-only partial. Both modes draw `PARTIAL` (the
  turn's `-partial` message, kept in the timeline as "Stopped" before the error, `clients/tui/projection.ts`). In
  process the error banner paints about 150 to 200 ms before it (measured: error at ~100 ms, `PARTIAL` at
  ~290 ms); over the daemon they paint in the same frame, so a read at the first sight of the error text sees it.
  The test's `not.toContain('PARTIAL')` passed in-process only through that ordering. Resolved (the owner left the
  choice open; the product's keep-the-partial design stands): the check now waits for the settled screen and requires
  the last drawn `PARTIAL` to be followed by `Stopped` and then the error, so a partial never reads as a finished
  answer. Daemon 5/5 runs alongside the resilience file, in-process 1/1.

### Step 14f: ordering audit (jitter)

Branch `claude/daemon-latency-injection` (from `claude/daemon-step14f` 083cfa3c5). New test-only mode
`TERM2_TEST_DAEMON_JITTER_MS=<max>` (+ optional `TERM2_TEST_DAEMON_JITTER_SEED`) delays every Unix-transport frame
0..max ms in both directions, FIFO per connection (`src/host/daemon/unix-jitter.ts`; documented in
`.agents/skills/testing/SKILL.md` and `transport-unix.md` §4.4). Active only under `NODE_ENV=test` or
`TERM2_TEST_MODE=true`. The e2e child-env allowlist (`tests/helpers/terminal-e2e.ts` `CHILD_ENV_KEYS`) had to learn the
two keys: without it the daemon never saw them and the first "jitter" run was a no-op.

Runs: built CLI, daemon mode, `run-ci-lane.mjs`, 3 workers, one lane at a time, seed 1, ONE run per
(lane, jitter) cell. Raw logs were in a scratch dir and are not committed.

| Run | e2e 1/2 | e2e 2/2 | provider-black-box |
| --- | --- | --- | --- |
| baseline (no jitter) | 138 pass, 1 skip | 115 pass | 453 pass, 5 skip |
| 30 ms (after flush fix) | 138 pass, 1 skip | 115 pass | 452 pass, 1 fail |
| 80 ms | 136 pass, 2 fail | 113 pass, 2 fail | 451 pass, 2 fail |

Injection artifacts found and fixed while building the mode (not product findings): held frames were dropped when the
daemon `close()` destroyed a socket or the process exited, so `daemon stop` failed with "Daemon closed socket during
daemon.shutdown" (daemon-tui.e2e) and one headless provider run saw "Daemon Unix socket closed"
(provider-ordinary-safety, 30 ms, seen once before the fix, not after). A real socket delivers bytes already written;
the mode now flushes held frames on close and on process exit.

Classification evidence is from reading the failing assertion plus the failure output; none of these was reduced to a
minimal repro and none was re-run to confirm determinism (45-minute box). "Unconfirmed" means exactly that.

| File | Case | Jitter | Symptom | Class | Suspected cause |
| --- | --- | --- | --- | --- | --- |
| `src/app/launch-tui.tsx` (hit by `tests/cli/approval-mode.e2e.test.ts:461`) | "handles root unsandboxed review (mode='auto' sandbox=true risk='low' denial=true)" | 80 | `notifier.approvalNeeded` logged although a person denied during the review | (a) product, confirmed; **resolved** | `onLiveEvent` assumes `interaction_opened` and `interaction_resolved` arrive "in the same delivery burst" and debounces with `setTimeout(0)`; over the socket they can land in different deliveries, so the notice fires for a request already closed. The fix is to key on state (is the request still open when a person is actually needed), not on arrival coincidence. Resolved: `launch-tui.tsx` no longer debounces. It records the requestIds this client answered (a proxy over `connection.send` for `answer`) and skips the notice for a request it answered before the open arrived; the answer always precedes the open it causes, so no timer or arrival order is involved. An answer from a second attached client is not visible and still notifies. 5 seeds at 80 ms, no jitter and in-process pass; full `approval-mode` passes in both modes. |
| `scripts/provider-black-box/conversation-loop.blackbox.ts` | "edits and retracts pending steering while one turn crosses two manual approvals..." | 30 and 80 | `waitForComposerValue` times out after 40 s at revision 22, value `""`; screen shows `EDITED_STEER` already queued | (b) test, likely | Waits on the composer-file revision/value as proof of an edit or dequeue round trip. The file proves the local composer changed, not that the daemon applied the steer edit. Only reproducible failure across both jitter levels, so the best next target. Needs a repro to confirm which `waitForComposerValue` call is stuck. |
| `tests/cli/cancel-resume.e2e.test.ts` | "cancel editing drops queued steers and keeps follow-ups paused" | 80 | `❯ UNIQUE-SECOND-STEER` never selected: Up pressed before the second steer was listed | (b) test, confirmed by the sibling fix | `waitForHarnessComposerValue(idlePath, '')` after `send('UNIQUE-SECOND-STEER')`. The composer clears on Enter before the daemon admits the steer (the same trap `conversation-loop.blackbox.ts` `submitSteer` documents and fixes by waiting for the queued-steer panel). Wait for the panel entry instead. |
| `scripts/provider-black-box/goal-changed.blackbox.ts` | "does not credit a goal check to a replacement goal" | 80 | `waitForState` times out at 40 s; `/goal set Replacement goal ...` still sitting in the composer, turn "Waiting for model" | (b) test, unconfirmed | `child.waitForState(() => requests.length === 1)` (fixture server saw a request) stands in for "the TUI has this turn live", then the slash command is submitted mid-turn. Server-side request count is a side effect, not proof the client received `session.live`/turn state. |
| `tests/cli/slash-commands.e2e.test.ts` | "/model picker filters, toggles favorites, selects a model and clears the composer" | 80 | after Ctrl+F the expected unstarred `❯ mock-alpha — aka "luna"` never appears; row shows the star | (b) test or (a) product, unconfirmed | The favorite toggle goes through a settings round trip. Either `step()` keys on screen text while an earlier toggle's `settings.changed` is still in flight, or the picker toggles from stale favorites. Needs a repro and a look at where the picker reads favorites. |
| `tests/cli/daemon-tui.e2e.test.ts:630` | "supports /settings persistence, /model persistence, /mcp status, /resume switching..." | 80 | TUI exits 254 instead of 0 after the repeated Ctrl+C loop | (b) test, unconfirmed | The loop writes Ctrl+C every 80 ms until exit, so how many land, and whether the `session.closed` frame precedes the exit, varies with delivery timing. Exit code 254 is not yet traced to its source. |
| `tests/cli/daemon-tui.e2e.test.ts` | "supports /settings persistence, /model persistence, /mcp status, /resume switching, ..." | 80 (seeds 5 and 10 of 1-10) | final "Ctrl+C every 80 ms until exit" loop ends with exit code 254, not 0 | (a) product, **resolved** | The second Ctrl+C unmounts the TUI and the run tears down over the daemon (`bridge.close`, `backend.close`), which takes longer than 80 ms with jitter. Raw mode is off by then, so the next `\x03` is a real SIGINT; the run-level handler was already removed, so the default action killed the process by signal and replaced the settled code (the "^C" echo after the usage report shows it). `exit-after-drain.ts` already promises that a signal never overrides the result; the interactive teardown lacked the same. Fix: `holdSigintDuringTeardown()` swallows SIGINT from the end of the TUI until teardown completes (daemon, in-process, and the in-process MCP/target close); the test is unchanged. 5 seeds (5, 10, 1, 2, 3) at 80 ms and no jitter pass in daemon mode; the case is daemon-only (its own harness dials a daemon), so in-process does not apply. |
| `tests/cli/approval-mode.e2e.test.ts` | six "handles root unsandboxed review (... denial=false)" cases (e.g. mode='off' risk='low') | 80, seed 3 only (seeds 1, 2 pass; found after the fix above while running the full file) | `notifier.approvalNeeded check` never logged for a request a person did wait for ("expected false to be true", 31 s each) | (a) product, **resolved** | The recorded hypothesis (an attach snapshot already covering the open, so no live edge) was **not** what failed. A temporary trace of kind, seq and `wire.seq` at the daemon stream and at `use-client.ts` for seed 3 showed every approval `interaction_opened` arriving as a live event (`seq > wire.seq`, `live=true`); none came inside a snapshot. The six cases failed earlier, at `approval-mode.e2e.test.ts:429`, waiting for the `${idlePath}.approval-review` signal, never at the notifier assertion. That signal was edge-triggered on *rendered* state: `ApprovalHost` published it when a request left the rendered `reviewing` list, but under jitter the review's `started`, its end and the open arrive in one burst, React batches them, and the reviewing prompt is never drawn, so no edge existed. Same class as the idle-generation fix (`turnsSettled`): follow folded state, not renders. Fixes: (1) the review-settled signal now comes from `createReviewSettledObserver()` fed every state `useClient` folds (`harness-input.ts`, `session.tsx`); (2) the approval notice is level-triggered as asked (`approval-notices.ts` `onState`, driven by `onSnapshot`): once per requestId for any open approval in the folded state, live or snapshot, minus requests this client answered, silent on re-render or re-attach. The edge-only gap (a snapshot swallowing the open) is real in principle, not observed here. `onLiveEvent` still drives turn-complete only: a completed turn is an event, not a state, and its notice has no state to key on; questions never notify. Full `approval-mode` passes at 80 ms seeds 1-5, with no jitter, and in-process; `unattended-approval` and `unattended-tui` pass in both modes. |

No case was classified (c): no failure showed a deadline expiring on a path that was progressing. The 40 s waits in the
(b) cases expired on state that never arrives, not on slow arrival. Not seen at 30 ms in e2e at all, so the 30 ms
runs surfaced only `conversation-loop`.

#### Resolution round (branch `claude/daemon-settled-acks`, built CLI, daemon mode, 3 workers)

Resolved, with the cause and the evidence. "Pass" counts are per run of the named files together unless stated.

- **Open risk, headless `queue_settled` loss: not reproduced.** `provider-session-resilience` plus `conversation-loop`
  at 3 workers: 8 of 8 runs passed without jitter; at 30 ms (seeds 101-105) the resilience file passed 5 of 5 (its 34
  tests, every run), the only failures being the `conversation-loop` case below. No change to `awaitSettled` or the
  `lastTurnId` choice: `awaitSettled({ turnId })` is `awaitAccepted('queue_settled:<turnId>')`, keyed by the turn's own
  id, and the remembered outcome is per id, so it cannot settle on another turn's fact. The 2 s cap never expired.
- **`conversation-loop` "edits and retracts pending steering": resolved (product ordering + test wait).** The edit's
  accepted batch (`queue_edited`) reaches the TUI before the answer to the `queue_edit` command. `submitQueueEdit`
  restores the draft it set aside (`cancelQueueEdit`) only when that answer arrives, replacing any text typed in
  between. The scenario waited for the batch's seq, typed `RETRACTED_STEER`, and the restore wiped it (composer revision
  23 held the text for under one 20 ms poll, revision 24 was `""`). The TUI now counts a finished edit with its
  acknowledged commands (`noteQueueEditApplied`, `src/clients/tui/commands.ts`), and `submitEdit` waits for that count
  after the seq. That guard only made the harness wait; the product still lost text typed inside the window.
  **Product fix:** `submitQueueEdit` now reads the composer when the answer arrives (after the microtask in which Enter's
  clear lands) and `cancelQueueEdit(typed)` merges anything typed since Enter into the restored draft at the draft's
  cursor, as if the draft had come back the instant the edit applied. Chosen over restoring on the batch (the batch
  carries no request id, and a `too_late` answer must keep the edit's own text, so the answer is the only
  authoritative end of the edit) and over a keystroke hold (it would delay typing for a round trip, and a held key is
  a second owner of the composer). The merge keeps the composer the single owner of the text; in-process the composer
  is empty at that point, so the path is unchanged. Not covered: an image pasted inside the window is still replaced by
  the draft's images. An extended scenario typed `Z` right after the edit's seq, without waiting for the ack: on the pre-fix build
  it failed at 80 ms (seeds 201, 202; seed 200 passed) because the restore wiped `Z`; with the fix `Z` is in the composer
  once the ack lands. **Open:** in that extended run (seeds 201, 202), keys typed after the restore never reached the
  editor (no `onChange`), cause not found, so the extension is not committed; whether a key typed inside the window
  leaves the composer deaf is not yet known to pre-date this change.
- **`cancel-resume` "cancel editing drops queued steers": resolved (test).** `send()` waited for an empty composer,
  which Enter produces before admission. It now waits for the Nth acknowledged command (`readHarnessAcked`), also for
  the Alt+Enter follow-up (which replaces the 500 ms sleep). Seeds 300-304 at 80 ms: 5 of 5 (with `slash-commands`,
  36 tests each run).
- **`goal-changed` "does not credit a goal check to a replacement goal": resolved (test).** The scenario waited for
  the fixture to see the request, then typed `/goal set` while the TUI had not yet applied the ack of the message that
  started the turn, and the draft stayed in the composer. It now waits for that message's ack. `/goal set` is an RPC
  with no accepted batch of its own (its text prints when the RPC answers), so there is nothing else to count. Seeds
  400-404 at 80 ms: 5 of 5.
- **`slash-commands` "/model picker ... toggles favorites": resolved (product bug).** `DaemonTuiSettingsStore` applies a
  write locally at once, serialises the writes, and applied every snapshot wholesale: the answer to write N and its
  `settings.changed` echo replaced the local value written by N+1 until N+1's own answer arrived, and a toggle read in
  that window started from stale favorites (a star came back; a later toggle wrote the wrong list). Keys with an
  unanswered local write now keep their local value (`ScopeState.inFlight`, released just before the answer is applied).
  Evidence: the same test against the pre-fix build (`dist.bak`) at 80 ms failed 3 of 3 (two at the reported
  `❯ mock-alpha — aka "luna"` step, one earlier at `❯   mock-beta`); the fixed build passed 5 of 5 on the same seeds.
- **`slash-commands` "/model picker" at `❯   mock-beta` (CI, f3cf00577): resolved (product bug, not daemon-specific).**
  `useModelSelection`'s results-change effect re-applied the selection index captured at render. Reopening `/model`
  reloads the catalog, so the effect runs; a Down pressed between that render and the effect queued `+1`, and the
  effect's stale index then undid it. The effect now resolves inside the state updater, against the latest queued
  index. Evidence: under CPU load (busy loops plus 4-5 concurrent copies, jitter 30/90/150 ms) the CI failure
  reproduced 4 of 150 before and 0 of 120 after. A separate startup leak of a DA1 reply (`[?62;22c`) into the
  composer appeared under that load (7 of 120) and is not investigated.
- Without jitter, daemon and `TERM2_IN_PROCESS=1`: the four scenarios passed once each in both modes.
- **Baseline sweep (task 3), one run per file at 80 ms, seed 500/600:** 19 of the 21 files with `inferred-absence`
  baseline hits passed (the two provider files, and 15 of the 17 e2e files in one 3-worker run). Two failed.
  - `tool-output` (3 cases, then 1 more in a solo run at seed 700): **resolved (test margin, class c).** The live
    streaming rate is computed only when a delta renders and is null unless 200 ms have passed since the first delta
    reached the client; the fixture sent its second reasoning delta 250 ms after the first, so a frame delay above
    about 50 ms on the first delta left no rate ever (jitter 10 and 30 ms passed, 80 ms failed every case). The
    fixture gap is now 600 ms (about 20 tok/s, inside the 500 tok/s cap). Seeds 710-711 at 80 ms: 2 of 2. A product
    note, not changed here: nothing recomputes the live rate on a timer, so two bursts less than 200 ms apart followed
    by a long pause show no rate until the next delta.
  - `approval-mode` "handles root unsandboxed review (... denial=false)" for `auto` and `advisory`: **not resolved.**
    It times out at `approval-mode.e2e.test.ts:429`, waiting for `${idlePath}.approval-review` (the review-settled
    signal published from `approval-host.tsx`). Same review path as the notifier race recorded above and owned by
    another agent (`step14f`); left untouched and not diagnosed further.
- **"Deaf composer" after a queued-steer edit restores the draft: not a product bug (scenario baseline).** The
  extended `conversation-loop` scenario types `Z` right after the edit's seq, then waited
  `waitForComposerValue('Z')` with the default `afterRevision`, which is the revision read at call time. The editor
  publishes `Z` the moment it is typed, so that baseline already included it, the wait needs `revision > baseline`,
  and it timed out at 40 s while the screen showed `❯ Z`; "no `onChange` after the restore" was true because the only
  `onChange` came before it. Waiting 1.5 s before typing never changed the baseline. With the baseline read before the
  key, the scenario passes: seeds 201-206, 301-306 (200 ms), 401-404 (80 ms), no jitter and in-process, 18 of 18.
  The restore leaves one owner: with no draft set aside (queue selection only opens on an empty composer) the typed
  text stays in the editor, and keys typed right after the ack reach the remounted editor (`RETRACTED_STEER`).
  Predating: the parent of `162e92f9f` (`310db9646`) fails the corrected scenario at 80 ms seed 201 because it
  replaced the typed `Z` with the set-aside draft (composer shown empty); that is the loss `162e92f9f` fixes, not a
  deaf editor. The scenario now types `Z` after the applied seq and a second message after the ack.
- **`retry-cancel` "retries a failed turn..." (second composer symptom, final lane run, no jitter, loaded host):
  resolved (test, same baseline class).** The wait for the failed turn's idle used `after:` the startup generation.
  A temporary trace (80 ms, seeds 1-3) showed the idle generation already at 3 once the provider held the request
  (the `/retry-turn` refusal and the gap before the turn starts each publish one), so that wait is satisfied while the
  turn is still failing. The next `/retry-turn` is typed into a busy session: the text reaches the editor (drawn
  narrow under the failure banner) and Enter is held, so request 2 never arrives. The wait now counts from the
  generation read when the provider holds the request. It shares the cause class, not the code, with the
  `conversation-loop` item above: a baseline taken after the event it must precede. Not reproducible on an idle host
  before the fix; after: 6 of 6 at 80 ms, no jitter twice, in-process once.

### Verifier V4 (daemon-default branch, remaining findings)

- **F3 (user trap): `holdSigintDuringTeardown` could ignore Ctrl+C for the whole teardown.** With the daemon stopped
  (SIGSTOP) `bridge.close()` waits out the 30 s RPC timeout; in-process `mcp.close()`/`target.close()` have no cap.
  The hold now swallows the first extra SIGINT (the cooked-mode race it exists for) and any later one exits at once
  with the run's code (the mounted run's result, else 130). No teardown cap was added: a cap needs a bound chosen from
  evidence of normal close times, and force-exit on repeat already gives the person the way out. Evidence: PTY run of
  the built CLI over a daemon, prompt answered, daemon SIGSTOP, Ctrl+C x2, a third 600 ms later, a fourth 100 ms
  after: exit code 0, process gone at the fourth key (the third is the swallowed race). `daemon-tui.e2e` (Ctrl+C every
  80 ms through teardown) still exits 0, with no jitter and with 80 ms seeds 5 and 10.
- **F2: `SessionAcks.observe` threw on a malformed event.** `correlations()` ran outside the fold's try, so a
  `payload: {}` or null event rejected `DirectEventQueue.push` and failed the connection. `correlations` now validates
  shape and returns no hit on anything unexpected; a bad event is skipped, delivery is unaffected. Evidence: a
  temporary script against `dist` (deleted) ran `observe` over `queue_changed {}`, `command_started {}`,
  `command_finished {}` and `[null]` without throwing and with `appliedSeq` still advancing.
- **F4:** removed `timer.unref()` in `#wait` (an unref'd deadline let a process with no other handle exit silently
  with code 13 instead of rejecting) and the unread `ackedCount`.
- **F5:** `answeredHere` is capped at 256 (an answer whose request never opens, e.g. closed by the review, no longer
  leaks; the cost of eviction is one suppressed notice). The review-settled `underReview` set moved to module scope so
  a remount mid-review keeps it.
- **F6:** `approval-mode.e2e` skin-cards waits for the composer row before reading the screen. It was not an
  inferred-absence site, so no count changed.
- **F7:** the inferred-absence settle regex accepts only `waitForHarnessSettled`, `waitForHarnessSeq`,
  `waitForSettled`, `waitForSeq`, `waitForAcked` and named settle/sleep/delay/poll calls. Tightening surfaced 13 new
  hits in 5 files (restart, cli, codex-quota, compact-receipts, tool-output); recorded in
  `scripts/rule-baseline.json`, not audited site by site.

## After the flip

### CI time in daemon mode (2026-11-29)

The flip added a daemon cold start to every test world that launches the CLI: the provider black-box tier
started 277 daemons (182 s of daemon CPU); unsharded it ran 139 s in daemon mode against 117 s with
`TERM2_IN_PROCESS=1` (local, 4 cores). A warm daemon is not the cost: a headless run against a running daemon
took about 280 ms, against 382 ms in-process. The lanes got back under the 120 s budget, without changing the
budget or the shard count, from:

- **Less work before the daemon listens** (`0a681eea1`). The daemon no longer evaluates the ACP SDK's zod
  schemas until an ACP session needs them, nor probes the sandbox for the settings notice until a settings
  read. Locally it listens at 230 ms instead of 318 ms and answers hello at 233 ms instead of 361 ms.
- **A shared compile cache for web flows** (`0a681eea1`). Each flow's per-world HOME, TMPDIR and cache dir
  gave every gateway and daemon an empty V8 cache; the Playwright global setup now primes one, as the Vitest
  lanes already did. CPU over 20 flows at 3 workers: daemons 18.8 → 15.6 s, gateways 12.7 → 8.7 s.

What did not help, so it is not repeated: a duration map rebuilt from local runs (qduc/term2#490's first push
put integration shard 1 at 134 s and e2e shard 1 at 125 s on CI, where the old map had given 99/114 and 106/108:
CI runs the sandboxed shell cases and its per-file costs differ, so rebuild the map only from CI timings), a
separate code-cache file for the daemon (the first process alive
for 2 s writes the shared `settled` tier; giving the daemon its own measured no CPU change over 20 web flows),
and reordering Vitest files (the shard swings of 20-45 s between runs followed the runner, not the order;
provider shards run on the `ubuntu-latest` pool, whose speed varied most).

The margin is thin: the same code ran integration shard 2 at 114 s on the merge run and bench anywhere from 77 to
119 s, as runner speed varies. The remaining lever: spawn the daemon before the client evaluates its
bundle (about 300 ms of a cold start overlaps). It needs the client's "will this command use the daemon"
decision before argument parsing, so it is security-relevant and needs an independent verifier.

CI later moved to three shards per tier (integration, e2e, provider-black-box) in qduc/term2#494.
The timings in this section are from the earlier two-shard runs.

### Open follow-ups

- The 61 baselined `inferred-absence` hits have not been audited site by site.
- A DA1 terminal reply can leak into the composer under load.
- A provider deleted from `settings.json` stays registered until the daemon restarts.
- The settings stamp misses a same-size edit within one mtime tick.
- The tok/s timer recompute; a rare paused-admission flake in restart-native; images pasted during a queue
  edit.
- Environment variables are frozen at daemon start (plan items 9 and 26).
