---
title: Web Interface and Gateway
description: Start the bundled local browser interface or run the private gateway separately.
---

## Personal remote control (preview)

Use matching preview builds of Term2 and [Term2 Connect](https://github.com/qduc/term2-connect) on a supported Unix host with the optional WebRTC binding installed. Configure a provider and grant a workspace locally first. Remote control doesn't include provider administration, folder selection or binary image retrieval.

```bash
term2 --server --origin https://connect.example.org --name workstation
```

For the default coordinator, run `term2 --server` without arguments. On first interactive launch, press Enter for local-only access or answer **yes** to connect. On a desktop Term2 tries to open the browser. Sign in, check that the name and five-minute code match your terminal, and confirm. Never share this code. On later starts, `term2 --server` uses the saved registration.

For SSH or a headless machine, open the displayed `/account` URL yourself and enter the code under **Connect a computer**. Without an interactive terminal the server won't ask or register automatically: run `term2 --login-connect` first, with the same optional `--origin` and `--name` flags. The default origin is `https://connect.term2.dev`. Self-hosters can specify a trusted HTTPS origin or `http://127.0.0.1:PORT` for local testing.

On your phone, scan the QR code shown after **Remote online** or visit the displayed account URL. The QR code opens the account page; it does not sign you in. Sign into the same account and select **Open**. Use the computer name above the chat to switch computers or disconnect. You trust both the account and the coordinator serving the browser code and authorizing connections. Agent traffic uses a direct WebRTC connection; some networks prevent direct connections. There is no TURN fallback yet.

Keep the terminal open and the computer awake. To keep serving after closing the terminal on Linux (systemd user service) or macOS (LaunchAgent), stop the foreground server with Ctrl+C after registering, then run `term2 --server install`. The service starts immediately and at login, with the default port and read-write mode. Use `term2 --server status` to check it, `term2 --server stop` to stop until next login, or `term2 --server uninstall` to remove it without forgetting the registration.

`--server` runs the local web interface on loopback, plus an outbound connection if enrolled. `term2-web` remains local by default even when enrolled. Losing the coordinator disconnects remote access, not the local server or active turns. To disconnect locally and forget the machine credential, run `term2 --logout-connect`. Use **Remove** on the account page to invalidate the registration there as well.

## Start the browser interface

Install or update `@qduc/term2`, then run:

```bash
term2-web
```

Open `http://127.0.0.1:3000`. The command starts both the browser app and its private gateway; you don't need a checkout, a separate build, or a pairing code. Press `Ctrl+C` to stop both. If port 3000 is already taken, run `term2-web --port 3001` (or `PORT=3001 term2-web`).

On your first visit, select **Connect**, then sign in with ChatGPT, use an API key, or connect a local or custom server. Choose a model and select **Continue setup**. Select **Browse** to choose a folder and confirm access; Term2 opens a draft for that folder. You can type a question before setup is complete, but you need a usable model to send it. A suggested question fills the draft without sending. Use the left sidebar to switch folders, start multiple chats in the same folder, or return to an earlier chat.

The web app uses the same saved settings and provider credentials as the CLI. If you already set up a provider there, don't enter the key again. Start `term2-web` from the same shell environment if your CLI gets its credentials from environment variables. If a chat needs an API key that hasn't been configured, it will point you to **Settings**.

This is a single-user interface bound to loopback by default. You can pick a folder the user running Term2 can read and grant it read-and-write or read-only access. Approval mode controls which actions ask for approval. To allow only read-only grants, pass `--read-only`:

```bash
term2-web --read-only
```

Unlike `term2-web`, a separately run `term2 serve` gateway stays read-only unless you pass `--allow-write`.

In a writable session, a direct foreground shell call can request a one-time escape from the shell sandbox. The configured approval mode governs that request; an approved command can access files outside the selected folder. Read-only sessions cannot grant a shell escape.

The gateway stays private: the launcher uses a temporary Unix socket on macOS and Linux and loopback TLS with a per-launch certificate on Windows. Gateway session state persists across launches.

## Pair your own devices on a trusted LAN

Run `term2-web --lan` to add an HTTPS listener while keeping the local HTTP address. If several private IPv4 addresses are available, choose one explicitly, for example `term2-web --lan 192.168.1.10 --port 3001`. The port applies to both addresses. Do not forward it to the internet.

1. Scan the terminal QR code or open the printed LAN URL on your device. The QR code contains the pairing secret; keep the terminal output private.
2. The certificate is self-signed. Before accepting a browser warning, compare the certificate's SHA-256 fingerprint with the terminal. If you can't verify it, don't continue.
3. If you opened the URL manually, enter the six-digit code. It works once and expires after five minutes or five guesses. The paired browser has owner access for 30 days, including after a restart on the same address and port.

### Managing browsers

In the running terminal press `p` for a fresh code, `s` to show the QR code, `d` for details, `?` for help or `q` to stop. Type `revoke <id>` and press Enter to disconnect a browser. With `--verbose` or piped output, the dashboard becomes a log; use `pair`, `devices` and `revoke <id>` followed by Enter.

In **Settings → Devices** on `http://127.0.0.1:3000`, generate a new code, rename a browser or revoke one or all pairings. On a LAN browser, this section shows only that browser and lets you log out. “Online” means a request was seen within the last 25 seconds. Sleeping tabs may appear offline. A disconnected browser retries automatically. An expired or revoked device must pair again.

The certificate, private key and hashed device tokens live under `~/.term2/web-lan/<ip>-<port>/`. Keep that directory private. Use a dedicated host: browser cookies are not isolated by port.

### Transport and access options

| Command | LAN transport | Access |
| --- | --- | --- |
| `term2-web --lan` | HTTPS (generated certificate) | Pairing |
| `term2-web --lan --cert chain.pem --key key.pem` | HTTPS (your certificate) | Pairing |
| `term2-web --lan --no-tls` | HTTP | Pairing |
| `term2-web --lan --no-auth` | HTTPS | Unrestricted |
| `term2-web --lan --no-auth --no-tls` | HTTP | Unrestricted |

Supply both PEM files together. The certificate must include the selected LAN IP as an IP subject alternative name, and the browser must trust its issuer to avoid a warning.

**`--no-tls` exposes everything sent over the network**, including codes, session cookies, commands and replies. Pairing does not prevent interception or tampering. Only consider this on an isolated network. Some browser features such as clipboard access may not work. HTTP and HTTPS pairings are separate: switching protocols requires a separate pairing, and managing one list does not revoke the other.

**`--no-auth` disables pairing for that launch.** Its QR code opens the app directly. Anyone who can reach the listener gets owner access, including session history and the ability to act as you. Use only on an isolated network. This does not revoke previously paired browsers.

## Run the gateway separately

For an external client, `term2 serve` starts just the private gateway. Use `--pairing` or `--bff-key`.

## Start a local gateway

For a local client, start a gateway with a one-time pairing code:

```bash
term2 serve --local-owner developer --pairing
```

The gateway stays in the foreground and prints the pairing code to stderr. Configure the code in the client backend, not in a browser; it expires after five minutes. Workspace access is read-only by default. To use the separate web client, follow the matching server and client setup below. Stop the gateway with `Ctrl+C`.

## Browser session behavior

The browser loads a session snapshot and reconnects from the last sequence it applied. Stored event sequences can have gaps. Live observations have no cursor. Reload restores recorded history without restarting the turn or undoing tool effects.

In the browser model picker, use the Up and Down arrow keys to move through models and Enter to select the highlighted one. Provider tabs filter the list to one provider, and the search box filters by name, matching the terminal picker's ranking.

In an open chat, type `/goal <your goal>` and press Enter to set or replace its goal without sending a message to the model. Use the goal panel to mark it achieved, abandon it, or clear it.

See [shell sandbox restrictions](/term2/safety/sandbox/#read-only-gateway-sessions) for read-only workspace grants. A physically writable directory may be granted read-only access without granting runtime write permission.

## Command Syntax

```bash
term2 serve --local-owner <userId> --pairing [options]
```

The gateway runs in the foreground until interrupted (`SIGINT` / `SIGTERM`).

## Available Flags

| Flag | Type | Description |
| :--- | :--- | :--- |
| `--local-owner <userId>` | String | **Required.** The local user ID who owns the gateway instance and its workspaces. |
| `--state-dir <dir>` | String | Absolute path to native gateway state. The launcher substitutes the separate `gateway-next` directory for the old default `gateway` path; an explicit new directory avoids ambiguity. Old gateway data is never reused. |
| `--socket <path>` | String | Path to Unix domain socket for IPC (default: `<state-dir>/gateway.sock`, mode `0660`). Mutually exclusive with `--listen`. |
| `--listen <host:port>` | String | TCP host and port for TLS network mode (e.g. `127.0.0.1:8443`). Use port `0` to let the OS select a port and read it from `GATEWAY_READY`. Mutually exclusive with `--socket`. Requires `--tls-cert` and `--tls-key`. |
| `--tls-cert <pem>` | String | Absolute path to TLS certificate PEM file (required when using `--listen`). |
| `--tls-key <pem>` | String | Absolute path to TLS private key PEM file (required when using `--listen`). |
| `--allow-remote` | Flag | Permit binding to non-loopback network interfaces. Without this flag, non-loopback listen hosts are refused. |
| `--pairing` | Flag | Enable interactive client pairing mode for initial connection setup. One of `--pairing` or `--bff-key` is required; both may be set. `--allow-remote` is permitted by the parser, but do not combine it with pairing. |
| `--bff-key <kid>=<pem>` | Repeatable | Register a trusted client's public key by key ID (`kid`) and public-key PEM path for signed requests. |
| `--workspace-root <dir>` | Repeatable | Add allowed workspace root directories. Each path must be absolute. Defaults to the user's home directory. |
| `--issuer <iss>` | String | Expected token issuer value for client authentication. |
| `--audience <aud>` | String | Expected token audience value for client authentication. |
| `--allow-write` | Flag | Admit `read_write` workspace grants. Without this flag, every workspace connection is strictly read-only. Use only with an explicit `--workspace-root` narrower than `$HOME`. |

## Examples

### Local Unix Domain Socket (Default)

```bash
term2 serve --local-owner developer --pairing
```

Listens on the local Unix domain socket at `<effective-state-dir>/gateway.sock` (for example, `~/.local/state/term2-nodejs/gateway-next/gateway.sock` on Linux) with read-only workspace access restricted to your home directory. The one-time pairing code is printed to stderr and expires after five minutes; configure it in the BFF, never in the browser. In paired mode, the BFF may assert the `--local-owner` identity.

### Running the browser app separately from source

Use this setup only if you need to run the browser app separately, for example while developing `web-client/`. Build the gateway and browser app from the same source revision. Configure the CLI's provider/model first; provider credentials stay in the server process.

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js serve \
  --state-dir /absolute/path/to/new-native-state \
  --workspace-root /absolute/path/to/projects \
  --local-owner local-owner --pairing
```

In a separate terminal, configure and build the BFF from that same checkout:

```bash
export TERM2_GATEWAY_SOCKET_PATH=/absolute/path/to/new-native-state/gateway.sock
export TERM2_LOCAL_OWNER_USER_ID=local-owner
export TERM2_GATEWAY_PAIRING_ENABLED=true
export TERM2_GATEWAY_PAIRING_OTP='<current code from server stderr>'
NEXT_PUBLIC_TERM2_LOCAL_CONTROL_ENABLED=true pnpm --dir web-client build
pnpm --dir web-client start
```

Open `http://127.0.0.1:3000`. The BFF generates its private key once in `web-client/.data/gateway-client-key.pem` unless `TERM2_GATEWAY_BFF_PRIVATE_KEY_PATH` names an existing private key. Preserve that file across restarts. Pairing mode signs using its public-key fingerprint; keep `TERM2_GATEWAY_PAIRING_ENABLED=true` for that identity and remove the OTP from the BFF environment after registration. Alternatively, use `--bff-key` plus the matching `TERM2_GATEWAY_KEY_ID` with pairing disabled.

Once activation is accepted, use Local owner controls to check/select an allowed root and create a session. The private session hydration route is **POST**, even though the browser calls a public GET through the BFF. Configuration changes retain their original request key and revision, including pending results; refreshing current configuration is a separate discovery request. An unavailable replay requires an explicit reload, not a downgrade.

Read-only grants remain read-only even when the filesystem is writable. `--allow-write` permits selecting `read_write`; selecting a different access for an already saved folder returns the named conflict. To change a saved folder's access or remove it, open the folder picker and use the menu next to the folder under **Saved folders**. Changing access to read & write needs a server started with `--allow-write`. Either action restarts the folder's open chats. After an access change, existing chats keep working with the narrower of the access they started with and the folder's new access, so a chat never gains access; new chats get the folder's access. After removal, the folder's chats do not open again, even if you add the folder back. Conversation logs stay on disk; conversation migration is not part of this setup.

Cost displays distinguish the known subtotal of supplied physical request receipts from native aggregate evidence. Missing prices/aggregate history are unavailable, not zero. Child receipt views refer to the same root charges and are never added twice.

### Enabling Workspace Writes & Custom Roots

```bash
term2 serve \
  --local-owner developer \
  --bff-key web-ui=/absolute/path/to/web-ui-public-key.pem \
  --workspace-root /home/developer/projects \
  --allow-write
```

### TLS Network Mode

```bash
term2 serve \
  --local-owner developer \
  --listen 127.0.0.1:8443 \
  --tls-cert /path/to/server.crt \
  --tls-key /path/to/server.key \
  --bff-key web-ui=/absolute/path/to/web-ui-public-key.pem \
  --workspace-root /home/developer/projects \
  --allow-write
```

With `--bff-key`, the browser must not pair and must not call the gateway directly: the backend-for-frontend (BFF) holds the key and makes gateway requests. BFF-key clients may assert `--local-owner`. Do not combine `--pairing` with `--allow-remote`.

For the complete client contract, see the [Web Gateway API Reference](/term2/reference/gateway-api/).

Editors can connect through [Agent Client Protocol](/term2/reference/acp-v2/).
