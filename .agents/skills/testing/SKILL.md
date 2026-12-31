---
name: testing
description: Which test tiers exist in this repo during the evidence-driven development experiment, the commands that run them, the rule against committing unit tests, the standards an integration or e2e test is held to, and how to keep those slow tiers fast. Use before writing or changing any test and after making code changes to decide what to run. For how to prove a change works, use the `verification` skill.
---

# Testing

This repository is running an [evidence-driven development experiment](../../../docs/experiments/evidence-driven-development/README.md).
The user-authorized [generated verification pilot](../../../docs/experiments/generated-verification/README.md)
permits persistent bounded generated properties via `pnpm verify:generated`; this
exception does not restore example-based unit tests or replace required tiers.

There is no permanent unit test suite, and no test-first requirement; the global `tdd`
skill does not apply here. Prove changes with the `verification` skill.

## Tiers and commands

```bash
pnpm typecheck                     # every .ts/.tsx change
pnpm lint                          # eslint + prettier check
pnpm test                          # the static repository guards (+ any uncommitted temporary tests)
pnpm test path/to/tmp.test.ts      # run one temporary test
pnpm test:integration              # cross-module and child-process journeys
pnpm test:e2e                      # process-level: terminal UI smoke, build/rollback, fake-codex network
pnpm test:provider-black-box       # built CLI against loopback provider fixtures (see `provider-testing`)
pnpm test:web-browser              # Chromium against the built term2 --web (see "Web browser flows")
pnpm check:no-unit-tests           # what CI and the pre-commit hook run
```

Keep `NODE_ENV=test` when invoking Vitest directly; the scripts set it. React's
production build lacks `act`.

Test runs get a throwaway `HOME` and an allowlisted environment
(`tests/helpers/isolate-test-env.ts`, imported first by every runner config),
because a test once read the real Codex login and printed it. If a variable you
set on the command line or in CI never reaches a test, add its exact name to that
allowlist. Never allow a credential or a variable that points at a real config
directory.

## Rules

- **Never commit a unit test.** A `*.test.ts(x)` or `*.spec.ts(x)` under `tests/`,
  `scripts/` or `docs/` that the default Vitest config would pick up is rejected unless
  it is one of the guards listed in `scripts/check-no-unit-tests.mjs`. Adding a guard
  needs the user's approval.
- **Temporary tests are fine.** Write them under `tests/` so the default config finds
  them, run them, then delete them before committing. Don't `git add -A` with one in the
  tree.
- **The other tiers stay and run in CI.** Change them when behavior changes. Add to them
  only when the check crosses a real boundary (child process, filesystem, network
  fixture, persisted session, built CLI) and is worth paying for on every CI run. Never
  dress a unit test up as an integration or e2e test.
- **Deleted tests are at tag `unit-suite-baseline`.** Run one temporarily against your
  change if it helps (`git show unit-suite-baseline:<path> > <path>`), then delete it.

## Choosing what to run

- Every TypeScript change: `pnpm typecheck`.
- Provider, bridge, run loop, registry, or non-interactive changes: the provider
  black-box suite.
- Changes the integration or e2e tiers exercise: that tier.
- Package, TypeScript, Vitest, or build configuration: all tiers.
- Everything else: the evidence the `verification` skill asks for. Running tiers that don't
  touch your change is not evidence.

