---
title: First Run
description: Connect a provider, set a goal, and run a session you can leave and resume.
---

[Install term2](/term2/getting-started/installation/), then sign in or set an API key.

## 1. Connect a provider

### ChatGPT / Codex login

```bash
term2 --codex-login
```

Sign in with an eligible ChatGPT account. This saves your credentials. Choose a Codex model in the next step.

### OpenAI API key

Set your own key in the shell where you will launch term2:

```bash
export OPENAI_API_KEY="your-api-key"
```

For OpenRouter, use `OPENROUTER_API_KEY`; for Grok, use `term2 --grok-login`. Direct Anthropic, Gemini, and local endpoints first need a custom provider entry through `/providers` or settings. Setting their environment variables alone does not register the provider. See [provider setup](/term2/providers/) and [authentication](/term2/providers/authentication/).

## 2. Open a project and choose a model

```bash
cd /path/to/your/project
term2 --model
```

Select a model **from the provider you authenticated**. Bare `--model` opens the picker in an interactive terminal with no prompt on the command line. It does not open a picker in a pipe or a non-interactive invocation.

When starting the interactive terminal without an explicitly selected model, setup also opens the model picker after the provider has credentials. If the provider is not connected yet, setup opens provider management first.

During a session, `/model` or `Ctrl+O` opens model selection; `/providers` manages connections and accounts. If the catalog or login fails, see [troubleshooting](/term2/troubleshooting/).

## 3. Start a long run with a goal

Give the session a durable outcome, and use unattended approval when nobody will sit at the terminal:

```bash
term2 --goal "Add a regression test for the invoice rounding bug and make the suite pass" --approval-mode unattended
```

`--goal` stores the outcome on the session. The agent reports progress on it before a turn can end, and the goal survives resume and context rollover. Optional success criteria use `--goal-criteria`. See [durable session goals](/term2/using-term2/sessions/#durable-session-goals).

`--approval-mode unattended` lets the reviewer approve eligible requests and refuses the rest instead of waiting for you. See [unattended mode](/term2/safety/approvals/#unattended-mode).

You can also start interactively without those flags, describe the task, and set the same controls later with `/goal set <outcome>` and `/auto-approve unattended`.

## 4. Check the work

Open the files the assistant cites. Review the diff and the test output. If a durable goal is active, an independent completion check runs before the goal is marked achieved. See [independent completion verification](/term2/safety/approvals/#independent-completion-verification).

## 5. Leave the run going, then come back

In the interactive terminal, `/detach` leaves the session running in the background daemon and exits. Closing the terminal does the same. On the way out, term2 prints the command to rejoin.

```bash
term2 --resume
# or:
term2 --resume last
term2 --resume <session-id>
```

`term2 daemon status` shows whether the daemon still has the session. `term2 daemon stop` asks it to shut down after active work finishes. See [detach and rejoin](/term2/using-term2/sessions/#detach-and-rejoin-a-background-session) and [sessions and resumption](/term2/using-term2/sessions/).

A fork (`term2 --resume <session-id> --fork`) creates a separate conversation; it does not create a git branch or restore file changes.

## Optional: open a web chat from your phone

Term2 Connect is a separate preview path. Run `term2 --server` on your computer, choose remote access, and confirm the matching code. Add your project using the local browser interface. Then scan the account QR code and select **Open** on your phone. See [Term2 Connect (preview)](/term2/remote/connect/) for supported builds and screenshots.
