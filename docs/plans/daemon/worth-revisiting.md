# Worth Revisiting (Owner Review List)

Decisions, trade-offs, security questions, and deferred items logged during autonomous execution of the singleton daemon program for the owner to review after the flip.

---

1. **Graduate `src/protocol/client-api/` into `@qduc/agent-wire` (`qduc/agent-runtime`)** *(D006)*:
   - Because `qduc/agent-runtime` is a separate repository outside this run's mounted workspace, the Client API TypeScript schema + Zod-generated JSON Schema are staged in a self-contained module under `src/protocol/client-api/` (zero Term2-internal imports) with generated JSON Schema in `docs/plans/daemon/spec/client-api.schema.json`.
   - When ready to publish `@qduc/agent-wire` publicly, move `src/protocol/client-api/` into `qduc/agent-runtime/packages/wire` and switch Term2/web-client imports to `@qduc/agent-wire`.

2. **Migration of legacy `<data>/gateway-next/conversations` sessions** *(D007)*:
   - Previously `term2 serve` used `<stateDir>/conversations` (`<data>/gateway-next/conversations`) while CLI/TUI used `<data>/conversations-next`.
   - The unified daemon uses `<data>/conversations-next` by default (respecting explicit `--state-dir` / `TERM2_CONVERSATIONS_DIR` overrides). Existing users who have historical sessions in `<data>/gateway-next/conversations` may want a one-time import/merge utility or explicit `--state-dir` note.

3. **TUI `!` bang-shell stays client-local** *(D005)*:
   - Kept local to the TUI process (disabled on SSH) to preserve user shell env and avoid adding an unapproved shell-execution RPC on the Client API. Revisit if remote/web surfaces ever want an explicit user-invoked shell escape.

4. **Omitted v1 Client API verbs cut by Step 9** *(no current scenario)*:
   - `session.delete`, `session.archive`, `session.rename` (titles remain derived from first user message).
   - `queue.reorder` (only `edit`, `retract`, `resume`, `discard` exist).
   - `client.reportPresence` (cross-surface notification suppression when viewing a session on another UI).
   - Dedicated `memory.*` CRUD and `jobs.subscribeOutput` firehose streams.

5. **Background job survival across daemon restart** *(Step 7 Row 11)*:
   - Background tasks survive client disconnect and auto-drain notifications in the daemon, but still terminate on daemon restart (reopening as `interrupted`). True cross-restart survival requires an external process supervisor and belongs with the deferred Execution Environments program.

6. **Per-client `SSH_AUTH_SOCK` forwarding for SSH sessions** *(Step 7 Row 8)*:
   - The daemon inherits its own startup `SSH_AUTH_SOCK`. If a user opens a new terminal with a forwarded SSH agent (`ssh -A`) after the daemon already started, passing a client-local `SSH_AUTH_SOCK` hint (local Unix-socket clients only) may be desirable.

