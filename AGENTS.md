# Project Context

## Purpose and architecture

Term2 is a terminal AI assistant built with React (Ink), TypeScript, Node.js,
and an application-owned agent runtime. It supports interactive conversations,
non-interactive runs, shell execution, file changes, and approval prompts.

Application code lives under `src/`, one folder per layer; tests live under
`tests/`, laid out by the same layer names. `docs/architecture/layers.md` gives
the layer table, the import rules and how a message travels. The important entry
points are:

- `src/app/cli.ts` parses the command line and starts the TUI, a
  headless run, ACP or the server; `pnpm build` emits it to
  `dist/src/app/cli.js`, which the `term2` bin (`dist/cli.js`) imports.
- `src/app/application.ts` wires the layers together; `src/session/`
  owns a conversation's append-only log and Term2 host policy;
  `@qduc/agent-core` runs the turn. It graduated to
  [qduc/agent-runtime](https://github.com/qduc/agent-runtime) (`packages/core/`) and is
  consumed here as an exact-pinned npm prerelease: change it there, publish a
  release, then update the pin in `package.json` and `pnpm-lock.yaml`. The event
  contracts, `@qduc/agent-wire` (`packages/wire/`), follow the same route; see
  `docs/reference/release-agent-wire.md`. `src/engine/` contains only compatibility contracts and
  history/continuity helpers.
- `src/session/prompts/prompt-constructor.ts` assembles the main prompt from the
  Bare profile's `bare.md`; subagent prompts come from `src/session/prompts/subagents/`
  via `src/delegation/subagents/role-loader.ts`. Prompts and tool descriptions are
  product behavior.

## Current constraints and trade-offs

The [evidence-driven development experiment](docs/experiments/evidence-driven-development/README.md)
is active. Its repository-specific verification policy takes precedence over
conflicting testing guidance: permanent unit tests are prohibited; integration,
e2e, provider black-box tests, and existing static guards remain. Temporary tests
are allowed. The user-authorized [generated verification pilot](docs/experiments/generated-verification/README.md)
permits persistent bounded generated properties, not restored example-based unit tests.
High-risk changes require an independent verifier. Routine task, defect, and
successful-test accounting was retired at the user's direction; keep concrete
failure lessons and debugging evidence in the relevant existing docs instead.
The experiment README contains the testing policy and decision criteria; historical unit-test
references point to tag `unit-suite-baseline`.

**Delivery is tiered by risk, and the owner can overrule any of it.** The owner's
word in the conversation beats every rule in this section (use a PR when told to,
skip one when told to, merge or push when told to). Absent such an instruction:

- **Small, low-risk changes** (docs, skills, comments, typo-level fixes, no runtime,
  provider, prompt or test-harness behaviour): work in a branch/worktree, run the
  relevant local gates, and fast-forward `main` locally. No PR. Pushing `main`
  still waits for the owner's approval.
- **Everything else** (runtime, providers, prompts, multi-slice or iterative work,
  anything another agent depends on): use the PR flow below.
- When unsure which tier applies, use the PR flow.

**GitHub-first workflow (PR tier):** Work in isolated branches/worktrees and deliver changes
through PRs. Outside the small-change tier, do not merge locally into `main` or push directly to it. Commit
completed work on the branch without waiting for the user to ask, **but wait for
the user's explicit go-ahead before creating a PR** (whether draft or non-draft):
non-draft PRs from this repository get GitHub auto-merge
(`.github/workflows/auto-merge.yml`) and squash-merge once required checks pass,
so opening PRs autonomously—especially across multi-slice or iterative work—lands
unreviewed bursts onto `main`. Once the user gives the go-ahead to open a PR,
open it non-draft and let auto-merge land it (don't hold it as a draft unless the
user asks for that). The agent that opens a PR owns it until it merges: watch its
CI checks and auto-merge state, and fix failures the PR introduced (pushing to the
same branch) until the checks pass or a failure is shown to be pre-existing on
`main`. Do not merge a PR by hand or bypass checks unless explicitly asked.
Preserve the shared checkout and other agents’ work.

## Parallel work isolation

- Create a branch and worktree under `.worktrees/` from the intended remote base;
  sibling directories are outside the shell sandbox's write scope.
- Run `pnpm install` in each worktree; symlinking `node_modules` broke command
  resolution. Finish builds before built-CLI tests or verifier runs: builds
  replace `dist/`. Avoid rebuilding while those readers run.
- Never switch branches in the primary checkout or stash other agents' edits.
  Coordinate around their work. Put task reports and evidence in `.handoff/`
  or the relevant experiment folder, not the allowlisted repository root.

## Shell safety for agents

- Never include destructive commands or overwriting redirections in ad-hoc
  probes. Pipes, `&&`, `2>/dev/null`, and command substitution are fine when
  the payload is safe.
- For command parsing or safety classification, keep dangerous examples as data
  in quoted fixture files and run the test harness, not inline shell commands.
- Before a command could modify or delete files outside the intended edit set,
  use read-only inspection or ask for approval.
- CLI approval fixtures must isolate the child's `TMPDIR`/`TEMP`/`TMP` from
  ordinary workspace and outside-file targets: inherited scratch paths can
  change approval classification. Intentional scratch tests target that root.


UI components use `useTheme()` for colours and `useSkin()` for layout. Skins live
under `src/clients/tui/presentation/skins/<name>/`; component colour literals bypass this boundary.
The web UI (`web-client/`) follows the owner's design intent in the `web-ui-design` skill;
read it before designing or restyling a web screen.

## Evidence and institutional knowledge

Every large module must have a maintained public-interface document throughout
its life; update it as the interface evolves.

When a repository gate fails, read the reason it prints before changing code: fix
the violation, or record a deviation with a reason a reviewer can judge, as
[When a gate fails](docs/architecture/layers.md#when-a-gate-fails) describes.
Changing code only to satisfy the gate's number is not a fix.

When verification fails, consult the recurring failure notes in the `testing`
skill and relevant area docs. Historical matches are leads, not proof that a
failure is pre-existing: compare the signature and environment, inspect intervening
fixes, and reproduce on the base when necessary. Report the tested revision (label
dirty snapshots), command, meaningful failures and verification limits in the task
handoff. Retain a note in existing docs when it explains a cause, failed approach,
recovery or recurring debugging trap; do not recreate routine result ledgers.

Repository docs provide orientation and rationale; the relevant implementation
establishes current behavior. Consult relevant area documents before making changes. The repository's
`verification` and `testing` skills describe evidence standards, risk levels,
and available test tiers for the experiment.
