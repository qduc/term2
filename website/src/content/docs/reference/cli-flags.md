---
title: CLI Flags Reference
description: Command-line flags for term2 and term2 serve.
---

## Choose a workspace and interface

| Interface | Coding in your project | Personal Assistant |
| --- | --- | --- |
| Terminal | `term2` | `term2 assistant` |
| [Local browser](/term2/remote/web-gateway/) | `term2 --web` | `term2 assistant --web` |
| Paired browser on a private network | `term2 --lan` | `term2 assistant --lan` |
| [Term2 Connect](/term2/remote/connect/) | `term2 --remote` | `term2 assistant --remote` |
| [One request](/term2/using-term2/non-interactive/) | `term2 --prompt "Review this diff"` | `term2 assistant --prompt "Review my priorities"` |

Put the access flag directly after `term2` or `term2 assistant`. `--browser`, `--wifi`, and `--connect` are aliases for `--web`, `--lan`, and `--remote`, respectively. Choose either LAN pairing or Connect, not both.

**Upgrading:** Replace `term2-web` with `term2 --web` and `term2 "request"` with `term2 --prompt "request"`. `--assistant` and `--server` still work as aliases for `assistant` and `--remote`.

## Interactive & Non-Interactive CLI (`term2`)

```
Usage:
  $ term2 [options]
  $ term2 [options] -i "initial message"
  $ term2 [options] --prompt "request"
  $ term2 [options] --resume [conversation-id|ls]
```