7. **Cross-process lock on `settings.json` when `--in-process` coexists with a live daemon** *(Step 7 Row 16)*:
   - Per-session SQLite writer locks already prevent concurrent writes to the same conversation log between `--in-process` and a live daemon, but `settings.json` remains unprotected against simultaneous writes from an `--in-process` escape-hatch process and a running daemon (matching today's TUI + `serve` posture).

8. **Process-global `AnthropicShellSandboxRunner` (`@anthropic-ai/sandbox-runtime`)** *(Step 7 Row 9)*:
   - `@anthropic-ai/sandbox-runtime`'s `SandboxManager` is process-global and mutates `process.env.CLAUDE_CODE_TMPDIR`. In the daemon, concurrent multi-workspace sandboxed shell calls serialize safely around it; long-term isolation across concurrent workspaces belongs with the deferred Execution Environments / per-workspace sandbox worker.

9. **Daemon startup environment and per-launch overrides** *(Step 14d)*:
   - A later client can start from another shell with different environment
     overrides. Keep the distinction between durable defaults, CLI launch
     choices, and provider credentials explicit in the TUI API review. Review
     the chosen client-visible environment behavior with the SSH agent case in
     item 6.
    - **Forwarding and the original gap (D014):** the auto-started daemon only gets
      host-side environment variables from the client that starts it
      (`buildDaemonEnv` in `launch-environment.ts`). Before item 26, a later
     client with another `CODEX_HOME`, `OPENROUTER_BASE_URL` or `NODE_OPTIONS`
     still runs with the first client's values; a second Codex account in another
     shell gets the first one's login. The posture variables
     (`SHELL_AUTO_APPROVE_MODE`, `SANDBOX_ENABLED`, `TERM2_SHOW_REVIEW`) are the
     exception: they are no longer forwarded and travel with each launch, so they
      do not have this problem. `TERM2_SUPERVISED` now also follows the launch (item 23). Unsandboxed shell
     commands in daemon sessions see only the forwarded variables, not the user's
     whole shell environment as in-process (for example `GITHUB_TOKEN` or a
     virtualenv's `VIRTUAL_ENV` and `PATH`); deciding what tool processes inherit
     belongs here too. The flip (D017) keeps this allowlist; items 26 and 28 bound how stale it gets.

10. **Custom `--issuer` / `--audience` on `term2 serve`** *(Step 14e Part 1)*:
    - Frozen Client API v1.1 `daemon.serve.start` binds the standard `chatforge-bff` / `term2-gateway` issuer and audience (used by `term2-web` and default `term2 serve`). Deployments overriding `--issuer` or `--audience` fall back cleanly to in-process `term2 serve`. Consider adding optional `issuer` / `audience` fields in a future Client API minor bump if custom BFF deployments need daemon sharing.

11. **ACP version over the daemon** *(D011)*:
    - `clientMode` is only `'acp'`, so the daemon gives every ACP session v2's
      shell behaviour. For v1 that is stricter in Ask, and in Assisted or
      Unattended it would be weaker (a mutating sandboxed command ran unreviewed),
      so the daemon refuses those two modes and points to `TERM2_IN_PROCESS=1`.
      Fixing it needs a Client API change, for example `clientMode: 'acp_v1'` or a
      `shellEscapeApproval` launch flag.

12. **Session lifetime after the last client leaves** *(D011; decided and done in D013)*:
    - Daemon sessions outlive their client: an ACP session's running turn keeps
      running and a pending permission waits for the next client, where in-process
      exit interrupts them. A TUI session stays live after the TUI exits, so ACP
      cannot resume it until it is closed. Decide whether idle sessions should
      close when their last client detaches.
    - **Closed.** The owner decided: an idle session closes when its last client
      detaches, and the next resume reopens it from disk; a running turn, pending
      approval or background work keeps it open until that settles with no client
      attached. See D013 for the rule and what still keeps a session live.

13. **Session titles from the daemon index** *(D011)*:
    - Daemon clients see the session index's title (first line, up to 120
      characters) rather than the store's normalized 60-character title. Affects
      every daemon client; a `shortTitle` field or index change would fix it.

14. **Control socket runtime directory** *(D011)*:
    - The socket lands in the daemon's `XDG_RUNTIME_DIR`. The frozen bind params
      carry no runtime directory, so a TUI started with a different value does not
      find its socket where its own `term2 control` looks (`/bridge status` shows
      the real path). A future schema revision could add the field.

15. **Control socket handoff exposure** *(D011)*:
    - For up to 30 s after `/restart`, the paused socket still answers read-only
      `status`/`get` with no TUI behind it; in-process the socket vanishes during
      the exec. The handoff lease id works as a bearer token for any same-user
      daemon connection that can read the replacement's environment. Same user
      only, who can already reach both sockets.

16. **Two TUIs on one session** *(D011)*:
    - In-process, the writer lock meant at most one control socket per session.
      Over the daemon two TUIs can each bind one; Discord send then uses the
      first opted-in live socket bound to that session. Confirm that rule.

17. **Daemon-wide pending launch values** *(found verifying D011; code from Part 1)*:
    - `DaemonLaunchPolicies` (formerly inline in `daemon.ts`) keeps one pending
      approval policy and one pending flag set for the whole daemon. Launches are
      serialized, but a plain `session.attach` that opens a dormant session during
      a launch can adopt that launch's values. For ACP this only makes a session
      stricter or causes a spurious `busy`, but a concurrent headless launch's
      `approvalPolicy { autoApprove }` could reach the attached session. Keying per
      launch needs the new session id before `createSession` returns it. Fix before
      the Step 14f flip.
    - **Status: fixed** (`d60623817`). Each create or launch
      now runs its session start inside `DaemonLaunchPolicies.withLaunch`, an
      `AsyncLocalStorage` frame holding its own values. Only a session built inside
      that call adopts them: the session a resume or fork names, else the first one
      built, and nothing once the call returns. A concurrent attach runs in its own
      async context and sees no launch values. Reproduced and covered by the
      dormant-attach case in `tests/host/daemon-unix-conformance.integration.test.ts`.

18. **Resume of a live session kept its earlier launch posture** *(found verifying item 17)*:
    - Launch records were cleared only when a session closed, and a live session
      keeps the surface it was built with. So `term2 --auto-approve "…"` followed by
      `term2 --resume last "…"` without the flag ran the resume with auto-approve.
      Conversely an interactive session resumed headless kept asking for a person
      the headless client never answers, and a terminal resume of a live headless
      session kept its headless (or auto-approve) surface.
    - The comparison must cover the session-only settings a launch applies too:
      after `--approval-mode always` (or `sandboxEnabled: false`), a resume without
      the flag kept them. And the TUI's in-session `/resume` attached without any
      launch, so it bypassed the check entirely.
    - **Status: fixed** (`claude/daemon-headless-resume-posture`). The independent
      verifier rejected the first attempt (`70ada1588`): it gated only the launch,
      so a second launch could reopen the session before the first client attached
      (the first client then ran with a posture it never asked for), it compared only
      the surface flags, and it left `/resume` ungated. Now
      `src/app/daemon/launches/launch-gate.ts`:
      - compares surface flags and the saved approval mode, sandbox and unattended
        escape review against what a fresh session for the launch would get;
      - reopens a differing live session only when nothing uses it, checked and
        closed without yielding (`DirectHost.closeSessionIfUnused`), and refuses
        the launch with `busy` when the session stays wider than asked;
      - leaves a reservation per launching connection: its next attach opens the
        session with the launch's values and is refused if the session runs wider.
        Until then no other launch reopens the session;
      - is used by the daemon TUI's `/resume`, which now launches a resume first.
      A second review found three more gaps, now closed: a launch could loosen
      a session another client had open with its own `approvalMode` or
      `sandboxEnabled` (now `busy`; equal or tighter values still apply); a TUI
      reattaching after a dropped connection attached as a plain viewer (it now
      launches a resume first, with the approval mode and sandbox it last saw);
      and a failed attach left its reservation behind (it is now released).
      A third review found that applying a launch's approval mode compared it with
      the session's accepted configuration while the gate compared the live value,
      which an in-session `/auto-approve` changes alone. So a re-admission mid-turn
      sent a needless configure and the reconnect failed, and an explicit tighter
      mode on an unused session was a no-op whose attach was then refused. The
      apply step now compares the live value too: equal is a true no-op, and a
      different mode lands on the live settings even when the configure has
      nothing to change. A refusal now ends the TUI's reconnect on every path.
      A fourth review found that once a configure has rebuilt a session, its tools
      enforce the copy of its settings that rebuild took: a later live-only
      `settings.update` of the approval mode or sandbox does not reach them before
      the next rebuild, so a resume read a live `off` while `always` was in force.
      Now a session-scoped write of `shell.autoApproveMode`, `sandbox.enabled` or
      `shell.unattendedEscapeReview` on a rebuilt session rebuilds it at once
      (`launchGate.syncEnforced`, the same configure the TUI's own `/auto-approve`
      sends on a rebuilt session), or is refused with `busy` and rolled back while
      it cannot take a configure. A launch's applied settings are synced the same
      way, and the gate compares the values in force
      (`DirectApplication.enforcedSettings`). A rebuilt session's in-session mode
      change therefore needs it idle, as the TUI's rebuild already did. A launch
      the session refuses that way leaves its settings as they were: the values
      it wrote before its configure are restored.
      Rebuilding a live surface in place was not chosen: the runtime captures its
      surface options once, at open. Covered by
      `tests/host/remote-direct-host.integration.test.ts` (built CLI),
      `tests/host/daemon-unix-conformance.integration.test.ts` (live resume,
      launch-then-attach race, session-only settings) and
      `tests/cli/daemon-tui.e2e.test.ts` (`/resume` of a live auto-approve session),
      plus the loosening, re-admit, mid-turn reattach, explicit-mode and
      rebuilt-session cases in the two host suites.
    - Still open:
      - A plain attach with no launch before it (another viewer) sees the session
        as it is.
      - A TUI's re-admission asks for the approval mode it last saw, so it
        tightens a mode another client loosened in the session meanwhile (and is
        refused if it would loosen one tightened meanwhile while that client is
        still there).
      - A launch that sets a different approval mode on a live session it shares
        changes the live value for the other client, and leaves the session's
        accepted configuration (what `/restart` carries) as the configure left it.
      - A launch that leaves its session shared at a narrower posture than asked
        is admitted. If that leaves a headless client with an interactive surface
        and nobody at the other end, its approval waits for a person who is not
        there.
      - A reservation lasts until its connection attaches or disconnects, with no
        timeout.
      - Session settings outside the comparison survive a resume of a live
        session: `sandbox.allowNetworking`, `readPolicy`, `allowReadExtra`,
        `dockerHostControlProjects`, `hooks.*`, `tools.*`. The TUI does not write
        them per session, but a raw v1.1 `settings.update { sessionId,
        persist: false }` does.
      - Serve's web `configuration` and ACP admission read
        `sessionConfiguration().approvalMode`, which for a session never rebuilt
        is the snapshot taken when it opened, not the live mode. The web UI can
        show a stale mode; for ACP admission it is harmless.
      - A `persist: true` session-scoped write refused mid-turn (it needed a
        rebuild) still saves the global preference, and publishes no
        `settings.changed` for it.
      - `/resume` changes: the daemon TUI refuses a target another client is
        using when its posture is looser (or, when the TUI was started with
        `--approval-mode`, one that is mid-turn or has background work, since the
        mode is applied as a configure), and a target in another workspace. These
        match what an in-process TUI refuses (writer lock, `canRun`), but they are
        new for daemon users.
      - `applySettings`' rollback restores every captured key that changed, not
        only the ones this launch wrote. A session-scoped write from another
        client acknowledged during the configure or sync await would be reverted
        if the launch then fails. Reaching it needs a successful configure, a
        concurrent write and a turn starting before `syncEnforced`; the verifier's
        80-iteration race probe never hit it. Hardening: restore a key only while
        it still holds the value this launch wrote.

19. **TUI settings projection keeps a stale `rebuilt` flag** *(found verifying item 18)*:
    - After another client's configure rebuilds a session (for example a launch
      with `model` and `reasoning`), the `settings.subscribe` stream a TUI holds
      sends no update, so its projection keeps `rebuilt: false`; a fresh
      `settings.get` reads `true`. The TUI's `/auto-approve` and `/sandbox` then
      skip the rebuild they send on a rebuilt session. Present on `d60623817`.
      Item 18's fix makes the daemon rebuild on such a write itself, so the
      posture holds, but the projection and anything else that reads the flag
      stay wrong until the TUI refreshes it.
    - **Status: fixed for `session.command` configure** (D016): after a
      successful `configure` the daemon publishes settings, so a scoped `settings.subscribe` stream
      re-reads and sends the new `rebuilt`. Still open: a launch's configure
      (`launch-gate`, not `session.command`) publishes nothing; a rebuild by any other path
      has the same gap. The `unattended-tui` "switches to unattended with /auto-approve"
      case is not this: the second `submit` times out waiting for a composer revision after
      `/auto-approve unattended` ran, with or without the fix.

