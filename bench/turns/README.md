# Turn counts per task

Two tools share the same four fixture tasks (`tasks.mjs`), each with its own tests as the
grader:

| Task | Chain it exercises |
| --- | --- |
| `js-import-trace` | A wrong total whose cause is two imports away (report → format → money). |
| `py-import-trace` | The same trace in a Python package with relative imports. |
| `syntax-slip` | The first edit breaks the file's syntax, as a model that leaks or truncates edit text does. |
| `project-checks` | "Run the project's checks" in a repository whose checks the prompt does not name. |

## Live run (real models, your logins)

```bash
pnpm build && node bench/turns/run.mjs --harness term2,claude,codex,gemini,opencode,pi --runs 3
```

It runs each CLI already installed and signed in on the machine; it signs in to nothing and
skips nothing on your behalf, so a harness that is not installed shows as `FAIL` with `?`
requests. `--model <id>` passes one model to every harness that takes a model flag. To run a
build other than the installed `term2`, override its command:

```bash
node bench/turns/run.mjs --harness term2 --cmd term2='node dist/cli.js --json --approval-mode always {prompt}'
```

Request counts come from each CLI's own machine output: term2's `run_summary.requests.completed`
and Claude Code's `num_turns` follow documented formats. The codex, gemini, opencode and pi
parsers are best effort and were not run here (no model access); check a saved raw output in
`bench/turns/results/<time>/` before trusting their numbers, and fix the parser in `run.mjs`
if it reads `?`.

For a fair comparison, run every harness on the same model and keep the runs per cell at 3
or more: one task ranged from 32 to 71 requests between identical runs in the 2026-12-16
study.

## Offline estimate (no model)

```bash
node bench/turns/simulate.mjs --cli <base build>/dist/cli.js --cli dist/cli.js
```

A local fake provider replays a scripted policy: it reads the tool results term2 sends and
takes the next step a step-at-a-time model would take, following an import one file per
response, reading an edited file back (the `careful` profile only) unless the edit result
already shows the new text, testing after an edit, and looking up the check commands when it
does not know them. The same policy runs against every build, so a difference comes only from
what the build's tools return. It measures how many requests a saving is worth when the model
acts on the extra information, not whether real models do.

## What each request did

```bash
node bench/turns/trace.mjs bench/turns/results/<time>
```

Prints one line per request with the tool calls the model made in it, for term2 and pi runs,
so a gap in request counts can be traced to the step that cost it.
