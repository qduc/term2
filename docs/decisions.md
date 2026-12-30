# Decisions

Record choices that would be expensive to rediscover or easy to reverse by accident. Keep proposals out of this history. Link to the current contract and mark replaced decisions as superseded.

## Remote access follows the workstation's current task

The workstation keeps execution and history while the remote browser is
away. A remote attachment reads the current decision, recent prompts and
completed answers. Inspecting a tool is a separate action. Replaying or
compressing every local event would charge the relay for unrelated work
each time a phone reconnects. The [remote agent contract](contracts/16-remote-agent.md)
defines the trade-off and the limits. The signed gateway scenarios in
`tests/host/gateway/agent-view.integration.test.ts` cover the boundary.
The sibling Connect repository measures encrypted traffic with `npm run test:agent`.

## 2026-10-31: Evidence-driven development without permanent unit tests

- **Constraint**: Maintaining hundreds of example-based unit tests added review and refactor drag without reliably catching cross-boundary regressions.
- **Alternative considered**: Keep the existing 700-file unit test suite (preserved at tag `unit-suite-baseline`).
- **Consequence for users and contributors**: Behavioral confidence comes from integration, e2e, provider black-box, parity, and bounded generated property checks (`pnpm verify:generated`) rather than permanent unit tests. Temporary tests are allowed while working but must stay untracked and be deleted before commit.
- **Check protecting it**: `node scripts/check-no-unit-tests.mjs` (pre-commit hook and CI `quality` job).
- **Contract**: [Evidence-driven development experiment](experiments/evidence-driven-development/README.md) and [Generated verification pilot](experiments/generated-verification/README.md).
- **Revisit when**: The experiment's risk or regression evidence shows boundary tests and generated properties leave unacceptable blind spots.

## 2026-11: Graduate portable turn engine and wire contracts to external npm packages

- **Constraint**: Sharing the turn loop and wire event contracts across Term2 and other consumers required isolating portable mechanics from Term2 host policy.
- **Alternative considered**: Keep the turn engine and wire types inside `src/engine/` in this repository.
- **Consequence for users and contributors**: `@qduc/agent-core` and `@qduc/agent-wire` are developed in `qduc/agent-runtime` and consumed here as exact-pinned npm packages. Changes to portable turn mechanics or wire contracts must be published there and updated in `package.json` and `pnpm-lock.yaml`; `src/engine/` holds only compatibility contracts and continuity helpers.
- **Check protecting it**: `node scripts/check-layers.mjs` and `node scripts/check-engine-callbacks.mjs`.
- **Contract**: [Release agent-core](reference/release-agent-core.md), [Release agent-wire](reference/release-agent-wire.md), and [Source layers](architecture/layers.md).
- **Revisit when**: Package-boundary release latency outweighs the value of sharing the runtime across repositories.

## 2026-11: Single append-only JSONL conversation log with one-fold projection

- **Constraint**: Multiple clients (TUI, headless, ACP, HTTP/web, Discord) previously risked diverging from persisted conversation state when each maintained separate reducers or read logs directly.
- **Alternative considered**: Let each client maintain its own transcript reducer or read conversation logs directly, or fall back to legacy v3 `conversations` storage.
- **Consequence for users and contributors**: `src/session/` is the sole owner of the `conversations-next` append-only JSONL log and replay fold; clients consume `WireEvent`s projected by `src/protocol/projection.ts`. The CLI refuses the reserved legacy `conversations` directory (including symlinks and alternate-case spellings on macOS/Windows).
- **Check protecting it**: `node scripts/check-layers.mjs` (log-reader boundary) and `node scripts/check-rules.mjs` (one-fold boundary).
- **Contract**: [09-rewrite-native-conversation.md](contracts/09-rewrite-native-conversation.md) and [Source layers](architecture/layers.md#session-ownership).
- **Revisit when**: A new storage engine replaces JSONL logs while preserving single-owner replay semantics.

## 2026-11: Daemon-backed host as the default local launch path (D017)

- **Constraint**: Interactive TUI, headless, ACP, and web clients needed to attach to and detach from durable local sessions without losing running turns or duplicating session ownership.
- **Alternative considered**: Run an isolated in-process host for every CLI invocation.
- **Consequence for users and contributors**: Local launches connect to `startTerm2Daemon` over the Unix Client API by default, keeping sessions alive across client detaches; `--in-process` remains an explicit escape hatch and automatic fallback (with a stated reason) when the daemon cannot serve a launch.
- **Check protecting it**: Daemon integration and restart e2e suites (`pnpm test:integration`, `pnpm test:e2e`).
- **Contract**: [15-daemon-session-ownership.md](contracts/15-daemon-session-ownership.md) and [Local daemon reference](reference/local-daemon.md).
- **Revisit when**: Local session sharing or daemon lifecycle constraints change.

## 2026-11: Pure `config/` leaf with settings I/O in `app/` (D1)

- **Constraint**: Every layer needs access to configuration schemas and defaults without pulling in filesystem I/O or app-level services.
- **Alternative considered**: Place settings persistence and file I/O inside `src/config/`.
- **Consequence for users and contributors**: `src/config/` contains only pure schemas, defaults, and profile definitions; settings service and persistence live in `src/app/`.
- **Check protecting it**: `node scripts/check-layers.mjs`.
- **Contract**: [Source layers](architecture/layers.md#layers).
- **Revisit when**: Layer boundaries are redesigned.

## 2026-12: Token counts come only from provider responses

- **Constraint**: A bytes/4 estimate decided whether a request was sent. It counted image base64 as text, called a request of about 102k tokens 222k, and refused it with more than half of the window free.
- **Alternative considered**: Correct the estimate with a fixed allowance per image. The owner rejected it: every content type and tokenizer needs its own correction, and each miss blocks work.
- **Consequence for users and contributors**: Term2 never refuses a request for its predicted size. Reported usage schedules compaction, and a provider's overflow refusal forces one compaction and a resend. A configured `agent.maxRequestInputTokens` takes effect after the provider reports passing it. Recognizing overflow errors (`src/model/failure.ts`) is now what recovers an oversized request.
- **Check protecting it**: `tests/cli/automatic-compaction.integration.test.ts`.
- **Contract**: [Model request input admission](../src/engine/INTEGRATION.md#model-request-input-admission) and [Release agent-core](reference/release-agent-core.md).
- **Revisit when**: A provider charges for refused requests, or refuses them in a way that cannot be recognized.

## 2026-12: Term2 does not interrupt work on a guess

- **Constraint**: Pre-send confirmation and a reply-length cap stopped legitimate work because of inferred size, inferred cache state, or an assumed runaway.
- **Alternative considered**: Tune the thresholds. Every threshold still fires on some legitimate input, and each correction added another estimate.
- **Consequence for users and contributors**: Enter always sends; the control socket never answers `needs_confirmation`; `agent.maxStreamOutputChars` is gone and ignored in old settings files. Work stops only on a measured fact, a limit a person set, or a refusal from a provider or policy. A runaway reply runs to `agent.maxOutputTokens`. The wire `preview` command stays as a fixed "nothing to confirm" answer for older terminal clients.
- **Check protecting it**: `input-large-paste.blackbox.ts` and the reply-length case in `shell-limits.integration.test.ts`.
- **Contract**: [Guard ledger](plans/approvals-and-sandbox/guard-ledger.md#guards-removed-because-they-acted-on-a-guess-2026-12-24).
- **Revisit when**: A provider reports the needed fact directly, such as cache state before a request.
