# Fewer model round trips per task (2026-12-16)

**Status:** measured. In a clean environment term2 already matches pi on requests per
task; the probe gains did not carry to real tasks, and pass rate rose slightly.

The goal was to halve the median requests per task without lowering pass rate. The
starting evidence was term2 2.7.0 vs pi 1.10.0 on the same model: term2 made about one
tool call per response against pi's two, and on repo tasks over 90% of term2's extra
input tokens came from extra turns, because each response resends the whole history.

## Method

- **Probes, not tasks, to find patterns.** Each probe is a small fixture and one
  instruction that a model finishes in 2 to 8 requests. Every family ran every variant,
  2 or 3 times, inside the model-benchmark bwrap sandbox (fresh HOME, only the
  credential of the provider under test).
- **Families:** DeepSeek V4.1 Flash and Muse Ember 1.1 (opencode, chat completions),
  Claude Haiku 5.5 (opencode), GPT-6 Luna (codex), Gemini 4 Hydrogen (gemini).
- **Held-out probes:** a Python fixture in a different domain (a three-hop trace and a
  bug two hops from its test) that no change was tuned on.
- **Repo tasks:** rewound term2 commits with hidden evaluators. Two tasks were used while
  developing; three were kept for the final measurement only.
- Requests come from `run_summary.requests.completed`. A response's tools start after
  its usage event, so per-response grouping shifts the segmentation by one.

## What each family does

| Family | Pattern before the changes |
| --- | --- |
| Haiku | Close to the minimum. Pairs an edit with its check in one response unprompted. |
| Luna | Batches reads widely (3 to 7 files per response). Always edits, then tests, in separate responses. |
| DeepSeek | One call per response at first; after the batching line, about 2.7 calls per repo response. Edits, then tests, separately. |
| Muse | Batches early, then drifts: 1.57 calls per response in the first third of a repo run, 1.00 in the last. Corrupts `search_replace` replacement text with leaked tokens in small probes, which caused repair loops. |
| Hydrogen | Deterministic. Batches reads; follows imports one file per response; edits, then tests, separately. |

Every family except Luna follows an import chain one file per response, and every family
except Hydrogen spends its first response on `ls` when Bare sends no project tree.

On repo tasks, Muse's last third was 103 single verify commands out of 160 responses:
vitest, then typecheck, then a wider vitest, then `prettier --check`, then
`prettier --write`, one per response, with no edit between most of them (87 of its 135
verify-only responses directly followed another).

## What did not work

- **Patch-first editing for every family** (offering `apply_patch` instead of
  `search_replace` to non-GPT models). It removed Muse's corrupted-edit repair loops in
  small probes (5.7 to 4.0 requests), but on held-out edit shapes DeepSeek and Haiku got
  slightly worse, and Muse's repo runs showed 2 to 8 edits per run with no corruption,
  so it does not drive repo turn counts.