| Flag | Alias | Type | Default | Description |
| :--- | :---: | :--- | :--- | :--- |
| `--prompt` | — | String | — | Send one request and exit. `-p` selects a provider. |
| `--interactive` | `-i` | Boolean | `false` | Open the TUI and submit the positional prompt as its first input. |
| `--lite` | `-l` | Boolean | `false` | Start in the Bare profile. |
| `--profile <name>` | — | String | Saved profile (Bare on fresh settings) | Select a profile. `standard`, `full` and `lite` resolve to Bare. |
| `--model <model>` | `-m` | String | Configured | Model pattern or ID. Supports `provider/id` and optional `:<thinking>` (e.g. `o3-mini:high`). Bare `-m`/`--model` opens the interactive picker in a TTY. |
| `--provider <provider>` | `-p` | String | Configured | Override the configured provider (e.g. `openai`, `openrouter`, `grok`, `codex`). |
| `--reasoning <effort>` | `-r` | String | Configured | Set reasoning effort (`default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`). |
| `--auto-approve` | — | Boolean | `false` | Non-interactive mode: select `--approval-mode auto`, so the approval reviewer decides what would otherwise be refused. An explicit `--approval-mode` wins; a saved `unattended` or `always` is kept. |
| `--approval-mode <mode>` | — | String | Saved setting | Approval policy: `off`, `auto`, `unattended` or `always`. |
| `--show-review` | — | Boolean | `false` | Show AI assessments in human approval prompts. |
| `--quiet` | `-q` | Boolean | `false` | Suppress non-error diagnostics on stderr in non-interactive mode. |
| `--show-reasoning` | — | Boolean | `false` | Stream reasoning/thinking deltas to stderr in non-interactive mode. |
| `--json` | — | Boolean | `false` | Emit newline-delimited JSON (NDJSON) events on stdout in non-interactive mode. |
| `--ssh <user@host>` | — | String | — | Enable SSH mode for a remote host. |
| `--remote-dir <path>` | — | String | — | Remote working directory. |
| `--ssh-port <port>` | — | Number | `22` | SSH port. |
| `--grok-login` | — | Boolean | `false` | Log in to xAI Grok via browser PKCE OAuth and exit. |
| `--codex-login` | — | Boolean | `false` | Log in to OpenAI Codex/ChatGPT via browser PKCE OAuth and exit. |
| `--list-models [search]` | — | Boolean / String | `false` | Print available models grouped by provider, filtered by an optional search term. |
| `--refresh` | — | Boolean | `false` | With `--list-models`, bypass the model catalog cache and re-fetch from provider APIs. |
| `--resume [id\|ls]` | `-R` | Boolean / String | `false` | Resume the last conversation, a specific ID, or list recent conversations (`ls`). Add a prompt after an explicit ID (or `last`) for a headless continuation. |
| `--goal <text>` | — | String | — | Set a durable session outcome (up to 2,000 characters). |
| `--goal-criteria <text>` | — | String | — | Optional success criteria (up to 2,000 characters); requires `--goal`. |
| `--discord-input` | — | Boolean | `false` | Opt the interactive session into Discord input; requires a local control socket. See the [Discord bridge](/term2/remote/discord/). |
| `--control-socket[=<name>]` | — | Boolean / String | `false` | Enable a local control socket for the interactive TUI. |
| `--fork` | — | Boolean | `false` | Fork the resumed conversation into a new session branch (requires `--resume`). |
| `--in-process` | — | Boolean | `false` | Host the session in this process instead of the [term2 daemon](#daemon-term2-daemon). Any command accepts it. |
| `--help` | `-h` | Boolean | `false` | Show help message and exit. |
| `--version` | `-v` | Boolean | `false` | Show version number and exit. |

---

## Daemon (`term2 daemon`)

Local sessions run in one background daemon per user. The first launch starts it, and the terminal UI, prompts, `term2 serve` (and the web UI) and `term2 acp` connect to it, so one session can be open in the terminal and the browser at once. An auto-started daemon exits after ten minutes with no attached client, session, turn or background task. An idle daemon from another term2 version is replaced by the next launch.

| Form | Description |
| :--- | :--- |
| `term2 daemon status` | Print JSON with the daemon and protocol versions, PID, and counts of attached clients, sessions, turns and background tasks. |
| `term2 daemon stop [--force]` | Ask the running daemon to shut down gracefully, letting active work finish; `--force` stops it immediately. |
| `term2 daemon [start]` | Run the daemon in the foreground, for diagnosis. It stays up until stopped unless you pass `--idle-exit-ms <ms>`. |

`--in-process`, `TERM2_IN_PROCESS=1` or `TERM2_DAEMON_MODE=0` runs a launch without the daemon. SSH sessions, `term2 serve` with a custom `--issuer` or `--audience`, ACP v1 clients and Windows run in-process automatically.

The daemon keeps the environment of the client that started it. A launch whose provider credentials, endpoints, proxy or TLS settings, or settings directory differ from the daemon's is refused; see [troubleshooting](/term2/troubleshooting/#7-the-daemon-refuses-a-launch). The [daemon reference](https://github.com/qduc/term2/blob/main/docs/reference/local-daemon.md) covers socket locations, separate conversation stores and which variables reach the daemon.

---

## Sandbox Network Approvals (`term2 sandbox-network`)

| Form | Description |
| :--- | :--- |
| `term2 sandbox-network allow <host> <port>` | Grant a host-and-port approval for the current project. |
| `term2 sandbox-network revoke <host> <port>` | Revoke a host-and-port approval for the current project. |
| `term2 sandbox-network listen allow` | Grant the current project listener approval. |
| `term2 sandbox-network listen revoke` | Revoke the current project listener approval. |

See [sandbox network access](/term2/safety/sandbox/) for platform details and the risks of listener access.

---

## Term2 Connect (`term2 --remote`)

Put the command first. These commands manage [personal remote access](/term2/remote/connect/), not the private `term2 serve` gateway.

| Command | Effect |
| :--- | :--- |
| `term2 --remote` | Start the local browser interface and connect if already registered. On first interactive use, prompt for remote access (default: no). |
| `term2 --login-connect` | Register this computer with a five-minute confirmation code, then exit without starting a server. |
| `term2 --logout-connect` | Disconnect remote access and forget the local registration. Use **Remove** on the account page to revoke it there too. |
| `term2 --remote install` | Start a registered computer's per-user service and enable startup at login on Linux (systemd) or macOS. Uses defaults, including read-write access. |
| `term2 --remote status` | Show the service manager's status, not the status of a foreground server or a browser connection. |
| `term2 --remote stop` | Stop the service without removing its definition. |
| `term2 --remote uninstall` | Stop and remove the service, keeping the registration. |

For first registration with `--remote` or `--login-connect`, use `--name <machine>` to override the hostname and `--origin <url>` to override `https://connect.term2.dev`. Names must start with a letter or digit and use 1–48 ASCII letters, digits, hyphens or underscores. The origin must be HTTPS or `http://127.0.0.1:PORT` for local testing.

Foreground `--remote` also accepts `--port <port>` (overrides `PORT`, default 3000) and `--read-only` for folder access. Service commands don't accept these flags. Use `term2 --web` for a local-only launch that ignores Connect registration.

## Web Gateway Launcher (`term2 serve`)

```
Usage:
  $ term2 serve --local-owner <userId> --pairing [options]
```

| Flag | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `--local-owner <userId>` | String | **Yes** | Local operator user ID owning the gateway and workspaces. |
| `--state-dir <dir>` | String | No | Absolute gateway state directory. Default: `gateway` under `$XDG_STATE_HOME/term2-nodejs` or `~/.local/state/term2-nodejs`. |
| `--socket <path>` | String | No | Unix domain socket path (default: `<state-dir>/gateway.sock`, mode 0660). Mutually exclusive with `--listen`. |
| `--listen <host:port>` | String | No | TCP host:port for TLS network mode. Mutually exclusive with `--socket`. Requires `--tls-cert` and `--tls-key`. |
| `--tls-cert <pem>` | String | Conditional | TLS certificate PEM path (required with `--listen`). |
| `--tls-key <pem>` | String | Conditional | TLS private key PEM path (required with `--listen`). |
| `--allow-remote` | Boolean | No | Allow binding non-loopback network interfaces with `--listen`. |
| `--pairing` | Boolean | Conditional | Enable interactive client pairing mode for initial credential setup. |
| `--bff-key <kid>=<pem>` | String | Conditional | A trusted client's public key (by key ID and public-key PEM path) for signed requests (repeatable). |
| `--issuer <iss>` | String | No | Expected token issuer value for client authentication. |
| `--audience <aud>` | String | No | Expected token audience value for client authentication. |
| `--allow-write` | Boolean | No | Allow `read_write` workspace grants. Without this flag, every admitted workspace root is read-only. |

Gateway examples must include either `--pairing` or `--bff-key`. In BFF-only mode, the browser does not pair or call the gateway directly; the BFF holds the key. BFF-key clients may assert `--local-owner`.
