---
title: Troubleshooting & FAQ
description: Common issues, file locations, stale cache recovery, and debugging steps.
---

Start with the symptom that matches what you see. If you need a configuration file, log, conversation, or model cache, see [file and directory locations](#file--directory-locations) below.

## Common Issues & Solutions

### 1. Stale Model Cache

**Symptom**: Newly released models do not appear in `/model` or `--list-models`, or deprecated model names still show up.

**Fix**:
- In the CLI, run with `--refresh`:
  ```bash
  term2 --list-models --refresh
  ```
- In the interactive model picker (`Ctrl+O`), press `Ctrl+R` to force a cache refresh directly from provider APIs.
- Alternatively, remove cached model files from your platform's cache directory:
  ```bash
  # Linux
  rm -rf ~/.cache/term2-nodejs/models/*
  ```

### 2. Missing Provider Credentials

**Symptom**: `missing-credentials`, `missing-grok-login`, or `missing-codex-login` errors.

**Fix**:
- For Grok: run `term2 --grok-login`.
- For Codex / ChatGPT: run `term2 --codex-login`.
- For API key providers: check that `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, or `ANTHROPIC_API_KEY` is exported in your current shell environment, or configure it via `/settings`.

### 3. Home Directory Start Warning

**Symptom**: term2 displays a warning when started directly in `~` (your home directory).

**Explanation**: Starting term2 in your root home directory exposes your entire user tree (downloads, desktop, documents, hidden configs) to file searches and commands.

**Fix**: Navigate to a specific project directory (`cd ~/projects/my-app && term2`) before launching.

### 4. Non-Interactive Tool Execution Fails

**Symptom**: Running `term2 --prompt "do something that writes a file"` outputs text but makes no modifications.

**Explanation**: A headless run never asks. Without flags, only work that needs no approval runs (edits inside the workspace, sandboxed shell commands); anything else is refused. With the sandbox off, most shell commands need approval. For a refusal, check stderr or the JSON event `approval_rejected`. The process can still exit with code 0.

**Fix**: Pass `--auto-approve` to let the approval reviewer decide, or `--approval-mode always` to skip review:
```bash
term2 --auto-approve --prompt "Fix the typo in README.md"
```

### 5. Web Gateway Port or Socket Conflicts

**Symptom**: `term2 serve` reports that the socket or port is already in use.

**Fix**:
- Check if an existing gateway instance is running:
  ```bash
  ps aux | grep "term2 serve"
  ```
- Kill the process holding the `--listen` port or socket path. The server removes a stale Unix socket itself and refuses to unlink a path that is not a socket; inspect or move a conflicting non-socket path instead.

### 6. Context Limit Pauses After Upgrading

Term2 does not estimate a request's size or refuse it before sending. It uses the token counts the provider reports: they schedule automatic compaction and are what `agent.maxRequestInputTokens` is checked against, if you set that ceiling. If the provider rejects a request as too long, Term2 compacts once and resends it.

Versions before 2.13.0 estimated the size first and could stop with `request_input_limit: Request cannot fit the known model capacity` on a request that would have fit. Upgrade if you see that message, then run `term2 daemon stop` so the next launch uses the new version.

New installations enable local context compaction in auto mode, but upgrades retain saved settings. If your settings contain `agent.contextCompaction.enabled: false`, enable it to opt in. Earlier releases saved `agent.maxOutputTokens: 32000`; that remains an explicit allocation. Lower it for small-window models, or remove the key from `settings.json` to use the adaptive cap (at most a quarter of a known context window and 32,000 tokens).

Non-interactive context pauses exit with code 2 and a resume hint. Review the limit before resuming; do not blindly repeat a command that may already have changed files.

### 7. The Daemon Refuses a Launch

**Symptom**: term2 exits with "the running term2 daemon cannot verify this launch environment; stop it with `term2 daemon stop` and retry".

**Explanation**: Local sessions run in a shared background daemon that keeps the environment of the client that started it. A launch whose API keys, provider endpoints or credential homes (such as `CODEX_HOME`), proxy or TLS variables, `NODE_OPTIONS` or settings directory differ from the daemon's is refused rather than run with the daemon's values. A daemon from an earlier development build fails the same way.

**Fix**: Launch from a shell with the same environment, or check for active work with `term2 daemon status`, then run `term2 daemon stop` and launch again so the daemon restarts with your environment. To skip the daemon for one launch, pass `--in-process`.

Other variables, such as `PATH`, are not compared: the daemon's tools use the values it started with until it restarts. Edits to `settings.json` need no restart; the daemon rereads the file at the next session launch.

## Term2 Connect

Start with the [phone setup guide](/term2/remote/connect/). If a step fails:

| Symptom | What to check |
| :--- | :--- |
| `--remote` is unknown | Check `term2 --version` and `term2 --help`. Older builds may use `--server` instead. |
| No browser opened or the code expired | Open the printed account URL and enter the eight-character code. If five minutes have passed, stop the foreground server and start it again for a fresh code. Don't approve a code you didn't request. |
| **My machines** is empty | Check the account ID on both devices and use the same service address. If you chose local only, restart `term2 --remote` and answer **y**. |
| The name is taken | Choose a unique name with `--name` during registration. Don't remove another computer unless you intend to revoke it. |
| **Offline** or no **Open** button | Wake the computer. Check for **Remote online** in the foreground terminal or check `term2 --remote status` for a background service. `term2 --web` alone doesn't connect. |
| **Online** but chat won't connect | Online means the computer reached Connect. Choose **Test connection** on the account page. Some networks block WebRTC. Encrypted fallback depends on both the server version and the coordinator settings. If all available paths fail, try another network and choose **Retry**. |
| **Relay busy** | The relay reached a traffic or connection limit. Allow at least 30 seconds before retrying. Check chat history before resending a message. |
| A reply disappeared after a disconnect | Reopen the chat and check its history before resending. A task can keep running on the computer while your browser is disconnected. |
| Missing project or provider | Add the folder and configure the provider on the computer, not the phone. Background services don't inherit API keys exported only in a terminal. |
| Registration refused after **Remove** | Run `term2 --logout-connect` on the computer to clear its stale registration. To reconnect, register again and restart the server. |

## File & Directory Locations

### Configuration (`settings.json`)
- **Linux**: `~/.local/state/term2-nodejs/settings.json` (or `$XDG_STATE_HOME/term2-nodejs/settings.json`)
- **macOS**: `~/Library/Logs/term2-nodejs/settings.json`
- **Windows**: `%LOCALAPPDATA%\term2-nodejs\Log\settings.json`

If term2 refuses to start with "it is settings version N, written by a newer Term2", a newer
term2 wrote the file. Upgrade term2, or move the file aside to start with default settings; the
file is left unchanged.

OAuth tokens are stored separately under `envPaths('term2').config` (Linux example: `~/.config/term2-nodejs/`; macOS Preferences). `TERM2_CONFIG_DIR` overrides it; this is not the settings state/log directory.

### Application Logs
- **Linux**: `~/.local/state/term2-nodejs/logs/` (or `$XDG_STATE_HOME/term2-nodejs/logs/`)
- **macOS**: `~/Library/Logs/term2-nodejs/logs/`
- **Windows**: `%LOCALAPPDATA%\term2-nodejs\Log\logs\`

### Conversation History
- **Linux**: `~/.local/share/term2-nodejs/conversations/` (or `$XDG_DATA_HOME/term2-nodejs/conversations/`)
- **macOS**: `~/Library/Application Support/term2-nodejs/conversations/`
- **Windows**: `%LOCALAPPDATA%\term2-nodejs\Data\conversations\`

### Model Catalog Cache
- **Linux**: `~/.cache/term2-nodejs/models/` (or `$XDG_CACHE_HOME/term2-nodejs/models/`)
- **macOS**: `~/Library/Caches/term2-nodejs/models/`
- **Windows**: `%LOCALAPPDATA%\term2-nodejs\Cache\models\`