20. **Daemon headless runs ignore CLI `--approval-mode`** *(found verifying D012)*:
    - Under `TERM2_DAEMON_MODE=1`, a headless run with
      `--approval-mode off --show-review` over a saved `unattended` mode runs
      `node -v`, which the in-process run refuses: the daemon run keeps the saved
      mode. This is looser than in-process. The two `unattended-approval.e2e`
      cases "keeps off-mode advisory assessment separate…" and the
      `approval-mode.e2e` case with `cliPolicy` fail in daemon mode for this
      reason. Present on `d60623817`; daemon mode is opt-in, so the default
      posture is unchanged, but the Step 14f flip must not land before it is
      fixed.
    - The other direction also differs: in-process `--auto-approve` raises `off`
      to `auto` (`raiseOffForAutoApprove`), and the daemon run does not, so it
      refuses what in-process runs after review. Stricter, but a parity gap.
    - Also failing only in daemon mode on that base: `/usage separates actual
      model request usage` and `last-request context survives resume…`.

21. **Polling an unattached session reopens it every time** *(found verifying D013 item 12)*:
    - Since item 12, a daemon session with no attached client closes once idle.
      A control-socket or web client that polls such a session (`term2 control`
      per command, a web view refreshing a conversation it does not hold) now
      reopens it from disk on each command and closes it again afterwards. A
      reopen parses the whole log and rebuilds the session's tools and MCP
      connections, so a long conversation or slow MCP servers make every poll
      cost that, where before item 12 the session stayed live and the poll was
      cheap. Correctness is unaffected; the cost grows with log size and MCP
      start-up.
    - Options: a short linger (close an unattached idle session only after a few
      seconds with no command, cancelled by the next attach or command); cache
      the parsed history between closes while the file stamp is unchanged; or let
      read-only control commands answer from the daemon index or the log without
      opening a session. A linger is the smallest change, but it reopens the
      window D013 closed (a live session whose file another program changes) for
      that long, which the writer guard already refuses and the reopen path
      recovers.

