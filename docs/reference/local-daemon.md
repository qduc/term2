# Running Term2 with the local daemon

The daemon hosts local sessions over a Unix socket. Clients using the same
daemon share its conversation store and live session state. Daemon mode is the
default: the first launch starts the daemon in the background, and the terminal
UI, headless runs, `term2 serve` and the web UI, and `term2 acp` all connect to it.
An auto-started daemon exits after ten minutes with no attached client, session,
turn or background task; one you start yourself with `term2 daemon` stays up
until you stop it (or pass `--idle-exit-ms <ms>`).

Native Windows does not run the daemon. Use Term2 inside WSL2 for the daemon
and shared live sessions.

To run a launch in-process instead, pass `--in-process` or set
`TERM2_IN_PROCESS=1` (`TERM2_DAEMON_MODE=0` does the same). Some launches run
in-process on their own and say why: SSH, a socket path longer than a Unix
socket allows, `term2 serve` with a custom `--issuer` or `--audience`,
ACP v1 clients, and a terminal or headless launch with configured hooks (or a
hook check that failed) when the running daemon is an older one without hook
support (`requireDaemonHookSupport`). Configured hooks and terminal program
status otherwise work over the daemon: the launching CLI runs the hooks (see
[public hooks](public-hooks.md)) and writes status to its own terminal. When the
daemon cannot be reached, the error names `--in-process` as the way out.

| Client | Behaviour |
| --- | --- |
| Interactive terminal | `term2` uses the daemon for a local session. A session launched with `--ssh` uses the existing SSH path. |
| Headless | `term2 --prompt "<prompt>"` uses the daemon for a local run. A run launched with `--ssh` uses the existing SSH path. |
| Web and gateway | `term2 --web` passes the environment to `term2 serve`. The daemon hosts the gateway listener while the serve client holds its lease. Serve with a custom issuer or audience uses the in-process host. |
| ACP | `term2 acp` uses the daemon for ACP v2 clients. ACP v1 clients, which choose Assisted or Unattended approval mode, run in-process. |

## Leave a session and come back

The daemon owns the session, so leaving the terminal UI does not stop its work.
`/detach`, `/quit`, a second Ctrl+C and closing the terminal all leave the
running turn and background tasks going, and their results still reach the
agent. To stop work, cancel it first (Ctrl+C with an empty input stops the
running turn, so it is not a way to leave one running; use `/detach`).

On the way out the terminal says what is still running and prints the command
to come back. `term2 --resume ls` and the `/resume` menu list sessions the
daemon is working on first, marked `● running` or `⏸ waiting for you`. An
approval or question stays open until you resume and answer it; nothing
notifies you meanwhile, and hooks run by the terminal do not fire while no
terminal is attached.

A session whose approval mode differs from your saved one stays open in the
daemon. A resume that would join a wider session is refused. The command printed
on exit carries the session's `--approval-mode`, and `SANDBOX_ENABLED=false`
when it ran without the sandbox you normally use; a refusal names the approval
mode when that alone would get in. While an approval
prompt is open you cannot type `/detach`: close the terminal instead.

An `--in-process` session lives in its terminal: leaving stops it, and
`/detach` says so.

## Inspect and stop the daemon

Run these from a host terminal as the same user and with the same store and
socket settings as the clients.

```sh
term2 daemon status
term2 daemon stop
```

Status prints JSON with the daemon and protocol versions, PID, and counts for
attached clients, active sessions, turns, and background tasks. Both commands
require a running daemon. Stop requests a graceful shutdown, which gives active
work time to finish before closing the application. Use `term2 daemon start`
to run it in the foreground for diagnosis.

## Match the socket and conversation store

The default daemon socket is `$XDG_RUNTIME_DIR/term2-daemon/daemon.sock` when
`XDG_RUNTIME_DIR` is set. Otherwise it is `run/daemon.sock` under
`$XDG_STATE_HOME/term2`, with `~/.local/state/term2` as the state directory when
`XDG_STATE_HOME` is unset. `TERM2_DAEMON_DIR` changes the runtime directory and
`TERM2_DAEMON_SOCKET` selects an explicit socket path. When neither is set, a
client also reads the socket path the running daemon recorded in its state
directory (`daemon.socket-path`), so clients whose `XDG_RUNTIME_DIR` differs
still reach the same daemon, including while it is starting.