CI runs the independent `quality` job on every pull request and push to `main`: repository
policy (`check-root`, `check-no-unit-tests`), production typechecking, architecture and
repository guards, the static Vitest guards, generated verification, and review approval
for golden/CI-budget changes. It does not wait for behavioral lanes. Every behavioral tier
also runs, unless every changed file in a pull request is inert (the `changes` job in
`.github/workflows/ci.yml` defines inert); then only the expensive test work skips. A
`package.json` edit that changes only `"version"` is inert, so a release PR runs `quality`
alone; `publish.yml` tests the tagged build before publishing.
A push to `main` does not repeat a pull request's run: a passing PR run records its tested merge
tree, and `already-tested` skips `quality` and every lane when the pushed tree matches it (or
matches an inert run's tree and the parent's `main` run passed). When `main` moved before the
merge, the trees differ and everything runs. A skipped `main` run cites the pull request run
that is its evidence; rerunning it skips again.
Each behavioral job owns exactly one test tier (`integration`, `e2e`, `provider-black-box`).
Integration shards its inventory across four runners, E2E across five, and provider black-box
across three (`scripts/run-ci-lane.mjs <lane> --shard=i/n`).
Integration keeps three workers per runner: the extra runner adds capacity without
increasing same-runner contention. The three-shard integration control sometimes
exceeded the 120 s code-time cap even with every test passing (run 46882663631, attempt 2).
Files are assigned by measured
duration (longest-first greedy onto the lightest shard, from `scripts/ci-test-durations.json`; a
file missing from the map weighs the tier's median), so adding a file moves only that file instead
of reshuffling a round-robin, and every file runs in exactly one shard. The lane prints a warning,
never a failure, when a file's duration drifts 3x (and 10 s) from the map. Refresh the map after
adding or reshaping slow files. The tier keys for `scripts/update-ci-durations.mjs` are
`integration`, `e2e` and `provider`. An idle local machine is not a fair proxy: sandboxed shell
cases cost more on CI, and a local map pushed integration to 134 s / 105 s. Weigh files by CI's
own logs. The weight is the file's wall-clock span on its worker (Vitest JSON `endTime` −
`startTime`): from the start of its first test to the end of its last. Summing every test's
duration overstates a file whose cases run concurrently. `bench` owns `bench/headless.mjs`,
`bench/hops.mts`, and packed-tarball smoke; `e2e` shard 1 owns golden parity.
`bench/headless.mjs` runs its isolated rows through a core-sized pool (`HEADLESS_CONCURRENCY=1`
for serial debugging); serially it added ~30 s to the integration lane's critical path.
The setup action installs only `@qduc/term2` and its workspace dependencies unless a job requests
the web-client installation. Gateway integration uses web-client source with the root dependencies.
Quality, Bench and web-browser need the full installation for web typechecking and builds.
The Vitest and browser jobs emit their own CLI with `--emit-only` to avoid waiting
on a build job and artifact transfer. These jobs emit JavaScript and source maps
with the pinned native compiler. Quality typechecks the same production project
in parallel. Bench and release builds keep the full compiler check and declarations. The bench
runner packs first, then overlaps its headless checks with the clean install and
replay of the packed tarball.
Vitest orders known files by the same duration map used for partitioning and starts
new files first. In run 46823434795,
the Claude background file grew to about 104 s with a 32 s weight. Splitting its
scenarios across files lets the existing workers share that load.
`web-browser` runs the Playwright inventory across four duration-balanced runners
(`scripts/run-web-browser-lane.mjs --shard=i/4 --workers=3`), with three workers each.
Its weights in `scripts/ci-test-durations.json` are each file's summed per-test seconds (worker-seconds), not
its wall-clock span: flows run fullyParallel, so a file's tests spread across the runner's workers and the span
understates its cost. Span weights (editable-assistant-instructions 46 s span vs ~91 worker-seconds) made shard 1
~25% heavier than shard 3 and pushed it over the budget on cold-cache runs (runs 50844480910, 50843297109).
Refresh with the median over recent green runs of each file's `✓ … (N s)` list lines; the lane warns when a flow
file is missing from the map. The budget gate (`scripts/check-ci-runtime.mjs`) also excludes the lane's cache
restore/save and Chromium install steps, as it always claimed to: an 8 s cache restore and a mirror-dependent
browser download are runner jitter, not our code. A cold web build (~18 s, duplicated on each of the four
runners because they start together) is still counted; building once in a job of its own would remove it
from each lane at the price of an artifact hop.
Each runner emits the CLI, builds or restores the exact packaged web UI, and installs
headless Chromium independently. Quality builds the shared fold, generates Next.js
route types and typechecks the web client separately.
Release builds run the full Next.js build, including its production typecheck.
`port` is the aggregate gate requiring `quality` success, successful behavioral lanes including
`web-browser` (or skips justified by an inert pull request or an already-tested tree), and that every lane/shard stays within
`scripts/ci-budget.json`.
Known docs/evidence formats may skip tests; unknown extensions and executable scripts under
`docs/` run every tier. Follow any late CI failure through to a passing run or a blocker someone
clearly owns.
Never claim a test, build, or check passed unless you ran it and it succeeded. For long runs, set an
explicit finite timeout and wait for the completion notification rather than polling.

## Standards for integration and e2e tests

- Exercise observable behavior through public entry points: the CLI, a service facade,
  or a protocol boundary.
- Assert structured values (codes, statuses, persisted records) over raw strings or
  broad snapshots, unless the text is the contract.
- Deterministic and independent: no real provider network, no shared fixed temp paths,
  no writes into the repository tree, runnable in any order.
- Mock only at external boundaries (provider fixtures, the network guard).
- Cheap: a test's wall time is paid on every CI run, so cost is part of the standard,
  not a later optimisation. Before committing a new or changed test in these tiers,
  check it against "Keeping the slow tiers fast" below and report its Vitest duration
  and its built-CLI launch count in the handoff. Don't copy a fixed sleep from a
  neighbouring test: the e2e files still carry sleeps written before that guidance
  (`5202455`, 2026-11-05, against `6ff90c5`, 2026-11-07). They are debt, not precedent.

## Web browser flows

`tests/web-client/browser/*.flow.ts` are Playwright flows (Chromium only), not Vitest files: no Vitest
config collects them, and `pnpm test:web-browser` is the only command that runs them. Each flow launches
its own `dist/web.js` (gateway plus the built web UI) in an isolated world against a loopback model
double (`launch.ts`), drives the page, records the transcript once the turn has settled, reloads, and
requires the same transcript.

- CI runs three workers per shard across four duration-balanced shards (`scripts/run-web-browser-lane.mjs --shard=i/4 --workers=3`,
  weights in `scripts/ci-test-durations.json` under `"web-browser"`). A local profile of shard 1 of 3 on four cores (2026-12-23) found them ~94% busy at three workers and no wall-time gain at five or eight (CPU-bound, not yet confirmed on a hosted runner); also,
  but at four (2026-11-27, `fc45b4f`) the concise tool-row flow (then in `transcript.flow.ts`, now `transcript-view.flow.ts`) failed 1 in 68 runs:
  under load the settled "Read b.txt" label and the reply's first chunk landed in one render, so its
  MutationObserver never saw the label. It failed the same way at three workers on CI (Step 14f). The answer
  step now waits on a `holdBefore` gate (`launch.ts`), so the label is drawn before any of the answer arrives;
  16 of 16 passed at four workers with four busy loops. A flow that asserts an intermediate frame needs such a
  gate: two chunks the double sends back to back may render together.
- Build first, in this order: `pnpm build`, then `node scripts/build-web.mjs`. `pnpm build` replaces
  `dist/`, which removes `dist/web.js` and `dist/web-client`; the flows read the built page, so a web
  source change needs `build-web.mjs` again before it shows.
- On macOS, if `term2 --web` exits before readiness with `listen EINVAL` on a Unix socket path under
  a long inherited scratch directory, run `TMPDIR=/tmp pnpm test:web-browser`. The fixture nests its
  isolated scratch directory under `TMPDIR`, and the shorter parent keeps the socket path in bounds.
- A reload comparison that fails means the product shows two transcripts for one conversation. Report
  it; do not relax the comparison or mark the flow expected-to-fail.
- The model double answers by the latest user message, and a request no script covers fails the flow.
  It sends no `usage` chunk. With one added (2026-11-26, `c57d0bb`), the first-send and tool-call flows
  failed at the reload comparison: the token count under a reply is shown live and is gone after a
  reload. No committed flow asserts usage yet; the plan
  (`docs/plans/web-client/web-transcript-single-source.md`) says where a red-by-design flow may run.