22. **The log writer guard has no off switch** *(found verifying D013)*:
    - `log.ts` refuses an append when the file's dev/ino, its size or its last
      64 bytes differ from what the writer left, and `stat` of the path must name
      the same inode. On filesystems that do not keep inode numbers stable for an
      open file (some FUSE filesystems such as sshfs, which generate inode
      numbers themselves, and some network mounts after a reconnect), the identity check could
      refuse a log nothing else changed, and every append to that conversation
      would fail until it is resumed, and fail again. Nothing reports such a
      refusal yet; none is known.
    - No switch now: a switch is a way to turn data-loss protection off, and the
      risk is unobserved. If a report shows a false refusal, prefer narrowing the
      check (size and tail only, dropping dev/ino) for that filesystem over an
      off switch, and record the filesystem here.

    - **Status: fixed** (D014, `claude/daemon-launch-parity`). The headless client
      sends its launch choices (`launchOverrides`): `--approval-mode`,
      `--show-review`, `SANDBOX_ENABLED` and the `--auto-approve` raise of `off`
      reach the session through the launch gate, as the TUI's already did. Covered
      by the "headless posture parity" cases in
      `tests/host/daemon-local-launch.integration.test.ts` (both hosts), and the two
      `unattended-approval.e2e` cases now pass under `TERM2_DAEMON_MODE=1`.
    - Still failing only in daemon mode, not caused by posture: the two `/usage`
      cases above, and `quiet-profile.e2e` "omits an MCP config notice under
      --quiet and still prints it otherwise" (the daemon reads MCP configuration;
      its notices never reach the headless client's stderr), and
      `provider-session-grok.blackbox.ts` `grok-http.native-error` (a partial reply
      stays on screen after the native error; on the base it timed out earlier).

