---
name: writing-docs
description: How to write documentation in this repo so it stays true as the code moves — scoping claims to what they are actually true of, recording why over what, and the conventions for plan status headers and code citations. Use when adding or editing AGENTS.md, CONTEXT.md, a skill, a contract doc, or a plan's status header, and when a code change makes an existing doc wrong.
---

# Writing Docs

Agents read repo docs as authoritative before touching code; a false claim gets acted on. `scripts/check-rules.mjs` (`agent-docs-integrity`) mechanically enforces valid relative links, valid backticked repo paths, and no drifting `~line` anchors across `AGENTS.md`, `CONTEXT.md`, and `.agents/skills/`. This skill covers the judgment rules a static check cannot enforce.

## Non-mechanical rules

1. **Scope every claim to what you actually verified.** The dominant doc defect in this repo is stating a single-implementation fact as a system-wide invariant (e.g., "`breakChaining()` permanently switches to full history" is true of `ProviderContinuity`, while Codex keeps a separate response-id map and re-arms; `chat_completions` has `choices`, `responses` has `output[]`). Treat absolutes (`always`, `never`, `only`, `all`, `permanently`) as a trigger to name the exact component or lane.
2. **Record *why*, especially rejected approaches.** Code states *what*; docs preserve rationale (e.g., why a warmup or timeout was rejected). Keep the rationale attached when editing a claim.
3. **Cite greppable symbols, not line numbers.** Prefer `#rememberCodexResponseId()` in `codex-responses-model.ts` over a line number; if a symbol is renamed, grep fails loudly.
4. **Plan status headers: a merge commit SHA or nothing.** Never cite a branch or worktree ("done in `foo` worktree") — it becomes unverifiable once deleted.
5. **Run every documented command or `jq` recipe.** A `jq` query against a missing path exits 0 with `null` and looks like an absent field. State which payload shape a recipe assumes and how to check it first.
6. **Prefer specific, falsifiable claims.** Vague prose ("handles continuity appropriately") hides rot; concrete claims fail loudly when code moves.
7. **Update docs in the same change when code invalidates them.** Search `AGENTS.md`, `CONTEXT.md`, `.agents/skills/`, and `docs/contracts/` for affected symbols, make the smallest truth-restoring edit, and never invent a confident rewrite for a claim you did not verify.
