# term2

[![npm version](https://img.shields.io/npm/v/@qduc/term2.svg?style=flat-square)](https://www.npmjs.com/package/@qduc/term2)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24-339933.svg?style=flat-square)](https://nodejs.org)

**An open-source terminal coding agent for long runs you don't sit through.** Give it a goal, leave it running, and come back to checked work: the goal survives a resume, an independent check decides when it is done, and memory carries across sessions.

Set a goal with `--goal` and term2 keeps working toward it across resumes and context rollovers. Before a goal counts as done, an independent check compares the actual changes with the outcome you asked for. In `unattended` mode an AI reviewer approves commands, anything it won't approve is refused instead of waiting for you, and changed files are snapshotted first so they can be restored. You pick the model: ChatGPT sign-in, an API key, or a local server.

[Homepage](https://term2.dev/) · [Documentation](https://qduc.github.io/term2/)

**In the terminal**, with smart approval on: a support ticket says an invoice is a cent too high. term2 reads the code, finds the rounding bug, fixes it, adds a regression test and runs the suite. Nobody approves anything.

![term2 in the terminal tracing a one-cent invoice rounding bug to its cause, fixing it, adding a regression test and running the tests](docs/demo/terminal.gif)

**In the browser** (`term2 --web`), same approval mode: pick smart auto-approve, ask for a CSV export endpoint, and watch it write the code and tests.

![term2 in the browser: smart auto-approve selected, a CSV export requested, tool activity, and the finished summary](docs/demo/web.gif)

Both runs use the same small invoicing API as a stand-in project, on a ChatGPT login.

[Homepage](https://term2.dev/) · [Documentation](https://qduc.github.io/term2/) · [First run](https://qduc.github.io/term2/getting-started/first-run/) · [Web interface](https://qduc.github.io/term2/remote/web-gateway/) · [Safety](https://qduc.github.io/term2/safety/approvals/) · [Changelog](CHANGELOG.md)

## Why term2

- **Goals that outlast the session.** `--goal` or `/goal set` stores an outcome and optional criteria. The goal persists across resume and rollover, and the agent has to report progress on it before a turn can end.
- **An independent check on "done".** Goal completion is verified against the actual changes before it is marked achieved (on by default, `agent.completionVerification`). Headless runs with a goal stop cleanly once that check passes.
- **Memory across sessions.** Persistent project memory is on by default and shared across a repo's worktrees.
- **Runs that survive a bad network.** 2.9.0 retries dropped and cut-off model streams (6 retries by default, up from 2) and keeps only the retried answer.
- **Leave it running.** `/detach` or closing the terminal leaves the session working in the background daemon, and prints how to rejoin.
- **One session, three ways in.** Use the terminal UI, a local browser interface (`term2 --web`), or an editor that speaks ACP, such as Zed or JetBrains Air. They share a background daemon, so a session started in the terminal also shows up in the browser, where you can read it and follow a running turn live. To continue or approve it, use the terminal.
- **Your model, your account.** Log in with ChatGPT/Codex or Grok, use an OpenAI or OpenRouter key, or add Anthropic, Gemini or a local endpoint (Ollama, llama.cpp). Switch with `/model`.
- **Subagents and background tasks.** Explorer, worker and reviewer subagents, and background tasks you can follow or stop. Subagents can optionally run on [Claude Code or Antigravity](https://qduc.github.io/term2/modes/subagents/#run-subagents-on-claude-code-or-antigravity-optional).
- **Sessions you can return to.** Resume or fork a saved conversation, run it headless from a script, or work on a remote project over SSH (experimental).

## Quick start

You need Node.js **24 or newer** and access to a model provider.

**On Windows, use WSL2 for the best experience.** Install Node.js and Term2 inside your WSL2 Linux distribution. Native Windows support is best effort and does not include the local daemon. See [installation](https://qduc.github.io/term2/getting-started/installation/) for details.

```bash
npm install --global @qduc/term2
term2 --version
```

On Linux, sandboxed shell commands also need `bubblewrap` (`bwrap`), `socat` and `ripgrep` (`rg`); install them with your package manager. If the sandbox is enabled but unavailable, shell commands fail rather than run unsandboxed. See [installation](https://qduc.github.io/term2/getting-started/installation/) for platform details.

**Terminal.** Authenticate, then open a project:

```bash
# ChatGPT / Codex: browser login (or /providers → Add Provider → Codex inside term2)
term2 --codex-login

# Or an OpenAI API key for this shell
export OPENAI_API_KEY="your-api-key"

cd /path/to/your/project
term2 --model
```

OpenRouter and Grok are built in. Anthropic, Gemini and local endpoints are added through `/providers`; an API key alone does not register them. See [provider setup](https://qduc.github.io/term2/providers/).

Ask it to explain the project, fix a bug or build a feature. Valid workspace edits apply without a prompt, and shell commands ask first under the default settings. Review the diff before you commit.

Choose coding or your Assistant, then choose where to use it:

| Access | Coding | Assistant |
| --- | --- | --- |
| Terminal | `term2` | `term2 assistant` |
| Browser on this machine | `term2 --web` | `term2 assistant --web` |
| Paired device on your LAN | `term2 --lan` | `term2 assistant --lan` |
| Term2 Connect | `term2 --remote` | `term2 assistant --remote` |
| One request, then exit | `term2 --prompt "Review this change"` | `term2 assistant --prompt "Review my priorities"` |

**Upgrading:** replace `term2-web` with `term2 --web` and `term2 "request"` with `term2 --prompt "request"`. Bare words are commands, not one-off requests. Use `term2 -- assistant` to send the literal word `assistant`. `-p` still selects a provider. Existing `--assistant`, `--once` (Assistant) and `--server` invocations remain supported.

**Phone: [Term2 Connect](https://qduc.github.io/term2/remote/connect/) (preview).** On your computer, run:

```bash
term2 --remote
```

1. Answer **y** for remote access. Sign in with GitHub and confirm the computer name and matching code. Only approve your own request: this account can control Term2 while the computer is connected.
2. Add your project in the local browser interface. Keep the terminal open and the computer awake.
3. Scan the QR code or [open Term2 Connect](https://connect.term2.dev/account) on your phone. Sign in with the same account and choose **Open**. Start a web chat, review approvals and follow progress from your phone.

Press Enter instead of **y** on first run to stay local. Once registered, `--remote` reconnects automatically. See the [phone guide](https://qduc.github.io/term2/remote/connect/) for screenshots, background startup, self-hosting and revocation.

**Browser.** `term2 --web` starts the web interface and its private gateway together:

```bash
term2 --web
```

Open `http://127.0.0.1:3000`. It is local and single-user: pick a folder and grant it read-write or read-only, or start with `--read-only` to allow only read-only grants. Don't expose it to other people. See [web setup](https://qduc.github.io/term2/remote/web-gateway/).

For your own phone or laptop on a trusted LAN, run `term2 --lan`. Verify the HTTPS certificate fingerprint against the terminal, then scan the QR code or enter the six-digit code. Manage browsers in **Settings → Devices** on localhost. `--lan --no-tls` uses unencrypted HTTP, including for pairing. `--lan --no-auth` skips pairing and grants owner access to **anyone who can reach the listener**.

**Editor.** Point an ACP client at:

```bash
term2 acp --provider <provider> --model <exact-model-id>
```

See the [ACP reference](https://qduc.github.io/term2/reference/acp-v2/).

Hosted providers receive the conversation context and tool results for your requests, and their billing and account limits apply.

## Assistant mode

On Linux and macOS, run `term2 assistant` from any folder. Give the assistant
a goal or just say hello. It resumes the most recently updated chat, automatically
summarizes older turns and keeps a short project handoff. Ordinary Term2 chats
stay separate. The assistant uses your Term2 providers and reasoning settings.

On your first interactive launch without a prompt, Term2 suggests a model for the
assistant. It looks at your smart models, favorites, balanced models and default,
preferring a subscription when available. Press Enter to accept or type a name
to search. The choice stays with the assistant across terminal and Connect
chats, even when your regular Term2 model changes. To change it later, run
`term2 assistant --onboard`. If you haven't configured a model yet, the
terminal walks you through provider setup.

After model selection you're in the shared conversation. The assistant acts
as your chief of staff. It can investigate what needs attention using its
available tools and ask about priorities it can't infer. Give it a task and
it can get straight to work. You can correct it in the same chat, for example
“Checkout shipped. Refunds are the priority for Friday.”

When background workers are available, the assistant is instructed to delegate
substantial coding tasks by default, then review and verify the results. It handles
questions and quick fixes directly. You can ask it to do the work itself instead.
This default does not change ordinary Term2 chats.

Run `term2 assistant --web` (default port 3001) and open the local address
it prints. Use `term2 assistant` for the same desk in the terminal. Both
continue your existing Assistant conversation and use its workspace.

For quick questions, the Assistant answers directly. For longer requests,
it should tell you what it’ll do first, then report the result. If it starts
work without an update, Term2 adds a short acknowledgement. If it ends your
turn without an answer, Term2 asks the model once more to send just the
answer through `tell_user`. That extra request uses your model allowance
and cannot run work tools. A pending background task can finish later and
wake the Assistant to report back.
Open **Work** for delegated tasks and recent actions. Approvals stay in the
conversation. Ordinary model prose is discarded, not stored as a scratchpad.
This separation is not an access boundary. Tool inputs and results can still
appear in activity and session history.

For a one-off request, run `term2 assistant --prompt 'Review my open commitments'`.
Public messages go to standard output, separated by blank lines. A run that
finishes without a reply exits with an error. For a
worker that must use a specific model, ask for a background review and name
the model and the files it needs. The worker's file scope still applies.

Opening chat alone makes no discovery request. Your first message starts the
work. As in any Term2 chat, tool results can go to your chosen model and
normal access and approval rules apply. The assistant's session browser stays
within its workspace. Existing setup notes remain available as background.

The local assistant follows your Term2 shell sandbox and approval settings.
With the sandbox disabled, commands can use your existing GitHub CLI login
and access files outside the desk as your OS user. Approval mode `always`
can allow commands without prompting. The sandbox is on by default.

While the assistant server runs, both clients use a sandboxed shell. If you
have an unsandboxed terminal open, close it first, start the server, then
reopen the terminal. To return to local shell access, stop the server and
reopen the assistant. The conversation stays the same.

If a conversation stops answering, choose **New chat** in the Assistant
header or type `/new` in the Assistant terminal when idle. Neither action
asks the model for a handoff. The new chat starts without the old messages
or goal. Both chats share desk files, notes and any saved handoff.
In the browser, the first send creates the chat. Open **Assistant ▾** to
return to chat history. In the terminal, use `/resume`. Other open clients
and existing work stay with their original chat.

In the assistant terminal, `/clear` starts a fresh working context in the same
chat. An open Connect client follows along. The active model reviews the
current conversation text, available text summaries and previous handoff
and decides what to keep in private `desk/HANDOFF.json`. This uses a separate
tool-free request at your usual rate when there is text to review. If the
review or save fails, your conversation stays in place.

The handoff is background for future turns when project instructions are
enabled. Earlier messages remain in history. Clearing context does not
erase data, cancel background work or change your goal.

```bash
term2 assistant --home                  # Print the local Git home
term2 assistant                         # Pick up recent work in the shared chat
term2 assistant --onboard               # Change your assistant model
term2 assistant --add api ./api HEAD    # Add an isolated worktree
term2 assistant --status                # Show projects and local changes
term2 assistant --prompt "What needs my attention?"
term2 assistant --web                   # Local browser on port 3001
term2 assistant --lan                   # HTTPS and device pairing on your LAN
term2 assistant --remote                # Optional Connect access on port 3001
```

First use requires Git and creates `assistant/` under Term2's data directory.
There is no remote or automatic publication. Customize `desk/AGENTS.md` there.
Project checkouts, notes, status and the generated model guide are ignored by
the home repo. Use trusted source repositories for `--add` because Git can run
checkout hooks. The source repository gains a branch and worktree registration.

The assistant uses the local daemon. The optional server has its own Connect
registration. Pairing it gives that account access to the assistant conversation,
including terminal messages, and the desk workspace while the server runs.
Choose `--remote --name NAME` for another computer. Use
`term2 assistant --logout-connect` to forget its local registration.

## Common commands

Type `/` to browse commands, or type a name to narrow the list.

| To…                         | Use…                                                          |
| --------------------------- | ------------------------------------------------------------- |
| Switch models               | `/model` or `Ctrl+O`                                          |
| Manage provider connections | `/providers`                                                  |
| Change approval mode        | `/auto-approve` or `--approval-mode`                          |
| Resume a conversation       | `term2 --resume`; `term2 --resume ls` lists saved sessions    |
| Try another approach        | `term2 --resume <session-id> --fork`                          |
| Work over SSH               | `term2 --ssh user@host --remote-dir /path/to/project`         |
| Ask a one-off question      | `term2 --prompt "Explain the difference between a merge and a rebase"` |

`--prompt` runs non-interactively and never asks: anything that would wait for a person is refused. See the [scripting guide](https://qduc.github.io/term2/using-term2/non-interactive/), including the [migration notes for 1.x](https://qduc.github.io/term2/using-term2/non-interactive/#upgrading-from-1x).

On supported platforms, sessions default to a per-user background daemon that starts on first use and exits after ten idle minutes. `term2 daemon status` and `term2 daemon stop` manage it; `--in-process` skips it. See the [daemon reference](docs/reference/local-daemon.md).

## Safety defaults

Interactive sessions start with shell approval `off` (ask every time) and the shell sandbox enabled. Commands run in an OS sandbox that fails closed. Both are settings, so check what your session is using. The sandbox covers shell commands only; it does not cover providers, external MCP servers or every tool.

The four approval modes are `off`, `auto`, `unattended` and `always`. You can switch to an AI reviewer (`auto`) or to `unattended`, which refuses anything the reviewer cannot approve and snapshots your workspace first. The reviewer is a model, not a security boundary. With the sandbox off or unavailable, or over SSH, the AI reviewer is the only layer between an approved command and your machine. Read [approvals](https://qduc.github.io/term2/safety/approvals/) and [sandbox boundaries](https://qduc.github.io/term2/safety/sandbox/) before relaxing them.

## Status

Supported: the terminal UI, headless runs (including `--resume` and JSON output), the local web interface, stable ACP v1, and the [Discord bridge](docs/reference/discord-bridge.md) for opted-in sessions.

Experimental, and may change between releases: SSH remote projects, ACP v2, and the standalone control socket (`term2 control`).

This README tracks `main`; npm releases can lag behind it. Check `term2 --version` and the [changelog](CHANGELOG.md) when a feature here seems to be missing.

## Develop from source

Use Node 24 and pnpm 11:

```bash
git clone https://github.com/qduc/term2.git
cd term2
pnpm install --frozen-lockfile
pnpm build
pnpm start --help
```

Read [AGENTS.md](AGENTS.md) before changing code, and see the [repository docs index](docs/README.md) for architecture, contracts and operational guides. The documentation site lives in [`website/`](website/):

```bash
pnpm --dir website install --frozen-lockfile
pnpm --dir website build
pnpm --dir website preview
```

## License

[MIT](LICENSE).
