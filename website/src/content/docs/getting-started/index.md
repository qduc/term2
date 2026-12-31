---
title: Overview
description: How term2 sessions use tools, project instructions, and skills.
---

term2 reads files, edits code, and runs commands in a local or SSH workspace.
Follow [installation](/term2/getting-started/installation/) and the
[first-run guide](/term2/getting-started/first-run/) to connect a provider and
send your first prompt.

## How a session works

Start term2 in the directory you want to work on. Select a model and describe
the task. By default, interactive shell commands require approval and run in a
sandbox. Edits within the local workspace can apply without a prompt. Review the
diff before committing changes.

Use [`term2 --resume`](/term2/using-term2/sessions/) to reopen a saved
conversation. For a remote project, [connect over SSH](/term2/remote/ssh/).
Run [`term2 --web`](/term2/remote/web-gateway/) to start the local browser interface
and its private gateway together. To use a web chat from your phone, [set up Term2 Connect](/term2/remote/connect/).

## Personal Assistant

Run `term2 assistant` to continue a conversation in a private workspace rather than the current project. Use `term2 assistant --web` for the same Assistant in a local browser on port 3001. For a single request, run `term2 assistant --prompt "What needs my attention?"`.

Run `term2 assistant --help` for project and model commands, or [compare launch options](/term2/reference/cli-flags/).

## Project instructions and skills

term2 reads `AGENTS.md` from the session's working directory and `~/.agents/AGENTS.md` as global instructions. It does not read `CLAUDE.md` or parent directories. It also looks for skills in `.term2/skills`, `.agents/skills`, and `.claude/skills` in project and user scope. A skill is a directory containing a `SKILL.md` file.

Changes to those `AGENTS.md` files and to the skills catalog are picked up with your next message, without restarting the session. SSH sessions that override project instructions keep the text they started with.

## Release or main?

This site tracks `main`. Check `term2 --version` for your installation and `npm view @qduc/term2 version` for the latest published release. See [what's new](/term2/getting-started/whats-new/) before relying on newer features.
