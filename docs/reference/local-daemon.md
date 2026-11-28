# Running Term2 with the local daemon

The daemon hosts local sessions over a Unix socket. Clients using the same
daemon share its conversation store and live session state. Daemon mode is the
default: the first launch starts the daemon in the background, and the terminal
UI, headless runs, `term2 serve` and the web UI, and `term2 acp` all connect to it.
An auto-started daemon exits after ten minutes with no attached client, session,
turn or background task; one you start yourself with `term2 daemon` stays up
until you stop it (or pass `--idle-exit-ms <ms>`).

To run a launch in-process instead, pass `--in-process` or set
`TERM2_IN_PROCESS=1` (`TERM2_DAEMON_MODE=0` does the same). Some launches run
in-process on their own and say why: SSH, configured hooks (or a hook check that
failed), a terminal that takes program-status reports, a socket path longer than
a Unix socket allows, Windows, `term2 serve` with a custom `--issuer` or
`--audience`, and ACP v1 clients. When the daemon cannot be reached, the error
names `--in-process` as the way out.

| Client | Behaviour |
| --- | --- |
| Interactive terminal | `term2` uses the daemon for a local session. A session launched with `--ssh` uses the existing SSH path. |
| Headless | `term2 "<prompt>"` uses the daemon for a local run. A run launched with `--ssh` uses the existing SSH path. |
| Web and gateway | `term2-web` passes the environment to `term2 serve`. The daemon hosts the gateway listener while the serve client holds its lease. Serve with a custom issuer or audience uses the in-process host. |
| ACP | `term2 acp` uses the daemon for ACP v2 clients. ACP v1 clients, which choose Assisted or Unattended approval mode, run in-process. |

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
`TERM2_DAEMON_SOCKET` selects an explicit socket path.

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
not change them. A running daemon keeps the environment it started with: a later
client's `PATH` and proxy variables, a new API key or a changed base URL do not
reach tools or providers until the daemon restarts or idle-exits after ten
minutes. To pick them up now, run that launch with `--in-process`, or check for
active work and run `term2 daemon stop`, then let a new client start the daemon
with the new environment (worth-revisiting items 9 and 26). A daemon started by
another term2 version is replaced by the next client when it is idle, and keeps
serving, with a notice on stderr, while it is in use (an active turn or another
attached client). Replacement compares version strings only, so a development
rebuild of the same version does not replace a running daemon (worth-revisiting
item 31).

Which variables are forwarded to a daemon the client starts: the named list in
`daemon-bootstrap.ts` (proxies, provider endpoints, credential homes, logging),
every `TERM2_*` variable, and by prefix or suffix `OPENAI_*`, `ANTHROPIC_*`,
`GOOGLE_*`, `GEMINI_*` and any name ending in `_API_KEY`. The `_API_KEY` suffix
rule forwards any such key, including an unrelated one such as `STRIPE_API_KEY`,
into the daemon's environment, where the daemon's tool processes can read it.

`TERM2_SETTINGS_DIR` is honoured only by the daemon (it is read when the daemon
starts; an in-process host ignores it and uses `TERM2_CONFIG_DIR` or the home
directory) and is not part of the daemon's identity: the socket follows the
conversation store, so a client with another `TERM2_SETTINGS_DIR` and the same
store reaches the daemon that started with the first one's settings directory.
Give such clients a different `TERM2_CONVERSATIONS_DIR`, or `--in-process`.

The path rules live in `resolveDaemonPaths` and startup is handled by
`connectOrStartDaemon` in [`src/app/daemon/`](../../src/app/daemon/).
See the [daemon ownership contract](../contracts/15-daemon-session-ownership.md)
for session lifetime and the [Unix transport specification](../plans/daemon/spec/transport-unix.md)
for protocol details.
