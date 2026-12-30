# Source ledger

Salvaged from the ChatForge checkout at
`~/chat-term2-integration/chat` (absolute:
`/home/qduc/chat-term2-integration/chat`), branch `integration/v1-chat`,
commit `ae398a4`. Everything under `components/term2/`, `components/Term2Entry.tsx`,
`components/ChatHeader.tsx`, `contexts/`, `hooks/useTerm2Session.ts` (since deleted; its body is
`lib/term2/shell/open-session.ts`),
`lib/api/term2.ts`, `lib/term2/`, `lib/http.ts`, `lib/storage.ts`,
`lib/streaming.ts` originates there.

## Server-side ports (from ChatForge backend)

- `lib/server/term2-gateway-client.js` — verbatim port of
  `backend/src/lib/term2GatewayClient.js` (@ `ae398a4`). Deliberate deviations:
  - Config sourcing: ChatForge's `config.term2Gateway` singleton replaced by
    `lib/server/gateway-config.js` reading `TERM2_*` env vars. Issuer default is
    `chatforge-bff` because that is the gateway's `DEFAULT_SERVE_ISSUER`.
  - `logger.warn` transport-failure logging dropped (no logger in this client).
  - `createAgentAssertion` no longer defaults issuer/audience/keyId from ChatForge
    config; they are always passed by `issueAssertion`.
  - Exported singleton unchanged (`term2GatewayClient`).

## Behavioral deviations from ChatForge's BFF (backend/src/routes/agentGateway.js)

Prototype scope (create-session, SSE, message send, approval) only:

- Gateway event-stream and JSON responses pass through byte/shape-identical; the
  BFF's opaque cursor HMAC rewriting is dropped — gateway cursors reach the
  browser as-is.
- The BFF's workspace-grant projection, rollout admission, telemetry, and
  multi-user auth are not ported. Identity is the single
  `TERM2_LOCAL_OWNER_USER_ID` (default `local-owner`).
- Session→workspace bindings are kept as an in-memory map
  (`lib/server/session-bindings.js`), refilled from `session_list` on miss —
  functionally equivalent to the BFF's `sessionWorkspaceStore` +
  `workspaceForSession` minus its projection dependence.
- Route validators are simplified from the BFF's (`hasOnlyKeys` checks kept for
  session create/message/interaction; length limits loosened to 1MB).
- Routes not exercised by the prototype flow are not implemented (settings,
  credentials, OAuth, commands, abort, session config, term2 local-control).

## Frontend slice deviations

### Conversation editor

`components/term2/editor/ConversationMenu.tsx` opens the editor for the current chat. The chat stays mounted to retain scroll and unsent input. The editor's selection and disclosure state belong to `EditorWorkspace`. Only content changes enter `lib/term2/conversation-editor/draft.ts` history. `projectDraft` suppresses changes under removed ancestors, validates user input and computes cache feedback from the server's model order.

`EditorSession` in `lib/term2/conversation-editor/session.ts` loads the revision, submits net changes and handles lookup and retry. It keeps only a request ID per source in tab storage. A pending operation appears under **Check edited conversation** after reload. Only an acknowledged fork opens a new chat through the shell. The original remains navigable through the authorized parent link. The existing Edit & Retry path is independent.

Two interruption cases are easy to miss. Access can be revoked after publication, so a refused lookup keeps the request ID and Retry checks it again. A retry can resubmit the same changes only after the server confirms the operation is missing. Also, the App Router can unmount the editor before its own `popstate` listener runs. The client installs `protectHistoryTraversal` before hydration. The editor registers its discard prompt only while mounted. Browser flows cover both dismissing and accepting Back, and recovering after repeated lookup refusals.

### Other changes

- `contexts/AuthContext.tsx` — replaced with a fixed local-owner stub
  (`useAuth()` shape preserved, no login flow).
- `components/ChatHeader.tsx` — model selector, tabbed-select type, and auth
  button pruned; props kept for call-site compatibility.
- `components/term2/flags.ts` — `isTerm2UiEnabled()` defaults on (env can
  disable with `NEXT_PUBLIC_TERM2_UI_ENABLED=false`).
- `components/Term2Entry.tsx` — the legacy `ChatV2` default branch is removed;
  the app always renders the term2 session shell.
