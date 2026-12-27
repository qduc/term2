# Native provider boundary

The Chat Completions adapter uses `max_completion_tokens` when the SDK client's
actual endpoint hostname is `api.openai.com`. Other compatible endpoints retain
`max_tokens`, and a dialect can explicitly select its wire convention. A defined
caller limit in either spelling suppresses the inferred field, so an override
does not accidentally send both. An undefined option retains the requested cap.
This does not infer support from model-version
names or change reasoning settings, tools, or the Responses API.

The built-in OpenAI `gpt-6-luna` model declares tools with an initial
`additional_tools` input, followed by developer instructions. Its named reasoning
effort also travels in a `configuration_update` input. HTTP, unary requests and
WebSocket requests share this projection; other models and compatible providers
retain their existing request format. Tool schemas and implementations do not
change.

Response chaining remains enabled. Continuations send new input and the effort
update without repeating the initial tool/instruction prefix. Core continuity
compares the complete request envelope and drops the anchor when instructions,
tools or configuration change, so the next full request declares a fresh prefix.
An effort-only change is the exception described in the next section: the
envelope keeps its effort and the trailing update carries `conversationEffort`.

## Image input

The registry checks [image input support](../../docs/reference/agent-model-discovery.md#image-input)
before sending a turn. Text-only requests replace image parts in messages and
tool results with inline text, preserving their order and the surrounding
metadata. The saved session retains the originals. The same projection applies
to known text-only native compaction requests.

A recognized image capability refusal before the first model event permits
one text-only resend within the recovery budget. It reuses the prepared tool
results. Aborts, partial responses, size limits and unrelated invalid requests
do not trigger this fallback. The foreground session records an
`images_omitted` notice on first omission for a model in that session instance.

## Cache-preserving effort changes

Changing the top-level effort between requests rewrites the provider's prompt
cache from the first changed position (measured 2026-11-14; table and caveats in
`docs/research/model-effort-step-down-cache-economics.md`, addendum). Models that
accept an in-conversation effort item keep the cache when the change travels as
input instead. `effort-updates.ts` owns the contract.

**Off by default.** `agent.cachePreservingEffort` is `off` (every path sends
today's request), `first-party` (only a provider's own endpoint: OpenAI with no
`OPENAI_BASE_URL` override or host `api.openai.com`; Codex at its default
`chatgpt.com` host; an Anthropic-format custom provider with no base URL or host
`api.anthropic.com`) or `any-endpoint` (also base-URL overrides and
Anthropic-format gateways). It stays off because none of those direct endpoints
has been probed on real traffic; the owner turns it on per scope after probing.
A provider definition's `effortUpdateLevels(model, scope)` applies the endpoint
gate and the model list; the registry exposes the result as `Model.effortUpdates`.
OpenRouter (chat completions), Google, OpenCode and other compatible endpoints
declare nothing.

**Models.** Measured, through OpenRouter only: `gpt-6-luna` (Responses on Azure)
and `claude-haiku-5-5` (`/messages`, Anthropic upstream); `gpt-6.1-terra` was also
measured there but is not in the direct catalogue, so it is not listed. Enabled
from documentation only: `gpt-6-astra`, `gpt-6-sol`, `gpt-6.1-sol` (the "GPT-6 and
later" rule) and `claude-sonnet-5-5`. Other Claude models that support the
per-message form get a thinking budget rather than adaptive thinking from term2,
which the form does not accept. The core assumption behind the design is also
unmeasured: an earlier in-history item keeps governing later requests in which
the starting top-level effort is sent again. One weak Luna probe agreed; no
direct endpoint was checked.

**Mechanism.**

- Session (`session/effort-timeline.ts`) keeps the turn's top-level effort at the
  value of the first counted turn on the same model and puts an `effort_update`
  marker (a `provider_input` item) before each later turn whose recorded effort
  differs. Markers are derived, never history: they are rebuilt from each turn's
  `requestConfiguration` on every turn and after resume (so the cached prefix is
  rebuilt byte for byte), stripped from compaction output before it is logged,
  and stripped from any history that holds one. A compaction, rewind or rollover
  starts afresh: only turns admitted after it count, so the next turn's effort is
  the top-level value. An effort-only `configure` on a supported model keeps the
  live model objects and continuity checkpoint (`conversation-generation.ts`), so
  the Responses anchor survives.
- Before every request of a turn, `alignTurnEffort` checks that the effort in
  effect is the one the turn was admitted at; a marker lost mid-turn (an
  automatic compaction) or stale gives today's request for that call.
- Adapters: Responses and Codex render `configuration_update` (gpt-6-luna's
  trailing update carries the effort in effect); the Anthropic adapter turns the
  marker into a sentinel on the next user message and its fetch replaces each
  sentinel, wherever the AI SDK merged it, with
  `{"role":"system","content":[],"output_config":{"effort":...}}`, adding beta
  `mid-conversation-output-config-2026-07-01`. If a sentinel cannot be placed it
  sends today's request rather than failing. A caller that pins Anthropic
  thinking or effort in provider options gets today's request. Codex native
  compaction drops markers (the compact endpoint takes no effort).
- **Fallback** (`effort-fallback.ts`). If an endpoint refuses a request that carries
  a marker with an invalid-request error before any output, the registry retries
  that request once without markers, with the effective effort top-level. Any
  invalid-request error on such a request counts, including one the marker did
  not cause. The session log is the only record: the registry writes an
  `effort_updates_rejected` context fact as soon as it decides to retry, whether
  or not the retry succeeds, and asks the log (`ProviderRegistryDeps.effortUpdatesRejection`,
  wired in `app/application-runtime.ts`) before every request. So markers stay off
  for the rest of that session across registry rebuilds (`/effort`, `/model`) and
  after resume, and a new session starts with them on again. Session tells the
  user once, on the turn's end. A rejection that arrives after output has
  started is not retried and does not turn the mechanism off: the request fails
  like any other and the next change sends a marker again.
- Anything else gets today's request: the registry strips markers and sends the
  effective effort top-level (`withoutEffortUpdates`), and Session declines an
  unsupported level, a default (`null`) effort, or a turn whose effort it cannot
  place. With the setting off, and with it on but effort never changed, requests
  are unchanged on the wire (`parity/run.mjs check`; verifier byte comparison).

Evidence: `scripts/provider-black-box/effort-change.blackbox.ts` (mock provider:
default off, scope gate, GPT-6 anchor and resume, pre-GPT-6, compaction, Claude
prefix and resume, unanswered turn, fallback on both paths, and a retry that also
fails still turning markers off across a registry rebuild and resume). Not verified on
real traffic: the direct OpenAI, Codex and Anthropic endpoints, Codex acceptance
of `configuration_update` at all, and the in-history persistence assumption.

`createProviderRegistry` in `provider.ts` implements the native `ModelRegistry`
contract from `index.ts` using registered source streamed-model factories. It
owns request/item translation; the engine owns recovery admission and history.

Known catalogue context windows take precedence. For an uncatalogued model,
Term2 sets `Model.contextWindow` to its own 500,000-token scheduling assumption
(`UNKNOWN_MODEL_CONTEXT_WINDOW` in `provider.ts`); the core has no default of its
own and uses that value only to schedule automatic compaction. The model acquires
no `catalogContextWindow` and no hard admission limit. Explicit host input
ceilings still apply.

`provider.ts` owns the physical async iterator, per-pull request scope, dispatch
notification and cancellation. `providers/runtime/model-events.ts` projects each received
provider event synchronously and verifies terminal completion. Projection state
is separate for each physical attempt; usage, completed tool metadata and final
continuation remain in their original order. A mapper that drove the provider
through another async generator, together with a separate scope iterator wrapper,
added two long-lived module boundaries to the measured dispatch path. Keeping
iteration at the registry boundary avoids that extra chain. Event conversion
and request identity retain their separate owners.

Provider-side compaction rejection state belongs to one turn's recovery budget.
Retries within that turn share it, while concurrent turns do not. A later turn
may try compaction again, including when a previous turn found it unsupported.
Direct model requests without a recovery budget have independent state per call.

## Retry ownership

Custom OpenAI-compatible and OpenCode Chat/Responses clients disable SDK retries.
Their enclosing `RetryingModel` or `physicalModelStream` owns recovery; requests
with an engine recovery reservation return each failed HTTP attempt to the
engine before another dispatch. Reading `agent.retryAttempts` inside those SDK
clients previously multiplied standalone exhaustion from three to nine POSTs
when two retries were configured, and hid three POSTs inside one engine dispatch.
`tests/model/custom-provider-retries.integration.test.ts` reproduces this over
loopback HTTP and checks explicit recovery with updated instructions. HTTP request
counts establish retry ownership, not billable token savings or model task quality.
Actual OpenAI SDK HTTP 408/409 errors remain retryable in the shared classifier;
generic vendor status objects keep their existing policy. Server SDK retry hints
do not bypass Term2's authentication, invalid-request or long-delay refusal.
Missing stream terminals are live adapter evidence: shared readers report the
missing protocol marker, and Responses WebSocket readers retain the close code
separately from log copy. Provider rejection text does not establish an observed
missing terminal. Recovery still distinguishes interrupted delivery from a
provably unsent or ambiguous request; the persisted error remains portable.

`toModelFailure` gives the same `connection_interrupted` evidence to three other
ways a started stream ends early: undici's mid-body `TypeError: terminated` (a reset,
dropped link or proxy cut), an OpenAI-SDK in-band error frame whose code or type is
transient (`overloaded`, `server_error`, `api_error`, ...; those are also retryable
before any output), and, from the chat-completions reader, a frame the SDK could not
parse (`missingStreamTerminal('malformed_frame')`). The generation guard's
`stream_inactivity` trip joins them one layer up (`asRecoverableStall`), once in a row:
a stall on a request that was already a recovery dispatch stays terminal. A quota or
balance frame never gets the evidence. The SDK's
`Connection error.` and `terminated` messages are reworded as "Could not reach the
model provider (...)" and "The connection to the model provider dropped while the
response was streaming (...)". `tests/cli/network-recovery.integration.test.ts`
drives each fault through the built CLI.

## Anthropic prompt caching

Native Anthropic requests mark the last function-tool definition for a five-minute
cache, in addition to the existing system/user/tool-message breakpoints. This
makes the stable tool prefix eligible for reuse when later system context changes;
it does not guarantee a provider cache hit or lower total task cost. Schemas,
descriptions, execution and approval behavior are unchanged. The adapter skips
the added tool mark when a caller supplies tool or automatic cache controls,
message marks already fill the four-breakpoint allowance, or a later message
uses a one-hour TTL (Anthropic requires longer-lived caches before shorter ones).
Nonmatching models retain their existing behavior.

## Explicit request affinity

`ModelRequest.affinity` supplies logical history, prefix-cache and routing keys.
`createProviderRegistry` binds each request to its own provider context service,
including every async iterator step and native compaction. It never reads the
host's ambient session for provider identity. It retains the host's non-affinity
traffic metadata (start time, mode, trace ID, first-message preview and diagnostic
markers); the application's LoggingService keeps its own attribution scope. Calls without affinity receive an
independent identity per invocation; retries within that invocation retain it.

Term2 supplies root identity in `app/application-models.ts`, including native
compaction, and uses separate branch, approval-evaluator and verifier keys.
Provider adapters preserve their existing ambient-context fallback for direct
streamed-model callers; the registry always supplies explicit request scope.
Grok, OpenCode and Codex routing prefer that scope's routing key. OpenAI Responses
and Codex request bodies receive the explicit cache key where supported.

The loopback HTTP coverage in `tests/model/provider-affinity.integration.test.ts`
checks actual adapter request bodies/headers, all three OpenCode protocols,
concurrent conflicting ambient scopes, unscoped calls, advisory requests and native
compaction. Codex WebSocket identity is exercised over an injected HTTP transport;
that check does not cover a live WebSocket handshake.

## Provider ownership and registration

A Model registry owns its provider-definition snapshot, per-model transports,
request scopes and compaction rejection state. OpenAI/Codex factories return fresh
instances; their old process-wide caches are removed. Grok's version memo belongs
to its fetch middleware. Physical dispatch observers are explicit runtime
callbacks, and WebSocket send evidence is non-enumerable request-owned metadata.
The inactive ambient prefix-binding scope had no production producer; lifecycle
capture retains its previous `not_prepared` result.

Default registries load built-ins and custom provider entries from **their own
settings**. They do not inherit the process-global runtime registration table.
Existing callers that register a provider directly must pass their source registry:

```ts
import { createProviderRegistry as createSourceRegistry } from './providers/registry.js';
import { createProviderRegistry } from './provider.js';

const providers = createSourceRegistry();
providers.registerProvider(myProviderDefinition);
const models = createProviderRegistry({ settings, logger, providers });
```

The documented source registry's `registerProvider`, `upsertProvider` and
`unregisterProvider` APIs still work. Changes affect the next Model registry
created from that source; existing Model registries retain their definition
snapshot. A caller deliberately using the legacy global registration functions
can inject `{ getAllProviders }` explicitly. Term2's normal settings-based provider
configuration requires no migration. This boundary keeps two hosts with the same
custom provider ID and different endpoints independent.

## OAuth account ownership

Each provider Model registry owns its active-account map by default and exposes
`sessionAccount(providerId)` for host display and continuity policy. Its token
managers receive that map; token managers created directly own independent maps
unless their caller explicitly supplies one. A host may retain one store across
all authorized model registries of a logical session. Token managers consult that
shared pin before the credential selection, including after model or transport changes.
There is no process-wide active-account
projection. Selecting another stored account still changes the credential store's
selection, while existing token-manager instances retain their authenticated pin.

Term2's runtime record exposes the current root registry's account getter. The
attached TUI session ID selects that getter for account labels and removal notices;
configured generations replace it alongside their root model registry while
retaining the same session pin store. Advisory registries share the authentication
pin; their history, cache and transport state stay separate. Removing a pinned
account permits fallback to the selected surviving account. Account lists outside a running session report
stored selection without claiming an account is in use.

`OAuthAccountRefreshCoordinator` belongs to the application's credential owner.
Term2 shares one coordinator across its distinct session pin stores. Refreshes
queue by provider, credential-file path and account ID. Fresh credentials bypass
the queue, so a stalled account cannot block another account's reads or refreshes.
Each admitted manager rereads its pin and token freshness; a removed pin releases
its admission before acquiring the fallback account. A waiting session uses the
credential already rotated by its predecessor. Requests on the same manager
still coalesce, and a failure releases admission for a later retry. Refresh HTTP
requests time out after 30 seconds. Cancelling a caller stops its wait promptly;
an admitted rotation continues within that timeout to persist its one-use token.

A host constructing several registries directly can use the same ownership:

```ts
const refreshes = new OAuthAccountRefreshCoordinator();
const firstSession = createSessionAccountStore(refreshes);
const secondSession = createSessionAccountStore(refreshes);
const models = createProviderRegistry({ settings, logger, sessionAccountStore: firstSession });
```

Independent application instances/processes need credential-store coordination
when they share one physical credential file. This coordinator's lifetime is its
explicit application owner; the existing post-refresh stale-write checks remain.
Within one process, checking account existence and persisting refreshed tokens are
synchronous, so signing out during an in-flight refresh cannot recreate that
account. These checks do not provide an atomic transaction across processes.

`tests/model/oauth-account-ownership.integration.test.ts` exercises actual temporary
credential files through token managers, two registries and the TUI menu adapter,
including selected-account versus authenticated-account differences.
`tests/model/oauth-refresh.integration.test.ts` sends actual HTTP requests to a
loopback endpoint that consumes each refresh token once. It covers both providers,
same-session and separate-session ownership, advisory requests, account isolation,
failed-refresh recovery, independent-account liveness, cancelled waiters,
removed-account fallback and timeout recovery.

## Foreign native compaction

`history-compatibility.ts` retains the legacy input planner's lane/source check:
a foreign native compaction item is a hard refusal, because dropping it can lose
the history it replaced. Foreign reasoning alone remains droppable. Session checks
new submissions before accepting queue/turn facts, preserving the rejected draft
and allowing a switch back. The provider stream and native compact boundaries
also check before dispatch, covering auxiliary calls and non-queue callers.
Duplicate submission receipts remain valid without accepting or sending new input.
The check unwraps `provider_input` before interpreting native opaque envelopes or
markers. `historyToInput` in `provider-items.ts` applies it before either stream
or compact translation, rather than dropping foreign compaction later in an adapter.

## Flex service tier

For the built-in OpenAI provider advertising `supportsFlexServiceTier`,
`toProviderRequest` applies `agent.useFlexServiceTier` only when neither
top-level `providerOptions.service_tier` nor `extraBody.service_tier` is supplied.
The implicit flex selection must reach `extraBody.service_tier`: the shared
OpenAI Responses `requestBody` spreads that object onto the HTTP body, not the
top-level provider options. The source agent factory also supplies its flex
selection at the top level. `toProviderRequest` therefore hands any top-level
`service_tier` to `extraBody` when that body has no explicit tier. Normalizing
only the setting-derived branch misses real CLI requests because the factory's
top-level selection already suppresses that branch. Other providers, including
runtime-defined OpenAI-compatible endpoints, do not receive this implicit tier.

Explicit extra-body fields retain precedence over the top-level tier and the
implicit setting. This adapter promotes only `service_tier`, not arbitrary
top-level provider options, into wire fields on this capability-gated path.
An engine-requested `useStandardServiceTier` overrides both tier locations with
the OpenAI wire enum `default`, retaining unrelated extra-body fields.

Verification must capture the real Responses POST after loading the stored
setting through the built application, not merely inspect translated options:
setting-off, setting-on, unsupported-provider and 503-to-default recovery are
distinct controls. Explicit overrides additionally need a `ModelRegistry` probe
because the CLI does not expose request provider options.

## Anthropic reasoning

The Anthropic-format adapter uses adaptive thinking for `claude-haiku-5-5`,
`claude-sonnet-5-5`, and their dated model IDs when the user requests a named
thinking effort. These models reject the older fixed-token `thinking.type: enabled` format. Adaptive
requests pass the effort through the SDK's Anthropic `effort` option; `minimal`
maps to `low`, the lowest adaptive level. Explicit provider thinking and effort
options retain precedence. Unspecified effort retains the existing provider
defaults, and other models retain their fixed thinking budgets.

Adaptive thinking does not add a separate thinking budget to the requested
output ceiling. The model's reasoning and answer share that ceiling.

## Cache usage and prices

Native Responses HTTP and WebSocket streams emit a separate accounting-only
usage event before rejecting a provider `response.failed` or `response.incomplete`
frame that contains complete input/output usage. The registry forwards it as
ordinary usage without emitting completed output, tool items, or a successful
terminal event. The core can therefore settle the failed attempt's cost instead
of marking reported usage missing. Successful completions keep their existing
single usage event; absent, invalid, or partial failure usage remains unknown.
The unary API still rejects failed/incomplete responses without returning a
completion payload.

Provider adapters emit total input including cache reads and creation in
`StreamedModelUsage.inputTokens`. `toUsage` preserves optional cache-write and
one-hour-write counters across the public core boundary. Native Responses reads
`input_tokens_details.cache_write_tokens`; Anthropic's SDK supplies total input
and preserves native cache TTL subsets in raw usage. One-hour writes use native
Anthropic's documented 2×input price; the core requires that rate explicitly.

Core cost facts use the historical `NormalizedUsage` convention: prompt tokens
include reads but exclude separately counted creation. Billable dimensions and
context thresholds therefore include creation exactly once. The app carries
whole-request context-price tiers from pi-ai; thresholds are strict `>` and all
input, read, write and output rates change together. Provider-reported charges
remain authoritative. Displayed input totals include creation.

Provider usage frames are priced by `reportedUsageCost`
(`src/shared/cost/model-cost.ts`). An OpenRouter bring-your-own-key frame
(`is_byok: true`) reports only OpenRouter's fee in `cost`, often 0, and the
upstream provider's charge in `cost_details.upstream_inference_cost`; the
request is priced at their sum. Reading `cost` alone recorded those requests
as an exact $0, so run summaries showed nothing and a run-budget cost ceiling
never fired. Without BYOK both fields describe the same charge (recorded
`is_byok: false` frames in `fixtures/openrouter` show `cost` ≈ upstream), so
`cost` alone is used and adding them would double count. A frame with no `cost`
falls back to the upstream figure. A BYOK frame without a usable upstream figure
is not priced from the frame (the catalog estimate or unpriced state applies),
and negative or non-finite values are unusable. The AI SDK adapters
(`extractAiSdkCostUsd`) and the decision-shadow client apply the same rule, since
a custom Anthropic-type provider pointed at a gateway can carry these fields.

The current catalog preserves pi-ai 1.3.0 model capacities and base prices and
supplements matching-rate context tiers from the recorded pi-ai 1.5.2 snapshot.
A changed-rate OpenRouter `~openai/gpt-terra-latest` entry retains its old snapshot
price rather than mixing old base and newer context rates. `catalog:update`
regenerates tiers from whichever pi-ai data snapshot it is given.

## Google reasoning controls

The native Google adapter sends `thinkingLevel` for Gemini 3 Flash, 3.x Pro/Flash and
Gemini 4 or later model IDs, including the optional `models/` prefix. Named
low/medium/high efforts retain their names; minimal uses low conservatively
because support for minimal varies by model, and xhigh uses high. A caller can
select model-specific minimal support through explicit `thinkingConfig`. Older and unrecognized model IDs retain the existing token-budget
mapping. Explicit `google.thinkingConfig` remains caller-owned, and requests
without a named effort do not acquire an automatic thinking configuration.
The adapter does not infer capabilities from mutable `latest` aliases.
