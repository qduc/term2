---
name: verify-change
description: Plan and run verification for a behavior change or regression fix, including independent review of high-risk changes. Use before claiming a feature works.
---

# Verify a change

1. Write down the observable result and one thing that must stay unchanged.
   Pick the cheapest check that would fail if each claim were wrong.
   For a fix, reproduce the symptom before editing when feasible.
2. Use fresh fixtures and temporary settings. Isolate files, ports and caches.
   Wait for a readiness signal with a timeout. Clean up processes and fixtures
   on failure too. Avoid real user data, paid services and production writes.
3. Exercise the changed boundary. Confirm test discovery and inspect the
   actual output. Add durable coverage for important guarantees.
   For a recurring manual check, introduce a plausible regression in a
   disposable copy. Run both the manual check and the regular suite. If
   only the manual check catches it, add the smallest stable case to the
   suite when cheap enough to run routinely.

| Change | Useful evidence | Common blind spot |
| --- | --- | --- |
| Command or API | Run the built entry point with valid and rejected input. Check output, status and side effects. | Source-only tests miss packaging errors. |
| UI | [Inspect the running UI](../ui-craft/SKILL.md) at first use and on return. Try the action, cancellation and retry. Verify focus and saved state. Keep the final renders. | A screenshot misses broken interactions. Browser checks miss native integration. |
| Persistence | Load an older fixture, interrupt a write, reopen and compare data. | A successful save can still lose prior state. |
| Refactor | [Compare builds](../../../docs/hardening.md) on identical cases, including defaults and errors. | Both builds can share the same defect. |
| Reusable procedure | Run the documented command on another case from a clean copy. | A script in `.handoff/` disappears on clone. |
| Verification rule | In a disposable copy, break the behavior and check the diagnostic. Restore and rerun. Try another valid solution if the rule could exclude it. | A test can mistake a layout choice for a requirement. |

4. Run `make check` after the last relevant edit. For failures, capture the
   smallest reproducer. Compare the same command and environment on the base
   before calling a failure pre-existing. Record flaky results honestly.
5. For irreversible, high-impact or cross-cutting changes, seek an independent
   check from the acceptance criteria when available. Give the reviewer the
   revision, constraints and fixture, leaving them free to choose the probe.
   Keep acceptance probes outside the patch. Report missing independent coverage.
6. Report requested behavior, regressions and rule compliance separately.
   Include the revision or dirty state, commands, skipped checks and risk.
   If work pauses, leave the next action and reproduction steps in `.handoff/`.