- Failure screenshots go to `TERM2_WEB_FLOW_OUTPUT` (a new temp directory when unset), never into the
  repository. Locally, Chromium comes from `pnpm exec playwright install chromium`.

## Wait on acks and seq, not side effects

A side effect is not proof of an event. Over the daemon the client and the session are separate processes, so the
screen, the input box and process exit drift from the events they stood for. The log is single-writer with a
strictly increasing `seq`, so wait on the event itself: the accepted batch that carries your request id, or a seq
(`awaitAccepted`, `awaitSeq`, `awaitSettled` on `connection.acks`; `waitForHarnessSeq`, `waitForHarnessSettled`
and the black-box child's `waitForAcked` / `waitForSeq` / `waitForSettled`, all from the idle file). Every wait has
a deadline. A seq baseline read just before your write can be satisfied by an older fact still arriving; wait on the
ack count or pass `atLeastSeq` from a previous ack. The mirror trap: a wait on a published counter (composer
revision, idle generation) compares with strict `>`, so read its baseline right before the action it must follow,
never after it (`Z` typed, then a baseline that already holds `Z`: the wait never ends) and never long before it
(a startup generation that the refusal and turn-start gaps already passed: the wait returns while the turn still
runs). Both produced a false "deaf composer" in Step 14f.

| Stand-in signal | Why it lies | Wait on instead |
| --- | --- | --- |
| Input box cleared | Enter clears it before the session admits the message; a rejected steer restores it | `waitForAcked(n)` (own submit's accepted batch) or `waitForSeq` |
| Queued-message edit's `queue_edited` seq applied | The accepted batch lands before the TUI leaves edit mode; leaving restores the draft set aside and merges text typed in between into it | `waitForAcked(n)`: the TUI counts the edit as acknowledged when it restores the draft (typing earlier is safe, but a key sent into the restore's remount can be dropped) |
| Fixture server saw the turn's request | A server-side effect; the TUI may not have applied the send's ack, and a command typed before that stays in the composer (`/goal` is an RPC with no ack of its own) | `waitForAcked(n)` for the message that started the turn |
| Error text on screen | Matches an earlier or optimistic message | the rejection or `command_finished` outcome of that command (`awaitAccepted` rejects) |
| Process exit | The client can exit before the last durable fact exists (`queue_settled`) | `awaitSettled({ turnId })` before exit |
| `running` status | A turn can start and end inside one batched burst and never render | `awaitSettled({ atLeastSeq })` / `waitForHarnessSettled` |
| Idle file generation | An edge, satisfied by an older one (`after: 1`) | `waitForHarnessSettled` after it |
| Optimistic footer | Shows the new mode before the daemon applied it | the command's ack (native commands in the TUI end their hold on it) |

Submitting a typed line is the commonest place this goes wrong: type, Enter, then read a counter or the screen
and wait "after" it. Use `sendLine(session, idlePath, text)` (`tests/helpers/harness-waits.ts`): it returns once the
TUI counted the line as handled while the session was quiet, and returns the idle generation published with it.
It does not cover screen paint, so still wait for the text you check. A line whose effects wait on the person,
replace the process or are acted on mid-turn keeps its raw submit with `// submit-ok: <why>`; the `raw-submits`
rule in `scripts/check-rules.mjs` enforces this. So does a slash command whose menu accepts without running a
command (`/skills <name>` arms a skill and clears the composer): nothing ends the line, and `sendLine` times out
at `handled` unchanged. Wait for its notice and an empty composer instead.

## Daemon latency/jitter injection (test-only)

Daemon mode is the default, so e2e and provider black-box scenarios cross the Unix socket. In-process,
"a side effect happened" and "the event was delivered" coincide; over the socket they drift apart, and a test
(or product code) that reads one as proof of the other fails about 1 run in 10. To make those failures
reproducible, delay every frame:

```
NODE_ENV=test TERM2_TEST_DAEMON_JITTER_MS=30 TERM2_TEST_DAEMON_JITTER_SEED=1 \
  node scripts/run-ci-lane.mjs e2e --shard=1/5
```

- `TERM2_TEST_DAEMON_JITTER_MS=<max>` adds a random 0..max ms delay to each frame the client writes and each
  frame the daemon writes (`session.accepted`, `session.live`, responses, requests). Delivery stays FIFO per
  connection, as a real socket is; only timing relative to other connections, the local UI and process events moves.
- `TERM2_TEST_DAEMON_JITTER_SEED=<int>` makes the delays reproducible per connection (the daemon and the client
  each derive their own stream from it). Timer and scheduling noise still varies, so a seed narrows a failure, it
  does not replay it exactly.
- Active only when `NODE_ENV=test` or `TERM2_TEST_MODE=true` is set in the process; otherwise the variable is ignored.
  Off, it costs one null check per write. The `TERM2_` prefix already forwards it to a spawned daemon.
- Implementation: `src/host/daemon/unix-jitter.ts`, used by `daemon-unix.ts` and `unix-rpc-client.ts`.
- Classify a failure that appears only under jitter before touching it: a product that infers an event from a side
  effect; a test waiting on a stand-in signal (a file, a screen string, a sleep) instead of the event; or a deadline
  that does not scale with the added latency. Only the first two are bugs to fix. Wait for the event itself.
- Hand-written delays (a temporary `await sleep` patched into the app to widen a race) prove only what real slowness
  could do. Put the delay where real latency lives: before a guard that decides whether the work is still current,
  never between the guard and the work it protects. In November 2026 a delay placed after `useClient`'s
  `if (!active) return;` let a replaced connection write its old snapshot after `/clear`, so `/restart` resumed the
  old conversation 3/10 runs. The same delay before the guard gave 0/10, and a probe found no stale write in an
  unpatched full e2e run: the "product bug" was the patch. Check a reproduction under injected delay with a
  probe on the unpatched build before fixing product code.

## Keeping the slow tiers fast

Every integration, e2e and provider test pays its cost on every CI run, and these
tiers spend most of it waiting, not computing. On base `8a4617c` the e2e lane
summed 579 s of test time on three workers while the 4-vCPU runner sat at 160%
CPU. The attribution and measurements are in
`docs/plans/engineering/measurements/test-suite-speed-2026-10-22.md`,
"E2E lane root causes". When you write or change a test in these tiers:

- **Count built-CLI launches.** A launch to an idle composer measured about
  0.55 s locally, more on hosted runners; ~236 launches were 42% of that lane's
  time. Within one test, check the steps of one journey in one session rather
  than relaunching per check, and relaunch only when the claim is about a
  restart. Tests still never share a session.
- **Launch the built JavaScript with plain `node`.** `--import tsx` on the
  bundle took `--help` from 0.5 s to 4.1 s.
- **Keep the V8 compile cache.** The e2e, integration and provider global setups
  prime it with `prepareCliCompileCache()`, and `createTestChildEnv()` forwards
  `TERM2_TEST_NODE_COMPILE_CACHE` as `NODE_COMPILE_CACHE`. A hand-built child
  environment (`env -i` in `first-run-setup.e2e.test.ts`, the Discord CLI e2e)
  must pass it on itself: ~175 ms of a ~500 ms launch. The entry's loader keeps
  the bundle's V8 code cache in the same directory (`term2-bundle/`); the `--help`
  priming writes a partial one, and the first launch that lives past 2 s writes
  the full one (see `src/app/README.md`, "Startup loading").
- **Drive PTYs through the shared bridges.** `spawnTerminal()`
  (`tests/helpers/terminal-e2e.ts`) and the provider harness answer the TUI's
  Device Attributes query with `PYTHON_DA1_RESPONDER`. A bridge without it makes
  every launch and restart wait out `detectTerminalBackground()`'s 150 ms
  backstop (`DEFAULT_DETECTION_TIMEOUT_MS`).
- **Copy `dist/` with `copyBuiltCli()`, and only when the test needs its own
  copy.** Enforced by `no-async-dist-copy` in `scripts/check-rules.mjs`: `fs.promises.cp`
  took 1.15–3 s under load vs ~0.1 s for `copyBuiltCli()`.
- **Wait for a condition, not a duration.** A generous timeout on
  `waitForOutput()`, `expect.poll()`, `waitForDirectComposer()` or
  `waitForHarnessIdleGeneration()` costs nothing when the test passes; a fixed
  sleep costs its full length on every run. Where the product publishes a
  harness signal under `TERM2_HARNESS_IDLE_PATH` (idle generation, `.composer`
  revision, `.approval` readiness), prefer it to matching screen text.
- **Make a failing wait fail fast, not short.** A generous timeout is free only
  while the test passes; under `TERM2_DAEMON_MODE=1` on `716f6ec`, 43 failing e2e
  cases spent 1,422 s of the lane's 1,917 s waiting out 30–60 s timeouts for
  output that could no longer come. The shared waits (`tests/helpers/fail-fast.ts`)
  keep their timeouts and reject at once, with what matched and the output tail,
  when the child that would produce the output exited, rendered a default fatal
  marker (`DEFAULT_FATAL_MARKERS`: an uncertain command receipt; Codex "Not logged
  in" for a child whose `CODEX_HOME` holds the login the test wrote), or rendered a
  caller's `failOn` text. In a new or changed test:
  - import `waitForHarnessIdleGeneration`/`waitForHarnessComposerValue` from
    `tests/helpers/harness-waits.ts`, not from `src/shared/lib/harness-input-idle.ts`
    (enforced by `harness-waits-import` in `scripts/check-rules.mjs`);
  - poll session output with `session.waitFor(predicate, description, …)`
    (provider harness: `waitForState`), not `expect.poll`, which sees no evidence;
  - give `waitForOutput`/`waitForVisibleOutput` a `failOn` when the step has a
    known outcome that excludes the awaited one: a forbidden replacement
    (`'Resumed conversation:'` in `restart.e2e`), a fixture that never fails
    (`'Connection error.'` in `tool-retry-fixture.ts`), or the same result line
    with another value (`otherResult('Set model to ', 'mock-beta (mockprov)')`).
    `failOn` scans only output that arrived after the wait began.
  A default marker must be text no passing run contains: add one only from real
  failing output, and show the in-process e2e, integration and provider pass/fail
  sets unchanged with it. `TERM2_FAIL_FAST=0` turns the marker and `failOn` checks
  off for a run; `TERM2_FAIL_FAST_LOG=<file>` records each fail-fast stop as JSON.
  There is no generic "the turn ended without the needle" signal: idle and output
  quiescence also precede legitimate late output (quota fetches, background
  notices), so absence alone never fails a wait early. Nor is "the composer
  already holds the typed text after another draft": a candidate check for that
  stopped `approval-mode.e2e` › "Ctrl+U deletes only the current line" on
  `abcXYZ`, because the Ctrl+U sent before the wait was still in flight. Keys a
  test wrote before a wait can still change the state it reads.
- **Reap what a test started, scoped by its isolated directories.** An
  auto-started daemon (`TERM2_DAEMON_MODE=1`) is detached from the CLI's process
  group and never exits; with the repository as cwd (the provider harness) the old
  cwd-only sweep never saw it, and 83 of them reached 13 GB in one run.
  `killLeakedWorkspaceProcesses()` (every tier's `workspace-process-sweep.ts`
  `afterEach`) kills processes carrying the worker's `TERM2_TEST_OWNER` marker whose
  cwd is a deleted temp directory, or daemons whose open `daemon.lock.sqlite` is a
  deleted temp file; the provider lease also kills processes with its `HOME` before
  removing its root. Reap only on proof of removal: a first version that treated a
  missing HOME as removed killed 17 live children of `describe.concurrent` siblings
  in `acp/v1.integration` (their HOME is never created). Never reap by process name:
  other runs share the machine.
- **A zombie is not alive.** `process.kill(pid, 0)` succeeds for an exited process nobody has
  reaped. An auto-started daemon's parent is the CLI, which has gone by teardown, so the daemon
  sits as a zombie until PID 1 reaps it: 1.5-1.9 s in a container whose PID 1 reaps slowly, though the
  daemon exited 15 ms after SIGTERM. `removeWorld()` waited that out for every headless world
  (`tests/helpers/loopback-chat-world.ts`, 1.8 s vs 4 ms in-process); it now reads the state from
  `/proc/<pid>/stat`. Measure teardown with timestamps before blaming the product's shutdown: the
  daemon's own shutdown body took 2 ms.
- **Daemon mode costs a cold start per world, about 0.5 s.** Each isolated HOME starts its own
  daemon: a cold daemon binds 0.5-0.7 s after the spawn (bundle load ~0.4 s, then 0.16 s to listen),
  and the client's connect poll is 20 ms (`daemon-bootstrap.ts`). The first launch of a world pays
  it; later launches in that world connect to the warm daemon (0.64 s vs 0.61 s in-process to an
  idle composer). Count worlds, not launches, when estimating a daemon-mode file.
- **Don't add a "settle" sleep after a wait that succeeded,** unless you can
  name what changes after the wait passes. If the next key could reach a
  component before it listens (Ink subscribes `useInput` in a passive effect,
  after the frame shows), wait for the harness readiness signal instead:
  `.approval` for approval prompts and `.confirmation` for held-send prompts
  (#233). The model-picker 500 ms pause in `approval-mode.e2e.test.ts` (and its
  copies) looked like a settle sleep but is load-bearing: the catalog can reload
  after the picked row is drawn, and without the pause 2 of 18 loaded runs hit
  Enter on "Loading models" (#234). Its `sleep-ok` comment says why.
- **Shorten the Ctrl+C exit window instead of sleeping past it.** The root's
  double-Ctrl+C exit arm (`Tui` in `src/clients/tui/index.tsx`) lasts
  `TERM2_EXIT_CONFIRM_WINDOW_MS`, 2000 ms by default. `cancel-resume` and
  `slash-commands` launch with 300 ms and `tool-output` with 1000 ms;
  `cancel-resume` and `tool-output` sleep only what remains of the window after
  the Ctrl+C was seen handled.
- **A later key is not a free sync point for a key that should do nothing.** Bytes
  written back to back can reach the TUI in one read and parse as text: in
  `tool-output.e2e.test.ts`, Ctrl+G followed at once by `-x` left `draft\u0007-x` in
  the composer instead of being handled as a shortcut (#234). Its 500 ms pause
  before the next key therefore stays, with a `sleep-ok` comment.
- **Sleep only to observe that nothing happened,** and say in a comment why that
  length is enough. About 60 s of such windows remain in the e2e lane; they are
  the next thing to replace with a deterministic quiescence signal, so don't
  add more without need.
- **Don't wait out a product deadline in real time.** Speed up the clock the
  guard reads, from the child's `--import` preload. `tests/clients/discord/discord-drain-helper.ts`
  (`REST_CLOCK_SPEEDUP = 5`) divides `AbortSignal.timeout` and the one-second `timers/promises` sleep by 5
  (republished with `syncBuiltinESMExports()`), so the bridge's own 10 s REST
  deadline still decides the boundary, in 2 s. Don't add a production override
  just so a test runs faster: the guard ledger
  (`docs/plans/approvals-and-sandbox/guard-ledger.md`) records which guards have
  one, and the Discord bridge has none.
- **Size fixture pauses to what the assertion needs, and write the arithmetic
  down.** The `/usage` fixture in `approval-mode.e2e.test.ts` must stream slowly
  enough to stay under the status bar's 500 tok/s plausibility cap
  (`MAX_PLAUSIBLE_DECODE_TPS`). 73 tokens over 400 ms keeps the same ~250 ms
  margin that 731 tokens over 1.7 s did.
- **Keep wait predicates cheap.** Waits poll every 20–25 ms for the whole test,
  and workers share the CPU. `getVisibleOutput()` re-strips ANSI only when the
  output grew; don't re-process the whole session on every poll.
- **Attribute a slow lane's time before changing it.** If CPU time is far below
  summed test time, the tests are waiting, and more workers or split files only
  repack the waiting. A temporary Vitest setup file that recorded each CLI
  spawn and each test-file `setTimeout` found the causes above; `node
  --cpu-prof` on the built CLI shows where startup goes.
- **`check-rules` blocks new fixed sleeps in these tiers** (rule `fixed-sleeps`,
  `scripts/gates/fixed-sleeps.mjs`; scope comes from the three tier configs'
  `include` globs). It sees only the shapes its failure message lists: a
  `setTimeout`-resolved `new Promise`, a `sleep`/`delay` call, an awaited
  `timers/promises` `setTimeout`, and any of those inside a loop. A sleep that
  only observes that nothing happens stays with a comment directly above it,
  `// sleep-ok: <what absence or window is observed>; <why this length is enough>`.
  Sleeps not yet audited are per-file ceilings in `scripts/rule-baseline.json`
  (`fixedSleeps`); lower the count when you remove one. Sleeps the gate does not
  recognise are still debt, not precedent. Keys sent back to back can arrive as
  one read: a Ctrl+G written straight before `-x` left the draft as
  `"draft\u0007-x"`, so a key that does nothing still needs its own read before
  the next one.

## Recurring verification traps

These are historical diagnostic leads, not blanket exemptions from failing gates.
Match the signature and environment, inspect intervening fixes and reproduce on
base when needed. A passing rerun does not explain or erase an earlier failure.
Exhaustive former run records are in git history at `42724797` (remote source)
and `68ef50ff` (local-only evidence), not a result file to resume appending.

- **Approval fixture temp authority:** inherited app-suffix `TMPDIR` put ordinary
  targets inside the child's permitted scratch root. Five reused-call-ID cases
  returned YELLOW instead of expected RED; the Bare outside-write target was
  created. Isolate child `TMPDIR`/`TEMP`/`TMP`, keep ordinary outside targets
  outside both workspace and child scratch, and retain intentional scratch-write
  controls. A unique directory is not a distinct permission root. See
  `AGENTS.md`, “Shell safety for agents”.
- **Stale session daemon after a rebuild:** a headless or TUI run starts a session
  daemon (`cli.js daemon --socket …`) that outlives the client and is reused by the
  next run with the same state directory. A live smoke or manual run after
  `pnpm build` can therefore exercise the old code: the Antigravity Phase 3 shape
  fix looked broken live until the daemon from the pre-fix run was stopped.
  Before re-running against a rebuilt `dist/`, stop that state directory's daemon
  by PID (`ps -eo pid,cmd | grep 'cli.js daemon'`, then check the PID's
  `XDG_STATE_HOME` in `/proc/<pid>/environ`), or use a fresh state directory.
- **Negative screen assertions after idle (#516):** `getVisibleOutput()` is the
  cumulative stream with control codes stripped, so `not.toContain` on it fails if a
  transient frame was ever painted, and polling cannot help. The harness idle file and
  the PTY are separate channels: the idle write runs in a `useEffect` after React
  commits, while Ink's throttled trailing paint can land up to ~34 ms later. A test
  that reads the screen right after idle can still see the previous frame. In
  `tool-output.e2e` this exposed a real one-frame reorder (answer above stale
  reasoning, `Thinking · 0s`) between the final `message` and `turn_ended` events.
  Base reproduced it in 7 of 60 runs at `TERM2_TEST_DAEMON_JITTER_MS=150`, and 1 of
  those 60 hit the exact CI failure. Treat such a failure as a product race first:
  log the wire event order, reproduce under jitter, and fix the frame rather than
  loosening the assertion to "eventually".
- **PTY waits:** `turn-decisions.blackbox.ts` has recorded 40,000ms repeated-question
  waits with Amber/Violet or `SELECT_A_SECOND_COLOR` visible; restart e2e has a
  5,000ms composer acknowledgement wait “after revision 2; got revision 3”.
  `input-notice.blackbox.ts` once timed out after 40,000ms waiting for `/retry-turn`
  “after revision 3; got revision 4”. The composer still held the submitted text
  and image marker, so the command was appended to them. This happened in a full
  lane on Node 22 on 2026-11-07, and 36 reruns did not reproduce it.
  `input-cache-guard.blackbox.ts` failed in its “third request after confirmation”
  phase the same day, in a full provider lane on Node 24. The second Large request
  prompt was visible, but typing `y` sent no request within 40,000ms. In 14 reruns
  on each build, half beside busy loops, plus another full lane on each, it passed
  on both the change and its `main` base. **Cause established 2026-11-09:** Ink
  draws a newly mounted prompt at commit but subscribes its `useInput` in a
  passive effect. A trace on the 2/75 loaded failures showed the root listener
  receive `y` with the confirmation pending 0.6ms before the prompt subscribed,
  so the prompt never saw the key. Seeing a prompt does not prove it owns input.
  Wait on that prompt's own readiness channel (`waitForConfirmationReady`, or the
  approval channel in `turn-decisions`) before you send a key. That brought it to 0/120.
  The other signatures above remain unexplained. Do not increase product deadlines or declare concurrency the
  cause from that alone. A separate fixed harness defect missed an already
  captured HTTP request when no later PTY event woke its waiter; test HTTP-only
  wakeup and an unmet-predicate timeout, not just terminal output.
- **Identical menu redraws:** first-run setup closes/reopens its model picker
  after Escape. With an empty filter, Ink can coalesce those transitions into
  an unchanged frame and emit no new `Filter:` bytes. A new-output wait then
  times out despite a live picker. Type a throwaway query before Escape and
  assert a fresh, line-terminated empty filter, then finish model selection.
  This observes reset/recovery rather than requiring an identical repaint;
  a no-reopen mutation must fail at the reset assertion. A controlled
  hook/controller/Ink probe reproduced this mechanism; the original full-CLI
  CI timing was not reproduced locally.
- **Model-picker catalog readiness:** the reopened heading can appear with only
  the pinned current model while provider catalogs load. Before Arrow Down to
  a second model, wait for that model's row in fresh output, not the heading.
  A 1,000 ms delayed-catalog probe reproduced the alpha-stays-selected failure
  on both baseline and candidate; waiting for the beta row preserved the full
  navigation/favorite/nickname journey. The CI timing itself was not traced.
- **Direct e2e teardown race (fixed 2026-11-07):** `tests/cli/settings.e2e.test.ts`
  failed intermittently with `ENOTEMPTY: directory not empty, rmdir
  '<tmp>/term2-tool-rows-e2e-*/home'` (or `home/.local`) and no assertion
  failure; it reproduced on unmodified `main` `d7bf2ff` in 3 of 6 isolated runs
  (2026-11-04), and `tool-output.e2e.test.ts` hit the same signature on
  `8a4617c` plus local changes (its throwing `afterEach` then left
  `providerRequests` unreset, failing the next case by count). `dispose()` in
  `tests/helpers/terminal-e2e.ts` killed only the Python PTY bridge, which merely
  hangs the CLI up; the CLI outlived it and could still write under HOME while
  `afterEach` ran `rmSync`. `dispose()` now SIGKILLs the CLI's process group via
  `killPtyChildren()` first (Linux). A probe measured the CLI surviving ~15 ms
  after the old teardown and 0 ms after the new one; 5 repeated runs of
  settings, tool-output and approval-mode e2e then passed. If the signature
  returns, look for a writer outside the CLI's process group (shell commands run
  in their own groups).
- **Build/host isolation:** suites that replace `dist` in one worktree must run
  sequentially; overlapping builds produced transient missing-module errors.
  Missing `dist/cli.js` is setup failure, not behavioral red proof. Child-process
  tests must isolate persisted config/task storage and inherited `XDG_STATE_HOME`.
  macOS fixtures also exposed `/tmp` canonicalization, Linux-only XDG paths,
  `/dev/full` assumptions, Yoga headless startup and wrapped terminal text.
- **Static guards are not the complete quality lane:** `pnpm test` and
  `check-baselines.mjs` passed before #596, but neither runs
  `check-complexity.mjs`; CI then found three introduced or expanded file-size
  violations. Baseline validation checks the reasons for exceptions, not whether
  source files obey the budgets. Read the current `quality` job in
  `.github/workflows/ci.yml` and run its architecture checks as well as the
  static tests. Compare failures with the immediate base before calling them
  pre-existing; adding to an existing violation still needs judgement.
- **Large image SSE stalls (#596):** the four-image flow timed out waiting for
  its reply with “Connection interrupted” visible, although the reply appeared
  later. At 4x browser CPU throttling, re-scanning the accumulated partial frame
  on every chunk reproduced the stall and stream reset; incremental line
  assembly removed it in the local probe without extending the assertion deadline.
  This did not establish a CI timing guarantee: retaining that artificial 4x
  throttle on two-core runners failed again after #600. A 20 MiB upload produces
  a roughly 140 MiB initial queue frame (original/current content appears in the
  change record, pending entries and submission records), plus later full queue
  updates. The transport deliberately detaches a sustained slow reader. Keep
  synthetic slowdown as a separate diagnostic, not an extra condition on the
  maximum-payload delivery flow; use CPU affinity to reproduce runner contention.
  The functional flow is not a deterministic complexity benchmark: even the old
  parser passed one two-core unthrottled run. Distinguish resets during transfer
  from expected aborts during explicit refresh/teardown.
  Also wait for the edited turn and reply before capturing a reload transcript:
  zero images can mean an empty reconnecting view, not successful image removal.
- **Shared build-output race:** `pnpm test:provider-black-box` rebuilds the CLI
  before testing. Do not run that command concurrently with integration/e2e
  readers in the same worktree: the build moves `dist` aside, so readers can
  see missing `dist/src/app/cli.js` or prompt assets. Build first, then run
  reader tiers against stable output (or use isolated worktrees). These missing
  files are setup failures, not behavioral red proof.
- **Toolchain unlike CI:** CI's `setup-tests` installs Node 24.21.0, pnpm 11,
  `bubblewrap` and `socat`, and does not run as root. A cloud container may
  differ on each, and the same failures appear on the base. Lane failures this
  produced on 2026-11-07:
  - Without `bwrap`/`socat`, 12 Bare-profile cases in `cli-headless.integration`
    got “Sandbox blocked this command”.
  - As root, `chmod 0o555` blocks nothing, so two `logging-failures` cases failed.
  - With pnpm 10, `pnpm publish --dry-run` delegated to npm 11 and contacted the
    fixture registry, failing three `release-identity` cases.
  - On Node 22, the Discord stalled-body deadline test timed out.

  Match CI's toolchain before treating such a failure as a regression. After
  switching Node, rebuild the native addons (`better-sqlite3`, `ssh2`,
  `cpu-features`).
- **Native serve fixture migration:** a failure reading `manifest.json` just after
  `GATEWAY_READY` is before turn execution or SIGTERM. The native launcher persists
  dynamic grants in `direct-workspace-grants.json` and sessions in `conversations/`,
  not the retired manifest or `gateway-data`. Its SSE tests must negotiate
  `format=direct` and assert native events; an unqualified request returns HTTP 400.
  Check stream status/format before awaiting events so negotiation failures do not
  masquerade as turn timeouts.
- **Lint scope:** broad lint in the shared primary checkout scanned untracked
  `.cache`, `.coord`, `.term2` and `packages` artifacts. Local-only runs at
  `99e31c51` and `207f6427` classified all 9,431 errors plus three warnings as
  untracked, while tracked files had zero errors/31 warnings. Classify current
  paths before calling a failure pre-existing. Scoped success is not full-lint
  success. The former result JSON itself repeatedly failed Prettier; its removal
  does not establish that other formatting failures are gone.
- **Fixture timing/settings:** fixed event-loop counts raced Discord detached
  completion; wait for exact output and durable job completion instead. Unsupported
  sandbox environment flags left restart fixtures on “Allow this action” when
  `bwrap`/`socat` were unavailable; use supported persisted fixture settings and
  exercise the missing-dependency host. A 150ms repair deadline included real
  Git/SQLite snapshot work, expiring before repair; control the task clock while
  retaining the real boundary. Check residue after runner shutdown too: passing
  suites once leaked per-suite cache directories on success/failure/collection errors.
- **Provider catalog policy:** OrcaRouter once listed image/video/embedding models
  as chat-capable after a generic mapper discarded capability metadata; moving
  vendor filtering into that shared mapper then wrongly filtered other custom
  endpoints. Check heterogeneous network catalogs, cached pre-filter rows and an
  unrelated endpoint with identical metadata. Scope vendor policy to its endpoint.
  A later nullable model-list type change also broke compilation in this caller;
  typecheck the integrated tree, not only the pre-merge branch.
- **Independent oracles:** Discord reaction fixtures incremented the sent ID
  twice (created IDs 10/12 versus acknowledged 11/13); assert the association
  against actual acknowledgements. Discord image fixtures must stage outside the
  app scratch root: an inherited app-suffix `TMPDIR` otherwise bypasses read approval
  and can mask invalid settings. On load, `shell.autoApproveMode: always` with
  `sandbox.enabled: true` is deliberately demoted to `auto`; an unattended-read
  fixture must configure both settings consistently. Image bytes reached model input
  even though completed job text had cleared `read_file`; observe the model request,
  not an unrelated transient field. Headless approval-required results do not prove a
  bypass; an interactive approval claim needs an interactive owner.
- **term2-next parity (rewrite, 2026-11):** a 98/98 e2e suite and 9/9 goldens
  stayed green while menus lost styling, ten commands were invented and steering
  changed. The e2e asserted strings written for next on ANSI-stripped output, and
  the goldens ran headless, so neither ever ran legacy. Only a side-by-side diff
  against legacy (cells including colours) counts as parity evidence; see the #65
  acceptance criteria.
- **Empty-store fixtures hide data-size costs:** the composer footer read every
  conversation `.jsonl` on every render. With a 465 MB store that meant about 1 s
  key echo and 150% CPU. PTY probes using an empty temp store never showed it. Run
  latency checks against a copy of a realistically sized store, and profile the
  real session (`--cpu-prof`) before theorising about terminal rendering.
- **Timing reds under load:** a direct/provider measure at load 19.5 on 7 cores
  gave 8 + 25 reds that mostly passed when re-run on a calm box; CI was green.
  Ctrl+U input timing recurred under load. Record host load and re-run the same
  case on a calm box, comparing base and candidate under matching conditions.
  A passing rerun does not explain the earlier failure, and a fixed load cutoff
  cannot establish its cause or waive a failed gate.
- **PTY relaunch lock race:** relaunching before the previous PTY child had exited
  raced the personal-memory lock and flaked CI. The harness must wait for child
  exit before relaunching; don't paper over it with retries.
- **Idle is not "frame on screen" (fixed 2026-11-07):** the harness idle file is
  written from a React effect, so the frame can still be in flight through the
  PTY bridge. `approval-mode.e2e.test.ts` › "keeps all composer hints at 120
  columns" read the screen right after idle and failed under load with
  `expected [] to have a length of 1` (no hint row), 3 of 12 on `main` and 2 of 12
  on the candidate beside four busy loops. Wait for the text you will assert on
  (`waitForOutput`) before reading `getVisibleOutput()` after an idle wait.
- **Raw PTY output cannot show scrollback vs live frame (2026-11-19):** Ink diffs each
  frame, so a notice rendered in the live frame is emitted once and not re-written while
  it is unchanged; a notice committed to `<Static>` scrollback also prints once. The
  concatenated PTY stream therefore looks the same whether a row stays pinned below the
  transcript or is committed into history, and neither first/last-occurrence ordering nor
  "re-emitted after idle" discriminates the two. Verify placement structurally (timeline
  membership and projected transcript rows) or with a screen emulator, not by grepping
  the PTY stream. The retry-notice fix (`projection.ts` `transcriptNotices`) first looked
  "verified" by a blackbox probe that passed unchanged on `main`.

### Local-only boundary lessons reviewed for reconciliation

These failures came from the October 29–30 local candidates, not features newly
implemented by this documentation cleanup. Preserve their evidence when combining
branches; do not infer that remote source `42724797` has those capabilities.

- **Human timing:** deriving gaps before FIFO admission used stale history and
  emitted two notices for 02:00/02:01 steers after a 00:00 input. Receipt timestamps
  were also lost from recovered pending items. The accepted timing candidate
  `a0375335` derived at admission and persisted the original timestamp; dispatch
  time is not arrival time. Released-steer reordering needs a monotonic human baseline.
- **Rollover timing:** same-leaf resume coverage missed the successor's absent
  predecessor human baseline. A built-CLI rollover/resume case on `bc96f19d`
  expected one timing notice and saw none; repair `a5a0ebb3` carries the checkpoint.
  Missing/invalid legacy checkpoints must not invent a time. Sanitized wire output
  alone does not prove absence; inspect canonical history. Natural hour-gap live
  acceptance was still pending in those records.
- **Chained memory delivery:** a persisted edited snapshot did not prove OpenAI
  received its sibling data notice: the chain filter sent human text alone.
  `fa0fd319` repaired the trailing user/system-timing block after a loopback-provider
  red case on `3744dd59`. Codex/general success had not covered OpenAI chaining.
- **Migration guards:** synthetic layer-map cases missed real A1/A2 dependency
  closures. The accepted G1 traversal at `2525064b` applied root adopter permissions
  beyond lawful source-layer transitions and omitted shared-origin edges. Exercise
  the real adapter closures as well as synthetic boundaries, not just a green guard.
- **Direct executable migration:** the M1 broad run on `9e2f2c30` recorded 65 legacy
  CLI integration failures and 27 provider failures (interactive-terminal refusal
  or unknown `--provider`/`-p`). Hundreds of other passing provider cases did not
  reach the direct path. Those totals were neither M1 coverage nor a passing tier;
  keep executable routing explicit when interpreting migration evidence.

- **Native SQLite shutdown on Node 24.19.0:** `better-sqlite3@12.4.1` can abort
  on fork/resume with `node::RemoveEnvironmentCleanupHook`, `Assertion failed:
  (env) != nullptr`, and `Database::~Database()` or `Statement::~Statement()` in
  the native stack. This reproduced on unmodified `main` `cb165c8a` in the resume
  PTY suite during #212; a child can exit by signal (`exitCode: null`) or leave
  the harness waiting for an idle file that will never arrive. A passing rerun
  does not explain the native abort. Inspect the child's stderr/exit before
  attributing a missing resume frame to rendering changes; the native cause and
  repair remain unresolved. The explicit CLI resume/fork idle timeout also
  reproduced on that base, without a captured native stack for that timeout.

## Prompt and instruction changes

Prompt text under `src/session/prompts/` is product behavior. When trimming a prompt, show
that its non-obvious content survives. For example, run the assembled prompt for the
affected model and confirm the text is present, or run a non-interactive turn that
depends on it.