`TERM2_CONVERSATIONS_DIR` selects a separate native conversation store. A store
other than the default gets its own state directory,
`<xdg-state>/term2/stores/<sha256(store)[:12]>`, which derives the socket
location, so separate stores get separate daemons and never change the
permissions of the store's parent directory. Give clients that should share a
daemon the same environment. A custom `term2 serve --state-dir` can also
isolate the store when neither `TERM2_DAEMON_SOCKET` nor
`TERM2_CONVERSATIONS_DIR` is set.

The client that starts the daemon passes it the variables term2 reads (provider
credentials and endpoints, proxies, `TERM2_*`); a client that connects later does
not change them. A running daemon keeps the environment it started with.

Before it attaches, each local terminal, headless, `term2 serve` and `term2 acp`
client checks that its settings directory, provider credentials and endpoints
(any `*_API_KEY`, `OPENAI_*`, `ANTHROPIC_*`, `GOOGLE_*` or `GEMINI_*` variable,
credential homes such as `CODEX_HOME`, base URLs such as `OPENROUTER_BASE_URL`)
and proxy, TLS and `NODE_OPTIONS` settings match the daemon's
(`createLaunchEnvironmentProof` in `launch-environment.ts`). Relative credential
paths are resolved in each process's working directory first. If the daemon
reports a mismatch, the launch stops without replacing the daemon or starting
a turn. Use the matching shell, stop the daemon first, or use `--in-process`.

If a daemon from another build cannot verify the proof, the next launch tries
to replace it when its status shows no active work or other attached clients.
Current daemons recheck work and attachments at shutdown. Older daemons may
miss a client attaching after the status check.
If replacement is unavailable, retry when the daemon is idle or
stop it with `term2 daemon stop`. The replacement must verify the proof before
the launch proceeds. Other variables, such as `PATH`, `GITHUB_TOKEN`
or `VIRTUAL_ENV`, are not compared: the daemon's tools keep the values from the
client that started it until the daemon restarts or idle-exits after ten minutes
(worth-revisiting item 9).

The daemon rereads `settings.json` when its contents change, at the next session
launch or model listing; a custom provider removed from the file is unregistered
then. A session that is already open keeps its runtime, and an active turn is not
interrupted.

On launch, Term2 compares the package version and build ID with the running
daemon. `term2 daemon status` shows the daemon's startup ID as `daemonBuildId`.
The ID covers the compiled CLI, runtime assets and dependency lockfile. A
rebuilt CLI can therefore detect stale code even at the same package version.
For example, an older Assistant gateway can list conversations but reject a
new session option with HTTP 400.

If the version or build differs, the launcher gracefully replaces the idle
daemon on the same socket. A built client also replaces a legacy daemon that
reports no ID. Clients without a build ID compare versions only. Status and
stop commands never trigger replacement.

An active turn, background task or another attached client keeps the daemon
running. An open web server counts as a client even between messages. Term2
warns on launch and checks again on the next launch. Close other clients
after work finishes to allow the new build to take over. The web sidebar
banner still compares package versions.

For example, an older Assistant daemon can list chats but reject **New chat**
with HTTP 400 (`validation_error`) because it does not recognize `freshDesk`.
Check the daemon serving the Assistant's own `TERM2_CONVERSATIONS_DIR` before
restarting. Once work is idle, stop that daemon and relaunch the Assistant
web app from the updated build. Retry the draft with `freshDesk` intact.
Omitting it can resume the conversation the user meant to leave.

Which variables are forwarded to a daemon the client starts: the named list in
`daemon-bootstrap.ts` (proxies, provider endpoints, credential homes, logging),
every `TERM2_*` variable, and by prefix or suffix `OPENAI_*`, `ANTHROPIC_*`,
`GOOGLE_*`, `GEMINI_*` and any name ending in `_API_KEY`. The `_API_KEY` suffix
rule forwards any such key, including an unrelated one such as `STRIPE_API_KEY`,
into the daemon's environment, where the daemon's tool processes can read it.

`TERM2_SETTINGS_DIR` is honoured only by the daemon (it is read when the daemon
starts; an in-process host ignores it and uses `TERM2_CONFIG_DIR` or the home
directory) and is not part of the daemon's identity: the socket follows the
conversation store. A client with another `TERM2_SETTINGS_DIR` and the same
store reaches that daemon and is refused by the environment check above. Give
such clients a different `TERM2_CONVERSATIONS_DIR`, or `--in-process`.

The path rules live in `resolveDaemonPaths` and startup is handled by
`connectOrStartDaemon` in [`src/app/daemon/`](../../src/app/daemon/).
See the [daemon ownership contract](../contracts/15-daemon-session-ownership.md)
for session lifetime and the [Unix transport specification](../plans/daemon/spec/transport-unix.md)
for protocol details.