- `app/layout.tsx`, `app/page.tsx`, `package.json` — new (Next 16 app shell,
  deps pruned to slice usage).

## Versioned wire consumer migration

The original provenance above describes the salvaged baseline, not today's full
feature surface. The local M6 browser/BFF source targets explicit agent-wire-v2;
see [WIRE.md](WIRE.md) for the v1/v2 ledger, exact shared-source dependency,
configuration receipt/discovery distinction, migration and activation limits.
This is not evidence that the independently maintained ChatForge consumer has
migrated, or that the unbuilt 0.2.0 shared source is already installed here.

## Browser module public interface and ownership

This section is the maintained public-interface map for the **browser/BFF
module**, beyond the version-specific [wire contract](WIRE.md). M6 entries are
source targets, not activated or verified support. Maintain this section when
changing exported UI/hook/facade contracts, HTTP entry points, trust/ownership
boundaries, compatibility or recovery limits; keep WIRE.md aligned when their
wire semantics change. Shared rule provenance is agent-runtime ORIGINAL
`67d3cba8151d83eee851a9eb5638e27e6f193f64` (parent option-B docs
`c01d054a253bb2451c2cb8bc9e4bcc6ea37375d6`); this browser module applies the
same user requirement without changing another owner's instructions.
Tiny internal helpers do not need separate boilerplate
documents. TypeScript exports establish the exact signatures; the map explains
who may use them and what they own.

The settings catalogs assign semantic `groupId`s to rows; `settings-groups.ts`
defines those IDs and their display copy. Settings and Models render grouped rows
in first-appearance order, using the IDs rather than heading text as identity.
For server rows, the browser opts in to built-in reset metadata on settings
reads and writes; the gateway projects each allowed reset target from
the settings owner alongside the effective value. `defaultValue: null` means
unset; omission means no target was projected. The browser uses that target
for modification and reset UI, and keeps appearance defaults browser-owned.

### Entry points and caller responsibilities

