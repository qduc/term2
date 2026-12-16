# Fewer model round trips per task (2026-12-16)

**Status:** probes done; repo-task measurement in progress.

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

## What worked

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
