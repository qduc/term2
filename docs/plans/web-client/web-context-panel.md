# Web context panel

Status: in progress. Written against `c2de96da2` (v2.5.0).

## Resume here

Implemented on `feat/web-context-panel`; waiting for the owner to approve the
screenshots before a PR is opened. Differences from the plan below:

- The selection travels in `surfaceOptions`, which covers both build paths.
- A started chat gets `assistantInstructions` and `systemPrompt` from the
  configuration read; there is no new route.
- A preset name is kept even when its choices equal the default prompt.
- Handoff and reset successors record the chat's tool switches in their own log
  (`successor` in `src/app/application.ts`); without that a reopen turned them
  back on, already so before this branch.
- Changing a draft's context after a failed first send creates a new chat. The
  chat that send created stays in the list, empty.
- An imported preset is not an exact replay: the Skills switch also removes the
  skill search tool, and surrounding blank space in the text is trimmed. Exact
  replay would need a second panel mode for presets that are days old.
- Not changed: picking another folder for a draft resets its context to Default.
- Handoff or reset of a chat that has tool switches fails if the chat's provider
  was removed, and leaves an empty chat: recording the switches validates the
  model. Failing is preferred to bringing switched-off tools back on reopen.
  Switching the chat's model first works.
- A draft stores a preset's tool switches as differences from Settings. Changing
  Settings after picking one can leave the pill naming a preset that no longer
  matches.

## Goal

One panel on a web chat that controls what the model gets as context: the
instructions, the blocks Term2 adds around them, and the tools. A chat shows
which preset it uses. Ships as one PR.

## Why

The #638 editor is prefilled with the whole assembled prompt, and saving stores
it as literal text. Observed against a mock provider on `c2de96da2`:

- An edited chat kept sending the old `AGENTS.md` after the file changed.
- A Freehand chat's system prompt held only its own text: no `AGENTS.md`, skills
  catalog or working folder.

From reading the code, not run:

- Changing only a checkbox also stores the whole snapshot as custom text.
- A preset stores the snapshot, so it carries one folder's path and `AGENTS.md`
  into another.
- A started chat does not show which instructions it uses.

## Decisions

1. The editor holds only the intro paragraph and the style rules from `bare.md`.
   Term2 builds everything else each time it builds the prompt.
2. Freehand is a built-in preset; the server applies its explicit choices, not
   its label.
3. Tools live in the same panel. Skills and Memory have one switch each (their
   existing tool toggle), which also removes their prompt text.
4. Model and approval mode stay under the composer.
5. No MCP row: `launch-serve.ts` passes `mcp: undefined`, so web chats have no
   MCP tools to switch.

## Data model

`AssistantInstructions` in `src/shared/contracts/assistant-instructions.ts` gains
one kind:

```ts
{
  kind: 'composed';
  text?: string;       // absent = Term2's current default intro and style rules
  blocks?: { environment?: boolean; projectInstructions?: boolean; guidance?: boolean };
  features?: { goals?: boolean; rollover?: boolean; runCode?: boolean };
  statusLine?: boolean;
  presetName?: string; // label only
}
```

- Absent flags mean on, except `statusLine`.
- A selection equal to the default is stored as `inherited`.
- `custom` (the #638 shape) is still read and sent literally. The web client stops
  writing it. A new kind is used so that old records never gain blocks twice.
- Tool toggles stay in session configuration, unchanged.

## What each block holds

| Block | Content |
| --- | --- |
| Your instructions | intro paragraph, style rules |
| Tool guidance | `<tools>` list, tool rules, model-specific follow-through |
| Environment | OS, shell, working folder, date, sandbox and read-only notes |
| Project instructions | global and workspace `AGENTS.md` |
| Skills (tool toggle) | skills catalog |
| Status line | the per-request notice and the sentence explaining it |

The unattended and Discord fragments are added whenever they apply today.

**Invariant:** `inherited`, and `composed` with no text and every block on,
produce a system prompt byte-identical to today's `inherited` prompt.

## Work, in commit order

1. **Contract and composition.** Pass the selection into the surface build
   (`createToolSurface`, `buildPromptSpec`, the assembly in `app/agent.ts`) and
   omit or replace blocks there, not by editing the finished string.
   `planDirectInstructions` treats `composed` like `inherited` plus the goals
   switch. Move the status-line sentence out of `FREEHAND_PROMPT`.
2. **Every rebuild path.** `application-runtime.ts` and `config-runtime.ts` both
   call `createToolSurface`; the second does not receive the selection today, so a
   model switch would restore omitted blocks. Cover reopen and successor sessions.
3. **Server reads.** The preview request accepts a selection and returns the
   default editable text and the full prompt. Session configuration returns the
   chat's selection, and a started chat can read its current system prompt.
4. **Web panel.** One wide dialog: preset picker, text, Term2 blocks, tools
   (including Goals and Rollover), "View full prompt". Same panel read-only for a
   started chat. Replaces `AssistantInstructionsDialog`, `ToolPickerPopover` and
   `ToolPickerPill`.
5. **Pill and menu.** One pill: preset name or "Custom", hidden for Default, lock
   icon once started. The `+` menu gets "Context" (Default, presets, Edit) on a
   draft and "View context" on a started chat, replacing the Tools, instructions
   and Freehand items.
6. **Presets.** Store text, blocks, status line and only the tool toggles that
   differ from Settings. Import existing `term2.web.instructionPresets` entries as
   text with every block off, which sends what they send now.
7. **Docs.** `src/session/README.md`, contracts 13 and 14, `web-client/SOURCE.md`.

Built-in Freehand preset: short text and the per-request status line, with
Environment and Project instructions on and Tool guidance off. It turns off all
tool groups except Shell commands, plus the Goals, Rollover and Tool scripting
features. Tool scripting (`run_code`) shares the shell capability but is a
separate declaration. If Settings or the host withholds shell, Freehand offers
no tools; it does not change approvals, sandboxing, or automatic compaction.
These choices apply to new Freehand drafts, not to chats already saved under
that name. MCP is not wired into the built-in web gateway (decision 5).

## Verification

| Claim | Check |
| --- | --- |
| Default prompt unchanged | integration: compare the provider request with one captured on the base revision |
| Each switch removes exactly its block | integration against the mock provider, one case per block |
| `AGENTS.md` edits reach composed chats on reopen | integration |
| Omitted blocks stay omitted after model switch, tool change, reopen, successor | integration |
| Old `custom` chats send the same bytes; imported presets send their text alone | integration; browser flow for preset import |
| Panel, pill, presets, read-only view | browser flows (`editable-assistant-instructions.flow.ts`, `composer.flow.ts`) |
| Provider behaviour | `pnpm test:provider-black-box` |

Plus the repository gates, an independent verifier (prompt behaviour is high
risk), and screenshots for the owner before the PR opens.

## Limits and risks

- "View full prompt" shows the system prompt and tools. Notices added to the
  conversation (memory, status line, context reminders) are not shown.
- For a started chat it shows what would be sent now, not what earlier turns got.
- An older Term2 build cannot open a chat saved as `composed`.
- Not in scope: the TUI, subagent prompts, preset sync between browsers.
- No `@qduc/agent-wire` release is expected; these are Term2's own routes.