23. **`TERM2_SUPERVISED` caps are daemon-wide** *(found fixing item 20)*:
    - `buildEnvOverrides` reads `TERM2_SUPERVISED=1` once, in the daemon, so its
      budget caps (`maxRequestInputTokens` 80 000, `maxOutputTokens` 8 192,
      compaction at 60 000 tokens) follow whichever client started the daemon.
      Probe on `716f6ec23` (two headless runs, loopback provider, `max_tokens` of
      the second run's request): in-process supervised 8192 and unsupervised
      32000; a daemon started unsupervised gave a later supervised client 32000,
      and a daemon started supervised gave a later unsupervised client 8192.
    - Local clients now carry `supervised: true` on `session.launch`; the daemon
      starts with ordinary defaults, then applies the limits only to that session.

24. **A deliberate save drops an `agent.openrouter` endpoint from memory** *(found fixing D014)*:
    - Any save goes through `stripSensitiveSettings`, which removes
      `agent.openrouter.baseUrl`, `referrer` and `title` from the file, and
      `SettingsService.reconcileCommittedSettings` then rebuilds memory from what it
      wrote (plus environment, CLI and runtime overrides). With D014 the daemon no
      longer saves at startup, but after the first deliberate save from any client
      (a `/settings` write, `/model`, an approval preference) the daemon's settings
      owner no longer holds a file-only OpenRouter endpoint until the daemon
      restarts. Read from code, not probed: which live sessions keep their copy.
      An in-process TUI's settings owner does the same within its process, and the
      file loses the value in both. The supported place for these values is the
      environment (`OPENROUTER_BASE_URL`), which survives. Decide whether a save
      should keep, in memory, sensitive values it read from the file.

25. **Concurrent cold starts from clients with different `XDG_RUNTIME_DIR`** *(found verifying D015; present on `716f6ec23`)*:
    - With no daemon running, two clients whose `XDG_RUNTIME_DIR` values differ (or one has none)
      resolve different socket paths for the same state directory and each spawns a daemon.
      One wins the lock; the other finds it busy and exits, and its client waits on a socket
      that never appears until the 10 s deadline.
    - **Fixed:** the D015 pointer is written only after the winner binds, so the bootstrap now
      rechecks it on each dial retry. Both clients reach the winner; explicit daemon socket and
      runtime directory choices still bypass the pointer. Discovery is independent of launch
      admission: a product client with a different `XDG_RUNTIME_DIR` is refused because the daemon
      uses that directory for named control sockets. Management clients can still reach it.

26. **A later client's environment does not reach a running daemon** *(Step 14f, D017; extends item 9)*:
    - Original gap, bounded by the idle exit (item 28): after the daemon has been idle
      ten minutes the next client starts a new one with its own environment. A client
      started while the daemon is busy still talks to it with the first client's values
      (a new API key, a base URL, a proxy). In-process every launch read its own.
    - **Fixed per owner decision (2026-11-29):** refuse local launches with a different settings
      location, provider credential or endpoint, or proxy/TLS environment. Explain
      the conflict and leave the running daemon alone; no concurrent accounts in one
      store and no automatic replacement on a conflict. The per-key proof now also checks
      forwarded host settings and storage keys and reports only mismatching names.
      Tool PATH remains inherited from the daemon starter. Later PATH values are neither
      forwarded per launch nor checked: even a different executable winner in the later shell
      does not change the executable selected by the running daemon. Use an in-process host
      when a launch needs its own PATH.
    - Comparing the raw environment would miss two ways to select different host behavior:
      a relative credential path depends on the process's working directory, and
      `NODE_OPTIONS=--use-env-proxy` can activate identical proxy variables in only one process.

27. **Hooks and terminal program status over the daemon** *(Step 14f, D017)*:
    - **Shipped in `a5b7e9bc5` (#497).** The daemon supports public hooks; TUI and headless
      clients write status to their own terminal. A client still checks hook support before
      attaching to an older daemon so configured hooks are not silently dropped.

28. **Daemon idle exit** *(Step 14f, D017)*:
    - Ten minutes (`--idle-exit-ms 600000`, only for an auto-started daemon) is the
      owner's number, not a measured one. It trades a cold start (about half a second)
      against a stale environment (item 26) and a resident process. Idle is zero attached
      clients, sessions, turns and background tasks; a daemon serving only a `term2 serve`
      lease stays up because the serve client is attached. Revisit with real usage: a
      setting instead of a constant, and whether a live background-notice drain or an
      open web session should count as use.

29. **A menu command's composer text outlived the command when the user typed ahead over the daemon** *(Step 14f; `unattended-tui` "/auto-approve" refusal)* **(resolved)**:
    - Cause: Enter on the `/auto-approve <mode>` value menu issues an `apply-settings` intent and the frame stays
      open until the command returns. In-process that is within the same turn of the event loop; over the daemon it
      spans two RPCs (`flushSettings`, `saveApprovalPreference`), and the footer already shows the new mode from
      the optimistic projection. Text typed in that window edited the frame's draft, the frame no longer parsed, and
      `MenuController.dispatch` dropped the intent result (`sourceFrame.id !== result.sourceFrameId`), so nothing
      cleared the composer: the next submit was `/auto-approve unattendedCheck the runtime`. The test waits for the
      footer's `Unattended`, which is not the end of the command over the daemon. A real user typing within tens of
      milliseconds lost input the same way.
    - Fix (`src/clients/tui/menus/menu-controller.ts`): the controller counts menu intents in flight and holds
      every event routed to the active menu (`dispatchActiveEvent`) until the last result has been applied, then
      replays them in order: against the frame if one is still open (an error leaves it open), otherwise as
      composer edits through `applyMenuEditorEvent`. The held keys never touch the draft the intent was issued for,
      so the result still finds its frame and the declared close policy clears the command. Keys only a menu can
      act on (Enter, arrows) are dropped when the frame has closed; Escape is not held, so a stuck intent cannot
      trap the user. Checked on the e2e in both modes (3 of 3 each, repeated 4 times over the daemon).
30. **`conversation-loop` steering across two approvals was timing sensitive over the daemon** *(Step 14f)* **(resolved)**:
    - Cause (test synchronisation, no product change): the composer is cleared on Enter, before the daemon has
      admitted the steer, so `waitForComposerValue('')` and `waitForVisibleOutput('ORIGINAL_STEER')` (cumulative,
      satisfied by the typed composer frame) did not prove admission. Under load the fixture completed the parent
      turn first and the steer, carrying the finished turn's `expectedSteerTurnId`, was correctly rejected as
      `steer_target_stopped` and returned to the composer. The same gap let the Up arrow that selects the queued
      steer land before its row existed (no "e edit" hint), a second failure mode seen in the same runs. Before the
      fix: 2 of 3 daemon runs at 3 workers alongside `provider-cli` failed, one of each mode.
    - Fix (`scripts/provider-black-box/conversation-loop.blackbox.ts`): a `submitSteer` helper waits for the
      queued-steer panel row (`│   <text>`, drawn from the daemon's state) after the submit, for every steer in
      the scenario. The late-steer rejection was then the designed outcome for a steer that reaches a stopped turn;
      since then the TUI resends it as a follow-up unless it cancelled (`src/clients/tui/INTEGRATION.md`).

31. **Daemon replacement compares version strings only, and `TERM2_SETTINGS_DIR` is not part of the daemon identity** *(Step 14f verifier findings F5 and F6)*:
    - `replaceIdleDaemonOfOtherVersion` compares the client's and the daemon's version strings, so a
      development rebuild of the same version is not replaced; stop it with `term2 daemon stop`.
    - `TERM2_SETTINGS_DIR` is forwarded to the daemon by the `TERM2_` prefix rule and read only in
      `startTerm2Daemon`; in-process hosts ignore it. The socket is derived from the conversation store,
      so two clients with different settings directories and one store share the first one's daemon.
      A candidate with item 26: include the settings directory in the daemon identity or digest.
    - The `*_API_KEY` suffix rule forwards any such variable (for example `STRIPE_API_KEY`) to a daemon
      the client starts. Extends item 26; the allowlist alternative is an owner decision.
