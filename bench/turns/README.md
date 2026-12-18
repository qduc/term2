# Turn counts per task

Three task sets, each task graded by its own tests or checks.

The targeted set (`tasks.mjs`) was written to exercise particular harness changes; the
offline simulator runs only these:

| Task | Chain it exercises |
| --- | --- |
| `js-import-trace` | A wrong total whose cause is two imports away (report → format → money). |
| `py-import-trace` | The same trace in a Python package with relative imports. |
| `syntax-slip` | The first edit breaks the file's syntax, as a model that leaks or truncates edit text does. |
| `project-checks` | "Run the project's checks" in a repository whose checks the prompt does not name. |

The held-out set (`heldout.mjs`) holds ordinary chores written without any change in
mind: `rename-symbol`, `failing-test`, `py-feature` and `docs-sync`. A gain that shows on
the targeted set but not here is fitting the benchmark, not improving the harness.

The real set (`real.mjs`) holds already-fixed GitHub issues from outside repositories, set
up SWE-bench style: the workspace is the commit before the fix (exported with no git
history), the prompt is the issue's own title and body, and the grade runs the tests that
came with the real fix. Tasks were picked by a rule fixed before any harness ran them (the
newest linked-issue bug fix per repository that changes two or more source files and adds
tests):

| Task | Repository | Language | Real fix |
| --- | --- | --- | --- |
| `js-yaml-817` | nodeca/js-yaml | TypeScript | 10 source files |
| `ky-888` | sindresorhus/ky | TypeScript | 3 source files |
| `handlebars-2149` | handlebars-lang/handlebars.js | JavaScript | 2 source files, two issues |
| `tomlkit-714` | python-poetry/tomlkit | Python | 3 source files |
| `click-3362` | pallets/click | Python | 2 source files |
| `isort-1922` | PyCQA/isort | Python | 2 source files |

It needs git, npm, `python3` with `venv` and network. The first run of a task clones the
repository, reads the issue from the GitHub API (set `GITHUB_TOKEN` or sign in to `gh` if
unauthenticated requests are refused) and installs dependencies, all cached under
`bench/turns/.cache/real/`. Check the setup before spending model runs:

```bash
node bench/turns/real.mjs --check   # both grades must fail on the base and pass with the real fix
```

Each run gets two grades. The full grade needs every test from the real fix, but some of
those check behaviour or names the issue never asks for: click's fix also changes how long
words wrap, and isort's tests call a helper the issue does not name. A one-line fix of
exactly what click's issue asks passes the issue-only grade and fails the full one. The
issue-only grade runs the same suite without the fix's tests for unasked behaviour, so a
fix that breaks something still fails. Each run's changes are saved as a `.diff` beside its
output, with the grade's output in `.grade.log`, so runs can be regraded without a model:

```bash
node bench/turns/real.mjs --regrade bench/turns/results/<dir>
```

## Live run (real models, your logins)

```bash
pnpm build && node bench/turns/run.mjs --harness term2,claude,codex,gemini,opencode,pi --runs 3
```

`--set` takes a comma list of `targeted`, `heldout` and `real`, or `all` (default
`targeted,heldout`), and the summary reports each set apart. A real-set run takes minutes, so
its timeout is 30 minutes instead of 15. Each invocation writes to its own `bench/turns/results/<time>-<label>-<pid>/`, so two
builds can run at once; `--label` names the folder and the raw output files (default: the
harness names).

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
`bench/turns/results/<time>-<label>-<pid>/` before trusting their numbers, and fix the parser in `run.mjs`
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

## Scoring

The table at the end of a live run leads with pass rate, then requests and input tokens per
solved task: everything a harness spent in the set, failed runs included, divided by the
runs it passed. Median requests per run comes last, because a harness that quits early
looks cheap per run and expensive per solve. To score saved folders together (one per
build, say):

```bash
node bench/turns/score.mjs bench/turns/results/<dir> [more dirs...]
```

## How each run ended

```bash
node bench/turns/explain.mjs bench/turns/results/<dir> [--failed] [--calls]
```

Prints, per run, how the harness stopped (completed, error, budget or context pause,
timeout), the files it edited, each test-like command with its output's summary lines, and
the end of its final message, for term2 and pi runs. Use it to sort failures by cause.

## What each request did

```bash
node bench/turns/trace.mjs bench/turns/results/<time>-<label>-<pid>
```

Prints one line per request with the tool calls the model made in it, for term2 and pi runs,
so a gap in request counts can be traced to the step that cost it.
