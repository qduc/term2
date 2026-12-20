# Architecture

Term2 is a terminal and web AI assistant built on TypeScript, Node.js, React (Ink for TUI, Next.js for `web-client/`), and an application-owned session runtime. [package.json](../package.json) defines the local task commands and [.github/workflows/ci.yml](../.github/workflows/ci.yml) runs repository quality checks and behavioral test lanes in CI.

For the full layer matrix, host transport paths, and rule checks, see [architecture-overview.md](architecture/architecture-overview.md) and [layers.md](architecture/layers.md).

## Path of a real request

This traces one in-process headless prompt from CLI entry to model request and back to the client (measured by [bench/hops.mts](../bench/hops.mts) and guarded end-to-end by [parity/run.mjs](../parity/run.mjs)):

1. **Entry point**: [src/app/cli.ts](../src/app/cli.ts) parses CLI arguments (emitted by `pnpm build` to `dist/src/app/cli.js` and imported by `dist/cli.js`) and routes a headless run to [src/app/launch-headless.ts](../src/app/launch-headless.ts). Local launches default to the daemon path (`startTerm2Daemon` in [src/app/daemon/daemon.ts](../src/app/daemon/daemon.ts)) and fall back to the in-process host (`createDirectApplication` in [src/app/application.ts](../src/app/application.ts)) when the daemon cannot serve the launch or `--in-process` is requested.
2. **Command dispatch**: [src/clients/headless/direct.ts](../src/clients/headless/direct.ts) submits a `WireCommand` over `DirectConnection` ([src/host/in-process-direct.ts](../src/host/in-process-direct.ts)), which calls `applyDirectCommand` in [src/protocol/commands.ts](../src/protocol/commands.ts) to translate wire commands into `DirectSession` ([src/session/session.ts](../src/session/session.ts)) calls.
3. **Turn execution and external effects**: `Conversation` ([src/session/conversation.ts](../src/session/conversation.ts)) appends admission facts and starts a turn through [src/session/harness.ts](../src/session/harness.ts) into `@qduc/agent-core`. [src/session/conversation-turn.ts](../src/session/conversation-turn.ts) appends each accepted event's facts to the log before advancing the turn. Model requests flow through [src/model/provider.ts](../src/model/provider.ts) and tool executions run through `src/tools/` under session approval policy.
4. **Projection back to callers**: Accepted facts and live deltas reach the host as `DirectSessionUpdate`s; `DirectProjection` ([src/protocol/projection.ts](../src/protocol/projection.ts)) projects them into ordered `WireEvent`s for attached clients (TUI, headless, ACP, HTTP/web, control socket, Discord).

## Persisted state and error boundaries

- **Conversation persistence**: `src/session/` owns the append-only JSONL conversation log ([src/session/facts.ts](../src/session/facts.ts), [src/session/log.ts](../src/session/log.ts)) stored under `conversations-next`, and [src/session/replay.ts](../src/session/replay.ts) projects durable history, queue, and interaction state on reopen. The CLI refuses the reserved legacy `conversations` directory.
- **Settings persistence**: Pure schemas and defaults live in `src/config/`; settings file I/O and services live in `src/app/`.
- **Error surfaces**: Provider, tool, and approval failures are recorded as session facts or projected as wire events by `src/protocol/projection.ts`, where each client (`src/clients/`, `web-client/`) renders user-visible diagnostics and recovery actions.

## Public interfaces and boundary rules

- **Module interfaces and contracts**: See [src/delegation/README.md](../src/delegation/README.md) and [docs/contracts/README.md](contracts/README.md) (notably [09-rewrite-native-conversation.md](contracts/09-rewrite-native-conversation.md), [14-agent-wire-v2-server.md](contracts/14-agent-wire-v2-server.md), and [15-daemon-session-ownership.md](contracts/15-daemon-session-ownership.md)).
- **Dependency direction**: `src/` is organized into downward-only layers (`clients/` -> `host/` -> `protocol/` -> `delegation/` -> `session/` -> `engine/` -> `tools/` -> `model/`, with `config/` and `shared/` as pure leaves and `app/` as the composition root). Allowing upward or cross-layer imports couples host/transport policy to lower layers and breaks reuse of the runtime and single-fold session projection.
- **Reproducing boundary violations**:
  - `node scripts/check-layers.mjs` — enforces layer import direction and log-reader boundaries.
  - `node scripts/check-rules.mjs` — enforces one-fold projection, job names, runtime exports, unique basenames, and agent-doc path integrity.
  - `node scripts/check-reachability.mjs` — verifies runtime reachability from `src/app/cli.ts`.
  - `node scripts/check-complexity.mjs` and `node scripts/check-baselines.mjs` — enforce file/folder/edge budgets and reasoned deviations.
  - `node scripts/check-surface-parity.mjs` — guards terminal and web parity across app wiring, wire types, and browse-tab settings.
  - `node scripts/check-root.mjs` and `node scripts/check-no-unit-tests.mjs` — enforce root directory allowlist and testing policy.
