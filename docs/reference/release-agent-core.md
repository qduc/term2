# Releasing `@qduc/agent-core`

The turn harness lives in [`qduc/agent-runtime`, under `packages/core`](https://github.com/qduc/agent-runtime/tree/main/packages/core).
Term2 consumes a published prerelease through the exact runtime dependency in
[`package.json`](../../package.json). `src/session/harness.ts` adapts
Term2 sessions to that package.

Make runtime changes in the owning repository and follow its release workflow.
After the prerelease is available from npm, update Term2's manifest and lockfile
together and verify the affected journeys through Term2. Term2's publishing
workflow publishes only `@qduc/term2`.

## No context estimate (0.4.0-alpha.0)

Core no longer exports or uses a context estimator; see the
[decision](../decisions.md). Overflow repair no longer spends the three-attempt network
recovery budget, because a refused oversized request is an answer, not an outage. A
summary the provider refuses is split in half until it fits, so one long turn can be
summarized. The `before`/`after` estimates left the compaction events, which needs
`@qduc/agent-wire` 0.2.5. Older Term2 versions cannot read a log containing the new events.

## Measured compaction (0.3.0-alpha.6)

With [agent-runtime #24](https://github.com/qduc/agent-runtime/pull/24),
Term2 derives `compactionState.lastInput`
from completed main requests in the session log. Core uses that measurement for
routine compaction on the same provider and model, not the larger of measured
and estimated input. Tool output caps apply per call, not per round, so the
hard admission check still covers the full prepared request. An overflow repair
must reserve each summary dispatch separately from the main retry; otherwise
the provider boundary refuses the summary before it reaches the network.

The alpha.6 pin replaces the temporary alpha.5 patch.
`tests/cli/automatic-compaction.integration.test.ts` covers the trigger,
resume, hard admission and bounded overflow recovery through the built CLI.

## Withdrawable progress-only attempts (0.3.0-alpha.5)

Until `0.3.0-alpha.5` ([agent-runtime #23](https://github.com/qduc/agent-runtime/pull/23)),
a stream cut after the attempt had shown only reasoning deltas or unfinished tool-call
arguments counted as committed output, so recovery stopped and the turn failed; a cut
after visible text was rolled back and retried. Since alpha.5 any attempt without an
admitted item is withdrawable (an admitted item, such as a completed tool call, still
never is, so no tool runs twice), and the withdrawn-text event is skipped when there is
no partial text to settle. Term2 briefly carried this as a pnpm patch on alpha.4 and
dropped it with the alpha.5 pin. `tests/cli/network-recovery.integration.test.ts` covers
both cases through the built CLI.

## Retired unknown-model context patch

Term2 pinned `@qduc/agent-core@0.2.0-alpha.2` with a pnpm patch that backported
[agent-runtime PR #7](https://github.com/qduc/agent-runtime/pull/7), raising the
core's shared unknown-model scheduling assumption to 500,000 tokens. That made a
consumer's number the core's default, so the owner reverted PR #7
([#10](https://github.com/qduc/agent-runtime/pull/10)) and removed the core
default instead ([#11](https://github.com/qduc/agent-runtime/pull/11)).

From `0.2.0-alpha.3` the core exports no `DEFAULT_ASSUMED_CONTEXT_WINDOW`; its
planner schedules automatic compaction for an uncatalogued model from the host's
`Model.contextWindow`. Term2 owns its 500,000-token figure
(`UNKNOWN_MODEL_CONTEXT_WINDOW` in `src/model/provider.ts`) and supplies it as
`Model.contextWindow` for models without a catalogue capacity. Catalogue
capacities and explicit input ceilings remain authoritative; the assumption is
not a hard admission limit or evidence of provider capacity. The patch file and
its `patchedDependencies` entry are gone.

## Retired cache accounting bridge

The same alpha.2 patch also carried the owner-source cache usage and
context-price tier changes from owner commit
[`9b8a4dd`](https://github.com/qduc/agent-runtime/commit/9b8a4ddec731650264f6852be0548df8a6040c04)
in `qduc/agent-runtime`, derived from that owner's built `dist`. Those changes
were released in `0.2.0-alpha.3` (owner PR
[#8](https://github.com/qduc/agent-runtime/pull/8)). The published alpha.3
`dist` matched alpha.2 with the patch applied except for the PR #11 changes
above. Term2 adopted that release without the patch and has since advanced
the npm pin in `package.json`. The consumer still preserves raw write counts, supplies catalog
tiers and projects durable totals. Catalog costs remain estimates rounded to
integer micros per billable dimension, not provider invoice totals.
