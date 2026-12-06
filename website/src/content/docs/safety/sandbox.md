---
title: Shell Sandbox
description: Shell sandboxing policies, path protections, and network isolation.
---

The shell sandbox restricts which files a command can read or write and which network hosts it can reach. Commands that require the sandbox fail if its runtime is unavailable.

If term2 reports a missing sandbox dependency, install the named program and make sure it is on the `PATH` inherited by term2. On Linux this includes `bwrap` and `socat`. For initialization failures, check the term2 logs. A failed sandbox does not automatically allow the command to run outside it; an unsandboxed run still requires explicit approval.

For most projects, keep the default `standard` policy: commands can write inside the workspace and authorized temporary directories, while sensitive paths are protected. Use `/sandbox` to toggle the sandbox, or `/settings` to change its policy. Choose `strict` if you also want to restrict general reads outside the workspace.

If a command needs documentation outside the workspace, add a read allowance below. If it needs network access, see the network setting before changing it. Sandbox settings apply to shell commands; see [approvals](/term2/safety/approvals/) for when term2 asks to run them.

## Sandbox Policies (`sandbox.readPolicy`)

You can toggle the sandbox at any time with `/sandbox`, or configure policies via `/settings`:

### `standard` Policy (Default)
- **Filesystem Writes**: Strictly restricted to the workspace root directory and Term2's scratch directory, which shell commands see as `$TMPDIR` (on Linux `/tmp/<user>/term2-nodejs`). Plain `/tmp` is not writable; a write there fails and the error names `$TMPDIR`. With the sandbox off, a shell redirect to plain `/tmp` needs approval like any other path outside the workspace.
- **Sensitive Path Guard**: Blocks reading from sensitive credentials, secrets, and configuration directories:
  - `~/.ssh`
  - `~/.aws`
  - `~/.kube`
  - `~/.docker`
  - `~/.netrc`
  - Shell history files.
  - Term2's own settings and config directories, which hold your API keys (`settings.json`) and sign-in tokens. A `term2` started inside the sandbox therefore finds no keys; give it its own with `TERM2_CONFIG_DIR` and, on Linux, `XDG_STATE_HOME`.
  - Other coding agents' token files, such as `~/.codex/auth.json`, `~/.grok/auth.json` and `~/.claude/.credentials.json`.

These protections need the sandbox. With it off, a shell command is checked only by a path heuristic, which a determined command can get around.

On native Windows, sandboxed commands run in Git Bash under a separate Windows account. Term2 sets `TMPDIR`, `TEMP`, and `TMP` to its workspace scratch directory. When Term2 can prepare a project cache for a writable session, npm, pnpm, and pip use that cache instead of your ordinary user caches.

### `strict` Policy
- **Filesystem reads**: In addition to write restrictions, restricts read access exclusively to the active workspace directory and standard toolchain binaries.
- **Home & System Isolation**: Blocks general reads of the user's home directory and system root directories (`/etc`, `/var`, `/root`).

## Network Access (`sandbox.allowNetworking`)

With the default setting, a new destination reached through the sandbox proxy
requires a host-and-port approval. Approve it once for the current command or
remember it for the project. Linked Git worktrees reuse the same approval.

For CI and other headless runs, provision an approval in the project directory
with `term2 sandbox-network allow <host> <port>`. Use
`term2 sandbox-network revoke <host> <port>` to remove it. Set
`sandbox.allowNetworking` to `false` to disable external network access.

On macOS, `term2 sandbox-network listen allow` separately permits local listeners
and direct loopback connections for the project. Bind development servers to a
loopback address to keep them local. While a background sandboxed command is
running, use a host browser or terminal to reach its listener.
On Windows, Term2 uses the runtime's default installation with loopback access
blocked. Per-project listener approval is unavailable.

## Custom Path Allowances (`sandbox.allowReadExtra`)

To allow the agent to read reference documentation or sibling libraries outside the project root without disabling the sandbox:

```json
{
  "sandbox": {
    "allowReadExtra": [
      "/usr/local/share/doc",
      "/opt/shared-libraries"
    ]
  }
}
```

## Read-only Gateway Sessions

A read-only grant blocks workspace writes even if the directory is writable. Workspace writes require both `term2 serve --allow-write` and a `read_write` grant.

In a read-only session, every shell command runs inside the filesystem sandbox with workspace writes disabled, even when `sandbox.enabled` is off; that setting applies only to read & write sessions. A request to run unsandboxed still runs sandboxed, and the session gets no Docker host control. If the sandbox cannot run on this machine, or the folder is reached over SSH, the session offers no shell tool and tells the model to use the read and search tools instead. Approval does not turn an unsandboxed general-purpose shell into a read-only one. This is a gateway-session policy, not a claim that every tool or remote service is covered by the shell sandbox.