- **An "over-fetch along chains" rule** ("a round trip costs more than an unneeded
  read ..."): no measurable change on chain probes for any family.
- **Rule wording without context changes.** Variants of the batching line did not move
  small probes for any family. The edit-and-check line alone did not help either; with
  the project tree it did (below).
- **Suspected cause ruled out: history replay.** Parallel calls from one response are
  replayed as one assistant message with several `tool_calls` on chat completions, so
  the model does not see a one-call-per-turn history of itself.

## What worked on probes

Mean requests per probe, all five families, two runs each (`v4` is the branch before
these two changes, `tc` adds both):

| Probe | v4 | tree only | tree + edit/check line |
| --- | --- | --- | --- |
| Trace through 4 files (tuned) | 4.7 | 3.8 | 3.7 |
| Search across files (tuned) | 3.5 | 2.7 | 2.7 |
| Add a function and pass 4 project checks (tuned) | 4.8 | 4.4 | 4.0 |
| Bug 3 hops from its test (tuned) | 5.9 | 6.2 | 5.6 |
| New file and wiring (tuned) | 4.6 | 4.4 | 4.2 |
| Python trace (held out) | 3.7 | 2.7 | 2.9 |
| Python bug (held out) | 5.4 | 5.2 | 4.5 |

Every checked run passed in every variant.

1. **Bare sends the shallow project tree** that subagent prompts already had. The model
   reads the right files in its first response instead of listing them.
2. **One rule line asks for edits to several files in one response together with the
   command that checks them, and for independent checks in one shell command.** It
   targets the repo-task finishing sequence above.

## Real tasks in a clean environment

Nine tasks, DeepSeek and Muse, two runs each, every workspace with its dependencies
installed: two term2 tasks used while developing, three held-out term2 tasks, and four
held-out Python tasks (two click and two marshmallow bug fixes, rewound to the parent
commit and graded by the fix's own new tests). `base` is `main` before this branch;
`pi` is pi 1.0.4 with no extensions, on the same OpenCode Go endpoint and sandbox.

| Set | base median (mean) | branch median (mean) | pi median (mean) | pass base / branch / pi |
| --- | --- | --- | --- | --- |
| term2, tuned | 43 (44.4) | 45 (48.2) | 43 (47.0) | 6/8, 8/8, 5/8 |
| term2, held out | 37.5 (37.2) | 31 (34.0) | 34 (36.8) | 6/12, 7/12, 5/12 |
| Python, held out | 17 (19.1) | 18.5 (18.9) | 19.5 (20.5) | 14/16, 15/16, 16/16 |
| All | 28.5 (30.8) | 28 (30.5) | 27 (31.8) | 26/36, 30/36, 26/36 |

- There is no harness gap left to close: pi needs as many requests as term2. The
  starting gap (54 vs 33 requests) was not reproduced. The original runs were not
  repeated, so its cause is unconfirmed; this branch's own first waves ran in workspaces
  that lacked a dependency, where term2 spent several turns repairing `node_modules`,
  and an unusable sandbox (fixed on this branch) also cost turns.
- Requests did not fall on real tasks. Most responses there are steps that need the
  previous result: grep, read a region, run a probe script, edit, run a test subset,
  adjust. Batching happens (DeepSeek reads three or four regions per response) but the
  chain stays as long. Reading a file back right after editing it was 4% of Muse's
  responses and 0.4% of DeepSeek's.
- Pass rate rose from 26/36 to 30/36, mostly Muse (12/18 to 16/18). Two runs per cell
  is too few to call that significant.
- Run-to-run spread is large: the same configuration ranged from 32 to 71 requests on
  one task.

## Earlier changes on the same branch

- The batching line ("Issue independent reads, searches and shell calls together in one
  response") raised DeepSeek from about 1.5 to 2.7 calls per repo response.
- `run_code` returns console output when a script returns nothing (see
  [the code-mode field test](../plans/tools/run-code/code-mode-field-test.md)).
- An unusable shell sandbox is detected once at startup and reported, instead of every
  shell call being refused and retried.

## Benchmark traps met

- Rewound workspaces linked to the primary checkout's `node_modules`, which lacked a
  dependency of the old base. Every DeepSeek typecheck "failure" was that missing
  module, and Muse spent about five turns per run on `pnpm install`. Install the base
  commit's dependencies into each workspace before the run.
- Editing a runner script while bash is executing it corrupts the running command (bash
  reads scripts incrementally). Four runs lost their event logs that way.

## Follow-up: grep context lines (2026-12-17, not yet measured)

The real-task chains above often run "grep, then read the region around a match". Two
rival harnesses shortcut that step, by their published tool designs (not measured
here): Claude Code's search tool takes before/after/context line counts, and Codex
CLI models search with `rg` through the shell, where `-C` is one flag away. term2's
`grep` returned match lines only, so seeing the code around a match cost a
`read_file` response.

`grep` now takes `context_lines` (0 to 10). Context lines come back as `path-line-text`
with `--` between groups, as `rg` and `grep -C` print them, and the direct-call line
cap grows with the context (50 lines per unit of match width, up to 300; the
character cap still bounds the result).

This has no request-count evidence yet: the environment that made the change had no
model access. Measure it the way the "Real tasks" table was measured (same nine tasks,
`main` before the change against the branch) before treating it as a win. The other
rival shortcut for the "edit, then check" step is editor diagnostics returned with the
edit result (opencode does this through language servers); the next section takes a
lighter version of it. Bare does not register `grep` (it reaches models only as
`tools.grep` inside `run_code`), so this change matters to other profiles and scripts.

## Follow-up: tool results that answer the next step (2026-12-18, estimated only)

Each change below folds the answer to a step a model usually takes next into the result
it already gets. Rival designs named here are from their published tools, not measured.

- **Edits show what the file now reads.** `search_replace`, `apply_patch` and
  `create_file` append the changed lines with two lines of context (up to 40 lines) and,
  when the edit introduced one, a syntax error: TypeScript and JavaScript through Node's
  type stripper, JSON, and Python through `ast.parse` (local runs only). A file that did
  not parse before the edit is not reported. Claude Code's and pi's edit tools return a
  snippet or diff; opencode returns language-server diagnostics. This targets the
  read-back after an edit (4% of Muse's repo responses) and the corruption repair loop,
  where a test run used to be the first sign of a broken edit.
- **The prompt names the project's checks.** The environment section lists check
  commands from `package.json` scripts (with the package manager from `packageManager`
  or the lockfile), Makefile targets, Python tool config, Cargo and Go. When a workspace
  has no `AGENTS.md`, its `CLAUDE.md` is read instead, as Claude Code users already keep
  one.

- **The prompt says which instruction files exist.** Instruction files are loaded from
  the workspace and each parent directory (nearest three parents, 32 KB each, outermost
  first), as Claude Code, Codex and pi load theirs, and a closing line names every file
  found, or says there are none, and that subdirectories were not checked.

`bench/turns/simulate.mjs` replays a scripted step-at-a-time policy against real builds
through a fake provider, on four fixture tasks shaped like those chains
(`bench/turns/README.md`). Requests, `main` (e119d98) against this branch:

| Task | lean | careful (reads edits back) |
| --- | --- | --- |
| JS import trace, two hops | 6 → 6 | 7 → 6 |
| Python import trace, two hops | 6 → 6 | 7 → 6 |
| Broken first edit | 7 → 5 | 8 → 5 |
| Unnamed project checks | 5 → 4 | 6 → 4 |
| Total | 24 → 21 | 28 → 21 |

Every run passed its tests on both builds. The policy was written to act on exactly
these changes, so this says what each saving is worth when a model uses it, not that
real models do. The four tasks are the "targeted" set; `bench/turns/heldout.mjs` adds a
held-out set of ordinary chores (rename a symbol, fix code behind a failing test, add a
small feature with a test, sync a README with a CLI's options) written without these
changes in mind, measured live only.

### Live run on one model (2026-12-18)

`run.mjs` on the owner's machine, gpt-6-luna for both harnesses (term2 through its
opencode provider, pi through openai-codex), 2 runs per task, targeted set only, all 24
runs passed. Median requests per task: `main` 8.0, this branch (with the
imported-definitions read since removed) 7.5, pi 5.9. Two runs per cell is within the
spread seen earlier, so this is no evidence either way for the branch.

`trace.mjs` on those runs (term2's are `main`'s; the branch's were overwritten when both
builds wrote one folder, since fixed) showed where term2 spent the extra requests:

- **Looking for instruction files.** In five of eight runs term2's first requests were
  `rg --files -g AGENTS.md`, `find .. -name AGENTS.md` and shell loops over candidate
  paths, in fixtures that had none. The prompt never said none existed. Addressed by the
  instruction-files line above.
- **Reading a skill and its references.** Both harnesses read the user's own
  engineering skill when the task matched its description (term2 in four runs, pi in
  one). The skill catalog's wording matches pi's, and following a user's skill is the
  user's choice, so the harness is left as it is.
- **Probing after the tests pass.** `main` re-ran reproductions and re-read files after
  a passing test run; pi mostly stopped. Edit results now show the changed lines, which
  covers the read-back; a rule telling the model to stop once checks pass was considered
  and not added, as it would trade verification for a count.

### Second live run (2026-12-18)

Same model and setup, 5 runs per task, both sets, 119 of 120 runs passed. Median requests
per task, targeted set: `main` 7.75, this branch 7.75, pi 6.0; held-out set: `main` 7.25,
this branch 7.15, pi 7.5. The branch and `main` are within noise of each other on both
sets, and pi's lead on the targeted set does not carry to the held-out one. The fixture
tasks finish in 5 to 11 requests, too few for a harness difference to show, which led to
the real-issue set below.

### Keeping the harness neutral

The owner's rule for this work is to keep only changes that would help any task on any
model, not the benchmark tasks, one scenario or one model's habits. Reviewed against it:

- Kept: the check commands from the project's manifests, the `CLAUDE.md` fallback,
  instruction files from parent directories, and the instruction-files line. Each returns
  facts the model would otherwise fetch with a call.
- Dropped after the second live run (2026-12-18): grep context lines and edit results with
  changed lines and new syntax errors. Both are neutral, but neither moved a live number,
  and they added code and result text to every search and edit. They remain in this
  branch's history.
- Dropped: appending imported definitions to code reads. It added text to every code
  read for the import-chain tasks written to show it off, and its live gain was within
  noise.
- Not added: rules aimed at what one model did in the traces (stop after checks pass,
  skip skill references).

Integration and e2e suites failed the same 112 tests on `main` and on this branch in the
environment that made the change (no shell sandbox, no external agent CLIs, root user);
none is new.

## Real-issue set (2026-12-18, not yet run)

`bench/turns/real.mjs` adds six already-fixed issues from public repositories outside this
project: nodeca/js-yaml #817, sindresorhus/ky #888, handlebars-lang/handlebars.js #2149
(with #1741), python-poetry/tomlkit #714, pallets/click #3362 and PyCQA/isort #1922. They
were picked by a rule written down before any harness ran them: in repositories that set up
with plain npm or pip, the newest 2026 bug-fix commit that names the issue it
closes, changes two or more non-test source files (at most 300 lines) and adds tests; one
per repository. Candidates that needed another package manager (zod) or whose install pulls
GitHub tarballs (marked) were skipped before looking at their fixes' effect on any harness.

Each run starts from the commit before the fix, exported with no git history so the fix is
not in the log, with the issue's title and body as the prompt. The grade copies in the test
files from the real fix and runs the project's tests (the whole suite where it sets up
cleanly; ky and isort run the test files that cover the fix, because their full suites need
browsers or extra formatters). `real.mjs --check` confirmed on this branch that every grade
fails on the base commit and passes with the real fix applied. Git submodules are filled
from their own repositories, because two of the suites read fixtures from them.

### Scoring by solves (2026-12-18)

On the real-issue set, term2 solved 4 of 12 runs on both builds (22.5 and 24.3 requests per
run) and pi 2 of 12 (15.0 per run). pi used fewer requests per run by stopping early; per
solved issue term2 spent about 68 requests and pi about 90. Requests per run rewards
giving up, so `run.mjs` now reports pass rate first, then requests and input tokens per
solved task (everything the harness spent in the set, failed runs included, divided by
its solves), with median requests per run last. `score.mjs` prints the same table for
saved result folders, and `explain.mjs` summarizes how each saved run ended (stop reason,
files edited, test runs, final message) to sort failures by cause without a model call.

### Grading only what each issue asks (2026-12-18)

Before reading any run's transcript, the real fixes' tests were compared with the issue
texts. Two tasks are graded on things their issues never ask for: click #3362 asks that
hyphenated option names stay whole, and its fix's tests also require that long words are
never cut, that wide indents do not loop, and that `write_text` and `write_dl` keep words
whole; isort #1922 asks that headings respect `comment_prefix`, and its fix's tests call a
new helper, `settings.format_section_comment`, that the issue does not name. ky #888 and
handlebars #2149 have smaller gaps (ky's tests for another realm and a superclass tag
getter, handlebars's rendering of an explicit null). No harness solved click, isort, ky or
handlebars. A one-line `break_on_hyphens=False` fix for click passes everything except the
tests for unasked behaviour.

So `real.mjs` now grades each run twice: the full grade as before, and an issue-only grade
that runs the same suite without the fix's tests for unasked behaviour (`issueGrade`).
`--check` confirmed both fail on every base commit and pass with every real fix. Round 3
kept no run's changes, so its runs cannot be regraded; `run.mjs` now saves each run's diff
and grade output, and `real.mjs --regrade` grades saved diffs again without a model.


### Round-3 transcripts (2026-12-19)

`explain.mjs` on the first launch of round 3 (term2 `main` and the branch on js-yaml, ky and
handlebars, 9 runs; pi on all six tasks). Every term2 run ended normally with a confident
fix and its own new tests passing; none timed out, gave up or left a broken edit. ky's runs
all added the `isRequestInstance` helper the issue proposes, and handlebars's passed their
own strict-plus-compat tests, so these failures look like the real fixes' tests checking
more than the issues ask, not harness faults. That stays unconfirmed: round 3 kept no diffs
to regrade.

Where term2's requests went, in those 9 runs (218 requests):

- 33 requests (15%) made no tool call. Some are the final answer, but most come in runs of
  two or three, mid-task or at the very end, which a normal turn does not do: a turn ends
  at the first response without tool calls. Retried failed attempts are the likely cause;
  `explain.mjs` now prints each request's outcome, text and retry so the next read can tell.
- 26 requests (12%) read the user's engineering skill and its references, at the start and
  again for a bug retro at the end. That follows the user's own skill, as pi does with the
  same skills, so the harness is left as it is.

pi failed js-yaml (a test it broke and did not fix) and stopped tomlkit at a partial fix it
reported as partial; its click, isort, ky and handlebars runs ended with their own tests
passing, like term2's.

### All round-3 runs (2026-12-19)

The second read covered all 25 term2 runs and pi's 12. It settles the requests without a
tool call: every one that was not the final answer was a failed attempt, retried after
`upstream: Connection error.` That is 51 of 637 attempts (8%), in clusters of up to four.
With `agent.retryAttempts` at its default of 2, term2 waits about 0.5, 1 and 2 seconds
between tries, so a drop longer than a few seconds ends the run: tomlkit on the branch,
run 1, finished its fix and then failed four times in a row, leaving no final answer. pi's
output does not record failed attempts, so whether its route to the model dropped as
often is unknown.

term2 spent about 700,000 input tokens per run on the real set (16 runs of the second
launch), about 29,000 per request, or about 2.8 million per solved issue. How much of that
the provider served from its prompt cache is not in these logs; `run.mjs` now records
cached and output tokens for term2 and pi, and `score.mjs` shows the cached share.

### Retrying dropped connections longer (2026-12-19)

`agent.retryAttempts` now defaults to 6 instead of 2. Retries back off from half a second,
doubling each time, so term2 now keeps trying for about 30 seconds before it gives up on a
request, instead of about 3. Only retryable failures are affected; authentication and
invalid-request errors still stop at once, and a setting the user chose still wins. A
temporary loopback check (a provider that drops the connection for the first few requests)
against the built CLI with default settings: `main` gave up after 3 requests in 3.3 s with
4 drops; this branch recovered after 4 drops (5 requests, 9.1 s) and, with 7 drops, gave up
after 7 requests in 34.6 s with the same `Connection error.` the live runs showed.

### Where the drops and the tokens come from (2026-12-19, from code and saved logs)

- **Not WebSocket.** term2 defaults to WebSocket only for the OpenAI and Codex providers; the
  OpenCode provider used in these runs sends GPT models over plain HTTP through the OpenAI
  SDK (`opencode-model-provider.ts`). The drops came in bursts that also failed the retries
  0.5, 1 and 2 seconds later, which a stale reused socket would not do (the retry opens a
  fresh one), so they look like real outages of a few seconds on that route. Retrying longer
  is the fix; nothing in the transport needed changing.
- **The error now says why.** The SDK wraps whatever its fetch throws in `Connection error.`,
  and that was the whole message in all 51 drops. `describeError` now names the first
  specific cause under it (for a closed socket: `Connection error.: other side closed`), so
  the next logs can tell a reset from a refusal or a timeout.
- **The fixed part of a request is small.** Measured locally against a loopback provider in
  each task's workspace: the system prompt is 2.5 to 4.6 KB and the tool definitions 11.3 KB,
  about 4,000 tokens, before the user's own skills catalog and global instructions. So most of
  the roughly 29,000 input tokens per request is conversation history.
- **Big files are read in pieces.** A read returns at most 20 KB, about 580 lines of Python,
  while the description invites whole files under 1,000 lines. 107 of term2's 360 file reads
  (30%) were of a file it had already read in that run, mostly the files over the cap
  (tomlkit's `items.py`, 80 KB, up to 10 reads in one run; handlebars's compiler, 32 KB;
  ky's `Ky.ts`, 54 KB). Whether those pieces or test output fill most of the history is not
  in the logs read so far; `explain.mjs --tokens` reports tool output bytes by tool and the
  input of the first and last request from the saved outputs.

### Token breakdown of round 3 (2026-12-19)

`explain.mjs --tokens` on the saved round-3 outputs (25 term2 runs, 12 pi runs):

| Per run, average | term2 | pi |
| --- | --- | --- |
| Requests | 24.4 | 15.0 |
| Input tokens | 694,000 (90–96% cached) | 234,000 (83–95% cached) |
| First request | 5,900 | 5,200 |
| Last request | 45,700 | 21,100 |
| Output tokens | 9,600 (394 per request) | 1,900 (126 per request) |
| Tool output put into history | 115 KB | 60 KB |
| Reported cost | $0.017 | $0.005 |
| Wall time | 416 s | 96 s |

- **Caching works** for both, so stable prefixes are not the problem.
- **The fixed part is the same size**: the first request is about 6,000 tokens for term2 and
  5,000 for pi.
- **Output is the biggest gap.** term2 writes five times the output per run and three times
  per request. Output costs several times input, so this is likely the largest share of the
  difference. Output includes reasoning; term2 sends no reasoning effort by default (the
  provider's own default applies), and how pi was set on term2-dev is not in these logs.
  Until both run at the same effort, the cost comparison is not like for like.
  `explain.mjs --tokens` now reports term2's reasoning tokens and whether pi's replies carried
  thinking.
- **History grows twice as fast**: term2 makes about 1.6 times the requests and puts about
  twice the tool output into history, half from shell commands (mostly test runs) and half
  from file reads.

### Reasoning tokens in round 3 (2026-12-19)

`bench/turns/round3-reasoning.txt` is the same read with reasoning counted:

- **Reasoning is most of term2's output**: 6,000 of 9,600 output tokens per run (62%), about
  250 per request. Its visible output, about 150 per request, is close to pi's whole output,
  126 per request, and pi's output count includes its reasoning (pi-ai reads the provider's
  `output_tokens`). So the output gap is reasoning, not longer replies or tool calls.
- **pi reasoned on 72 of its 180 replies** (none on either ky run). pi 0.73's default thinking
  level is `medium`, sent as `reasoning.effort` with a reasoning summary; whether term2-dev's pi
  settings override it is not in the logs. term2 sends no effort by default, so the provider's
  default applies.
- **The two did not run through the same provider**: term2 through OpenCode, pi through
  openai-codex. A provider can apply its own default effort and its own prices, so neither the
  reasoning counts nor the reported dollars compare like for like.

The neutral response is in the benchmark, not the harness: `run.mjs --effort <level>` now
passes the same effort to every harness (`--reasoning` for term2, `--thinking` for pi,
`model_reasoning_effort` for codex) and records it in `results.json`, and term2 rows record
reasoning tokens. A cost comparison should pin the effort and use the same provider for every
harness. Lowering term2's default effort to win this benchmark would trade solve rate for
price on one model and is not proposed.