| Surface | Public contract / ownership |
| --- | --- |
| `lib/term2/shell/session-edits.ts#SessionEdits` | `OpenSession.edits` owns `state` (saved full request, busy/error and definitive-settlement feedback), `open`, `submit`, `recover` and `dismiss`. A complete keyed edit is reserved through `pending-edits.ts` before sending one native `edit-retry` command; there is no separate destructive rewind and submission. IndexedDB `add` protects another tab's intent, deletion compares its request ID, and storage failure refuses before effects. Unknown/pending responses retain the same request across reload; `SavedEdit` offers explicit review and continuation, never automatic replay. Native receipts remain authoritative for accepted/rejected/interrupted outcomes. |
| `components/term2/UserContent.tsx#UserContent` | Renders native text/image parts, not synthetic summary markers. A bounded responsive gallery sits above the caption. Shared `ImagePreview` opens an inline-data-only, contain-fit dialog from message images or composer thumbnails, with keyboard dismissal/focus handling delegated to the shared dialog. Composer removal is separate from enlargement. Inline message editing stages removal of original images until Send; Cancel leaves the message unchanged. `resendFromTurn(turnId, text?, retainedImageIndexes?)` preserves actual native text and selected image bytes through the keyed operation. |
| `components/term2/SessionShell.tsx#SessionShell` | UI entry with `initialSessionId:string|null`, optional `authUserId:string|null`, optional packaged `homeFolder:string`, optional `allowWrite:boolean`, and the settings page's URL state `settingsSection`/`settingsProvider:string|null` (from `?settings=`/`?provider=`, read by `Term2Entry`). Layout only: it builds the `ShellEnv` and arranges the regions under `components/term2/shell/` (sidebar, settings page, chat column with header, welcome checklist, notices, turns, live status, pending interaction, diagnostics and the dock with the composer; tasks panel; provider, folder, help, rewind and context dialogs) in today's DOM order. `authUserId` is a UI reset signal, not gateway authorization. The packaged page supplies its home folder as a starting point for browsing and whether the launcher was started with `--allow-write`; folder validation, selection and access checks still go through the gateway. The context dialog (`ContextDialog.tsx`) sets what a new chat's model gets: instructions, the blocks Term2 adds around them, and tools; on a started chat the same dialog is read-only and shows the current system prompt from session configuration. The draft shares one server-side assembly for the full prompt and its live token count, which includes upfront tool definitions and labels fallback tokenizer estimates. Toggle help compares that same draft with just one option flipped and fetches the comparison only while its popover is open. The Manage presets panel edits browser storage separately from applying changes to the draft. Browser-local presets, including built-in Default and Freehand, and the import of the older `term2.web.instructionPresets` live in `lib/term2/context-presets.ts`. The `+` menu offers the presets on a draft; one composer pill names a chat that differs from the default. Built-in Freehand explicitly switches off non-shell groups, Tool scripting, Goals and Rollover; shell still follows Settings and host policy. |
| `components/term2/shell/ShellContext.tsx#Term2ShellProvider` | Owns one `ShellRuntime` for the page's life and starts/stops it on mount; renders `ShellFeeds` (the only effects that dispatch: address bar, first mount, user change, first send, notice drain, status line) and `PageEffects` (tab title, notifications, visibility dataset, animation heartbeat, Cmd/Ctrl+K). The context value is the runtime and the env, never state. Components read with `useShellState`, `useSessionView`, `useChatFacts` (selector plus optional equality; pass `shallowEqual` from `lib/term2/store.ts` for an object) or `useStoreSelector` on a data store, and write with `shell.dispatch(action)` or `shell.ops.<name>()`. Leaves outside `shell/` (settings page, dialogs, usage chip) reach the data layer with `useServerData()`. Static rules (`scripts/gates/web-shell-rules.mjs`): no state setter or dispatch directly in an effect body here (ceiling for `ShellFeeds.tsx` in `scripts/rule-baseline.json`); no component or hook imports `lib/api/term2` (three recorded exceptions: the folder browser, the saved-folder menu, the diagnostics configure panel); only `shell-commands.ts` imports `lib/term2/chat-navigation.ts`. `@` suggestions use session-scoped listing for persisted chats and workspace-scoped listing for drafts; opening suggestions does not create a chat. |
| `lib/term2/shell/shell-runtime.ts#createShellRuntime` | No React. `ShellRuntime`: `store` (the machine's state) and `dispatch` (runs `step`, re-points `session` when the open chat changes before listeners are told, persists and restores durable composer drafts through `lib/term2/composer-drafts.ts`, then runs each command through `shell-commands.ts`, the one command runner); `session` (`OpenSession`); `data` (`ServerData`); `prefs` (browser preferences and prompt history); `drafts` (durable per-thread and new-chat composer drafts: text and armed skill in `localStorage`, image attachments in an in-memory cache + `IndexedDB`); `facts` (every derived value, `chat-facts.ts`, recomputed only when an input changes identity); `ops` (multi-step actions: send, retry, resend from a turn, rewind, apply or stage config, new chat, folder changes, images, skills, provider setup); `composer` (a handle the composer sets while mounted); `start`/`stop`. The chat list is re-read when the open chat enters or leaves a live status and when the sidebar opens, so its per-thread dot follows a turn and catches chats running in other tabs; a quiet page never polls. |
| `lib/term2/shell/open-session.ts#OpenSession` | No React. The open chat's `Term2SessionStore` (stream lifecycle, accepted checkpoint, reconnect), its view as a store (`NO_SESSION` when none), and the requests that act on it: `submit`, `invokeCommand`, `manageQueue`, `controlTask`, `rewind` (with `forResend`), `abort`, `resolveInteraction`, `refresh`, `frames`. Feedback (`submitError`, command notice, pending command) is keyed by session, so work still in flight for the previous chat never speaks for the one now open. Message submission is disabled until the chat is connected, running or interrupted (`canSubmitSessionMessage`). |
| `lib/term2/chat-navigation.ts#openChat` | No React. The writes that put the open chat into the address bar: `openChat`, `leaveChat`, `forgetChatSilently`. Only the shell's command runner imports it (rule `web-chat-navigation`), so every change of chat is a machine transition first. The settings parameters are written by `lib/term2/navigation.ts`. |
| `lib/term2/data/server-data.ts#createServerData` | No React. Settings projection, model catalog, skills, the `@` file listing (keyed by scope), saved folders, the chat list, the open chat's rewind points (keyed by chat, re-read on each use), provider catalog, workspace-scoped MCP configuration, and assistant-instruction preview. The preview resource key includes workspace, settings revision, model and sorted tool overrides; it uses the common `Resource` latest-response rule. The other resources share one state shape (`data`, `loading`, `refreshing`, `loaded`, `error`, `key`) and one late-response rule (only the request started last installs data or clears the flags; a request for another key empties the value; `set`/`update` install a local value without cancelling, `replace` installs a write's answer over every request in flight), checked by the generated property `web.resource-latest-wins`. Also folder details from this page load's folder picks, chat insert/title patch and the next chat page. `writeSettings` is one queue (`settings-writer.ts`): one write at a time against the revision held when its turn comes; either answer is installed with `replace`, so a read sent before it cannot put old values back; after a conflict the server's projection is installed and the write rejects (checked by `web.settings-writes-in-order`). `providers.*` (provider, credential and sign-in writes) re-read settings, then the model list, before resolving (`providersChanged`). The model resource's `refresh(provider?)` uses the same latest-response rule: omitting `provider` refreshes every provider, while a provider ID refreshes only that provider and reads other providers only from their last-known caches, retaining every available cached model. A screen that asks each time it opens uses `hooks/useLoadOnOpen.ts`: loading until its own request answers. The open chat's config is not here: it stays in the machine under the tag rule. |
| `components/term2/settings/SettingsPage.tsx#SettingsPage` | Full-page settings that replaces the chat view while `?settings=<section>` is present (the chat stays mounted, hidden). The shell opens it with `pushState` (so Back returns to the chat), moves between sections and providers with `replaceState`, and `onClose` either goes back or drops the parameters. It reads and writes the page's one settings projection, `data.settings` (props have no `onLoaded`/`onModelsChanged`), staying on its loading line until this opening's read answers, then showing that read until the store installs something newer (installing it when the store is still empty, so writes have a revision); settings writes go through `data.writeSettings`, provider, credential and sign-in writes through `data.providers`, and presets through `data.providerCatalog`. Which projection keys appear, in which section, with what labels, units and search keywords is data in `settings/settings-catalog.ts`; keys it does not describe are not shown. Browser-only preferences (theme, tool display, notifications, diagnostics) arrive as props. API keys are write-only: the page never receives or shows a stored secret. Editing a custom provider pre-fills its API format and display-safe base URL; leaving the key blank keeps the stored key. |
| `lib/term2/shell-machine.ts#step` | Pure `step(state, action) → { state, commands }`, no React or I/O. State is user intent: the open chat (changed only by `URL_CHANGED`, from the address bar), a `generation` bumped on every change of what the page shows, the chosen folder, a draft with model/tool config and tagged inherited/custom assistant instructions plus its first send, the open chat's config, staged model/effort, the composer (`input`, attachments, armed skill, history position, palette), notices (resend/config/attachment), the message on its way, the transcript pin, the background-notice drain boundary, the panels (running tasks, sidebar, dialog, skills picker; the sidebar is `null` until the page's first mount measures the screen, so the server render and first paint leave it to CSS: open on wide screens, closed on small ones), per-chat intent (`configApply`, `retryError`, `retryDraft`, cleared whenever `generation` moves) and the page's error banner (`pageError`, page-level). The editor buffer stays local; Apply changes only draft intent, and first-send creation carries it into the session without dropping it on a failed create/configure retry. Types live in `shell-state.ts`, re-exported here. `CHAT_PICKED`, `NEW_DRAFT`, `DRAFT_DISCARDED` and `USER_CHANGED` move the address bar through the `navigate` command (`history: 'replace'` for a user change, which the runner reports back itself). Commands carry `{ sessionId, generation }` and result actions echo it; `step` drops a result whose tag is no longer current. Rules: a chat change empties the composer and notices except a draft's handoff to the chat it created; staged picks apply before a message that starts a turn; one message on its way at a time (Send in a chat takes the place of that chat's first message from the draft while it still waits); a refused Edit/Retry puts its text back with the resend notice; drain once per accepted boundary plus one re-ask after a busy or failed answer; only the user opens or closes the running tasks panel and the sidebar; draft-only dialogs close when the chat on screen changes. Checked by the generated property `shell.machine-rules` (`scripts/generated-verification/shell.mjs`). |
| `lib/api/term2.ts#term2Client` | Browser HTTP facade, typed parsers and domain errors. Settings and session-configuration response parsing lives in `term2-settings-responses.ts`, using shared response primitives and the single `Term2ApiError` class in `term2-response.ts`; the facade retains its public re-exports and outgoing request guards. Calls local BFF paths, not provider endpoints or the Unix socket directly. `listModels({ refresh, provider })` sends the optional provider scope with `refresh=1`. Workspace file listing (`listWorkspaceFiles`) and `previewAssistantInstructions` are workspace-grant scoped and do not create a session; preview uses a keyed model/tool configuration and returns the exact composed instructions. `createSession(workspaceId, options?)` carries the instruction choice and initial tool switches together so a sidebar reopen cannot skip those switches if later model/effort/approval setup fails. Omitted values use inherited instructions and settings. Session file listing remains session-scoped. Optional `AbortSignal` is propagated; facade requests disable generic automatic HTTP retries. Stream retry ownership belongs to the session store; original configure-command retry belongs to its caller. |
| `lib/api/term2-mcp.ts#term2McpClient` | Workspace-scoped MCP list/write/remove/login facade. It validates safe server projections and OAuth URLs, sends environment/header patches without reading stored secret values, and uses the same local BFF and no-automatic-retry rules as the other facades. |
| `components/term2/settings/McpSection.tsx#McpSection` | Workspace selector and server list/detail editor for stdio, HTTP and SSE. Shows provenance, connection state and tool count; edits command/arguments/cwd/environment for stdio and URL/headers/OAuth metadata for HTTP/SSE. Existing env/header values are hidden, omitted patches preserve them, and removal has confirmation. Project entries are read-only; stdio is explicitly identified as running outside the chat sandbox. OAuth returns an authorization link for the user to open. |
| `lib/api/term2.ts#term2Client.conversationEditor(sessionId, request, signal?)` | Posts the [shared editor request](../src/shared/contracts/conversation-editor.ts) to `/api/agent/sessions/:id/conversation-editor`. The gateway authenticates every request against the source workspace. The browser checks the result against the request kind in `term2-editor-response.ts`. An interrupted commit can be looked up with the same UUID, without resending a transcript. Session configuration includes `editedFrom` when the immediate parent is accessible. |
| `components/term2/SessionConfig.tsx#SessionConfig` | Receives optional session/config/settings plus `onDiscovered`, `onCreateNewSession`, and reauthentication state. Session-keyed UI owns the mounted original configure request/retry handle (model, reasoning effort, mode, and `approvalMode`). `onDiscovered` supplies current discovery only, not an original receipt. |
| `lib/term2/types.ts#Term2SessionView` | Read model consumed by shell/evidence UI: root turns/status (including chronological `items` for interleaved reasoning, text, and tool executions), nullable interaction, accepted checkpoint, separate hydration and native public state, actual branch views, accepted evidence and connection-local live observations. It is not provider history, a billing accumulator or a new persisted session format. |

`SessionList` shows one sidebar view at a time: Recent (all loaded chats in last-human-message order)
or Folders (the same loaded chats grouped by workspace, with folder collapse and management). Both can load
older chats. Search temporarily replaces either list with matches across the loaded chats; clearing it restores
the selected view. Switching views does not navigate the open conversation.

While a selected chat's first snapshot loads, `OpenSession.previousView` retains the last loaded view for a
frozen, inert transcript. Actions and session state still use the selected chat. A snapshot, terminal load
error, or navigation to a draft removes the retained transcript from display; rapid switches retain the last
loaded view until the latest selection is ready.

The transcript renders recorded background completion notices in causal order: mid-turn injected deliveries
render inside the turn timeline after the row they followed (`WireNoticeDelivery.after`, placed by `present.ts`),
pre-turn deliveries (`drain` / `reopened`) render before the turn that received them, and undelivered notices
render at the end while no visible delivery turn exists. It shows the task's recorded outcome and, when
available, its result in expandable details; the notices survive reload independently of the task panel.
Concise mode groups a completion with touching tool calls on either side, preserving their order inside the
group. A user or assistant message breaks the group. Background failures keep a visible count in the collapsed
summary; their details stay inside. Standard mode keeps separate rows.

`ShellFeeds` can also open a local `NEW_DRAFT` when the landing page has a saved selected folder and, for
local control, a configured provider. It waits for the address bar, does not run over a chat, settings or an
open dialog, and neither focuses the input nor creates a session. `ChatDock` keeps one composer mounted as
the starter layout gives way to the transcript on the first send. Removing a saved folder updates the browser
folder list before leaving its chat, so the landing feed cannot immediately draft into the removed folder.

`TranscriptTurns` mounts only the latest 16 current-context turns on open. The rest of the transcript
is already in the browser view: **Show earlier turns** mounts it without another request, keeping the
previous first visible turn in place and moving focus to it. Browser find covers mounted turns only
until earlier turns are shown. The range grows as new turns arrive instead of unmounting what the
reader could already see, and survives an in-place refresh. Switching chats or reloading the page
resets the range. This is independent of
**Show earlier context**, which reveals previous rollover segments as read-only history.

After a rollover the snapshot carries only undelivered notices, so a predecessor's never reach the end.
When a completed turn leaves an owned background task running, its text is shown as a progress update:
Copy stays available on hover or keyboard focus, but there is no Retry or usage footer. The task's recorded
completion keeps that treatment after a later wake-up or reload. A completion delivered inside its own
starting turn does not suppress that turn's footer.

The session stream uses one incremental `sse.ts#SseDecoder` per HTTP response.
It scans only newly received text and joins a data line when its newline arrives;
image-bearing frames must not repeatedly copy and scan the whole partial frame.
Reconnect discards the incomplete decoder and resumes from the store's accepted
cursor, never from a partial frame. The stateless `decodeSseText` compatibility
entry remains for the small session-list stream.

The session stream is opened with `images=ref`, so frames carry no image bytes.
`lib/term2/image-refs.ts#resolveImageRefs` gives each referenced image its
content-addressed URL as `src` while a frame is parsed; `ImagePreview` accepts
only that exact route (or a `data:` image) and the browser caches it. Edit and
Retry reads back just the images kept for the resend through `imageData`.
`app/api/agent/sessions/[sessionId]/images/[ref]/route.ts` serves the bytes with
immutable caching.

The transcript's `TurnRecovery` shows one outcome per interruption. It keeps provider
diagnostics expandable and only offers actions on the current turn. Continue targets
the final completed root tool's execution ID, preserving that result. A turn restart
replaces history after the last retained user input and leaves filesystem changes intact.
A retry that fails before producing a row shows its outcome on the retained exchange.
Explicit history commands in the composer also ask before replacing history. Model
choices stay in the composer and apply to the next send or retry.
Connect uses the same model catalog and session config discovery as the local composer.
The [remote agent view](../docs/contracts/16-remote-agent.md) shows the current
decision, recent conversation and sampled activity. `RemoteActivity` opens
one page of steps and reads a single result only after selection. The user
can close the page and resume the same chat locally or from another device.
Remote model and effort picks apply only to that chat: Connect permits reading settings
but not writing defaults or favorites, administering providers, or changing approval mode.

Runtime notices (retry, compaction, history edits) render inside their turn, after the row each followed
(`present.ts` `placeNotices`, the TUI's rule): a retry line stays where the retry happened instead of
reading as the latest event. A notice whose row left the history is not shown; only one with no recorded
row renders after the turns (`SessionNotices`). While a turn runs, its "Compacting context..." line is
left to the turn's status note.

Message submission is disabled until the selected session is connected, running or interrupted;
a hydration or stream error must remain visible rather than being replaced by a
late submission acknowledgement. Reload retries the session connection.
A failed message POST records a session-scoped `submitError` without flipping a
healthy SSE stream into `'error'`: the composer retains the draft text and stays
usable so the user can edit or retry immediately.
`submit(text, options?)` accepts optional `delivery` (`auto`/`steer`/`follow_up`/`reject_if_busy`),
`expectedSteerTurnId`, `skill`, and image `attachments`, and returns `Promise<boolean>`;
other mutation/control actions expose completion through their promise and view/feedback.
`createSession` retains its existing creation metadata result (`SessionProjection`);
that result is **not** a session cut. Only the first `snapshot` frame of the session stream installs one.

### Facade and BFF boundaries

The public facade groups are:

- Workspace/session discovery and creation: `listWorkspaces`, `listSessions`
  (including optional server-projected `title` and `model`), `createSession`
  (with an optional tagged `AssistantInstructions` selection), and
  `previewAssistantInstructions` (read-only, workspace-scoped, no session/model
  dispatch; reports unsupported routes explicitly);
  candidate validation/browse/selection remain separate capability-based workspace controls.
- Connect observation uses `openAgentEvents` and `readAgentDetail` in
  `lib/api/agent-events.ts`. It never requests a native replay cursor.
- Local conversation uses `openDirectEvents` (the `direct-wire-v2` stream, which also carries
  subscription quota in `snapshot` and live `codex_quota` frames, projected into
  `view.session.quota`), `submitMessage` (with optional
  delivery mode, skill, and bounded image attachments), `abort`,
  `resolveInteraction`, `commands` (compact/retry-tool/retry-turn),
  `listRewindTargets`, `rewindSession`, `manageQueue` (edit/retract/resume/discard),
  `controlTask` (cancel/check_in/foreground/background/drain_notifications),
  `listSessionFiles` (for `@` path mentions), `readSessionFile` (for in-app code/image
  link previews and raw `/api/agent/sessions/:id/file?path=...&raw=1` reads), and `readSessionQuota` (retained for
  on-demand gateway reads; the web UI reads quota from the `direct-wire-v2` stream
  without polling `/quota`). The shell (through
  `shell-machine.ts`) sends `drain_notifications` when an idle chat (no running root turn, root approval,
  or queued or paused message) holds undelivered background notices, once per
  accepted boundary plus one delayed re-ask after a busy or failed answer: the Session
  never wakes the agent for a task that finishes while idle unless an attached client
  asks, as the TUI does. Actual session/turn/request identities
  are caller/server data, not browser-generated recovery cursors. New message/command
  intents use real caller-owned keys.
- Session configuration: `readSessionConfig` (current discovery) and
  `updateSessionConfig` (stable original `SessionConfigUpdate` returning shared
  `AgentConfigureResultV2`). Receipt-bearing non-2xx is meaningful result data;
  unknown delivery is not permission to issue a replacement intent/key.
- Settings/provider/skill/model/credential/OAuth controls: existing settings projections,
  revision conflicts, `listProviderPresets`, `writeProvider`, `deleteProvider`,
  `listSkills`, and dedicated mutation methods remain app-owned; M6's
  event schema does not silently version or redefine their DTOs.

`Term2ApiError` carries HTTP status/code/details; `SettingsConflictError` adds the
current settings revision/projection. `Term2ProtocolError` identifies native
hydration/stream contract failure and reload requirements. Abort is cancellation,
not evidence that a remote accepted mutation was undone. A stream protocol error
or replay gap cannot authorize a v1 fallback or invented successful receipt.

If `next dev` returns an HTML 404 for an API path, check `.next/dev/types/routes.d.ts`
before debugging the gateway. Next 16.2.4 can finish a partial startup scan after
a complete scan and lose nested routes such as `images/[ref]`. The pnpm patch
serializes dev route updates. On Next upgrades, check that a second watcher event
during slow proxy analysis leaves all API routes registered before dropping the patch.

Browser paths under `app/api/agent/` and `app/api/term2/` are Node.js BFF handlers.
`lib/server/proxy.ts#rpc` maps them to the private gateway API; a browser GET may
become a purpose-bound POST control RPC (with per-route timeout override where
appropriate, such as OAuth login). Hydration, SSE and keyed configuration
can opt into `format=agent-wire-v2`. The events route also supports
`direct-wire-v2`, `agent-view-v1` and `agent-detail-v1`. Only replayable
streams accept cursors. The upstream format must match. The BFF validates local input,
resolves session/workspace binding, uses the configured local owner identity and
purpose-bound gateway assertions, and forwards native bodies/receipt evidence
and negotiated headers. It must not synthesize aggregate state, re-key commands,
rewrite accepted cursors/times, join interactions at another cut or copy a root
queue into a branch. Mutation request guards remain owned by
`lib/server/request-guards.ts#assertLocalStateChangingRequest`; this is a local
single-user boundary, not a port of ChatForge multi-user authorization.

`POST /api/agent/workspaces/:workspaceId/assistant-instructions/preview` binds
the validated draft model/tool selection to a workspace assertion and returns
the server-composed inherited text or an explicit unsupported-route result.
`POST /api/agent/sessions` forwards the tagged inherited/custom selection;
the gateway validates it again and the native session persists it in
`session_started`. A missing value on older sessions means inherited. The
browser never supplies a workspace path or sends custom instructions per turn.

`lib/server/gateway-config.js` owns server-only environment configuration,
assertion key material and socket transport configuration;
`lib/server/term2-gateway-client.js` owns gateway transport/assertions and native
error handling. Keys/secrets do not belong in client-side state. The default
Unix-socket deployment and unused network reference path are documented in that
configuration module and the composable web-client plan. This source migration
does not establish deployment/security acceptance for a new topology.

### Internal ownership and compatibility limits

The transcript has one source of truth (docs/plans/web-client/web-transcript-single-source.md):

- `lib/term2/generated/wire-fold.js` is the shared fold (`src/protocol/fold/`), bundled by
  `scripts/build-web-fold.mjs` and not committed. The browser owns no reducer: a new event type is handled in
  the fold for every client at once.
- `lib/term2/session-store.ts#Term2SessionStore` owns one connection. On Connect
  it applies the workstation's section replacements, keeps only the named
  messages and uses `emptyWireSnapshot` to supply presentation defaults.
  The browser disables decisions until a fresh snapshot arrives. A lost
  decision response prompts a refresh. The remote shell keeps an uncertain
  message and its original request ID in memory across chat switches. Only
  explicit retry submits it again. Returning it to the composer permits editing
  after checking the conversation.
- For a local `direct-wire-v2` connection the same store owns the accepted
  checkpoint, the current `WireSnapshot` and the answerable interaction DTOs. The first `snapshot` frame is the
  page load (there is no separate hydration request); accepted frames at or before the checkpoint are ignored;
  live frames never move it; an unreadable frame, an unavailable replay or HTTP 410 ends in Reload required.
  Publication is at most once per animation frame while visible. With diagnostics on, it keeps the last 200
  frames for `NativeEvidence`; nothing reads state from them.
- `lib/term2/present.ts#present` is the only place a transcript rule is written (spec section 2.5): snapshot to
  `Term2SessionView`, reusing unchanged turns by identity. Components read the view, never the snapshot; the
  panels read `view.session` (tasks with their branch turns, queue, notifications, request receipts, session
  usage, goal, verification).
- `lib/term2/receipt-cost.ts#summarizeReceiptCosts(receipts)` is pure presentation of request receipts (latest
  record per real requestId; priced/unpriced counts and status); it mirrors `summarizeCost` arithmetic without
  importing it.

Results with no call stay in `unmatchedToolResults` and are not cards. Live-only observations (reasoning deltas,
tool progress) live in the snapshot's live fields and are replaced by the server's snapshot on reconnect.

Server/native owners produce accepted facts, snapshots, real identities and
provider-required history. Shared-wire owners produce versioned schemas/parsers;
packaging/integration owns both consumer pins/locks/vendor artifacts and gate
activation. Browser/BFF owns only consumption, local state and presentation.
No missing implementation owner is identified inside this slice. Provider
continuation verification and the combined M6 verifier must be allocated by the
coordinator; this browser handoff does not assign or impersonate those owners.

There is no durable browser outbox or retry handle across a page reload.
The browser does not reconstruct a journal or fill in missing history.
Historical receipt coverage is unknown and native aggregate cost can be
unavailable. An absent branch capability differs from an empty branch list.
The browser preserves null branch queues and usage.
The receipt-presentation work starts from candidate `65194f48`, which already
pins the shared 0.2.0 artifact; this change adds no wire vocabulary or package pin.
Its fast browser build and bounded pure author checks do not establish browser
journeys, replay/provider behavior or independent acceptance. Slow suites/full
review/provider workflows remain deferred. The combined gate stays closed;
this documentation claims no end-to-end acceptance.
