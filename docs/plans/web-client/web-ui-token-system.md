# Plan: rebuild the web UI on one token system

Status: shipped (2026-12-15). Phase 0 (choosing the values) was done on 2026-12-14; Phase 1 and migration groups
2a to 3b are merged, and the Phase 4 lock is the final PR in section 11. Section 11 tracks each PR.

Paths are relative to `web-client/` unless they start with `scripts/`, `tests/`, `docs/` or `.claude/`; `AGENTS.md`
means the repository root's.
Counts come from reading `main` at `ad93475b6`. Phase 1's guard replaces them with its own numbers, which
are authoritative from then on.

## 0. How to use this plan

- **One step, one agent.** Each PR in section 11 is one task for a fresh agent. The handoff between agents
  is this file: read it, do one PR, update section 11, stop.
- **Phase 1 and Appendix B need judgement**, so give them to a strong agent. Phases 2–4 are mechanical. An
  agent following section 7 should never have to choose a colour, size, radius or shadow. If it thinks it
  has to, that is a gap in this plan: record it (section 7, step 6) and move on.
- **Delivery tier:** every PR here changes runtime UI, so all of them use the PR flow in `AGENTS.md`. Commit on
  the branch, then wait for the owner's go-ahead before opening the PR.
- Read the owner's design intent before starting: [web-ui-design](../../../.claude/skills/web-ui-design/SKILL.md).

## 1. Why

The UI looks like the shadcn template from a distance, but not up close, because its components left the
template's system. On `main` at `ad93475b6`, `components/` holds:

- 478 `zinc` classes next to shadcn's neutral greys. Zinc is slightly blue, so the screen has three different
  near-blacks.
- Teal as the accent, hand-placed 117 times in 35 different shade and opacity mixes, never as a token.
- 459 `dark:` overrides: every component makes its own dark-mode decisions.
- Nine arbitrary font sizes (`text-[10px]`, `[10.5px]`, `[11px]`, `[11.5px]`, `[12px]`, `[12.5px]`, `[13px]`,
  `[15px]`, `[0.8rem]`) on top of the default scale; one screen measured 12, 12.8, 12.9, 14, 15 and 16px.
- Eight radius steps (`rounded`, then `-sm` through `-4xl`) plus arbitrary ones. Two chips side by side in
  the composer have different radii.

Each patch adds one more value. The fix is a closed set of role tokens that every component uses, made
impossible to bypass: by a guard during the migration, and by removing Tailwind's default scales at the end.

## 2. Decisions already made

### 2.1 The values (Phase 0)

The owner compared three directions and mixed them: **greys neutral, accent indigo, density compact,
corners crisp**. [The specimen](web-ui-token-system-specimen.html) shows them on the real chat, settings and
controls. Open it in a browser; it opens on the "Chosen" preset. The specimen is the visual reference. The
CSS in section 2.2 is the source of truth (the specimen still says `danger` where this plan says `destructive`).

Every text pair passes WCAG AA in light and dark. The lowest is `muted-foreground` on `selected`: 4.9:1 in light.

### 2.2 The token file

Phase 1 puts this into `app/globals.css` in place of the current `:root` and `.dark` blocks. Values marked
`(added in planning)` were not in the specimen; they fill gaps the inventory found. The three `-border`
mixes reuse the specimen's own mixes. `--overlay` and `--shadow-popover` are new values, chosen to stay close to
the scrims and popover shadows the app uses today; section 2.5 lists them for the owner.

```css
:root {
  /* surfaces */
  --background: oklch(1 0 0);            /* main reading surface */
  --sidebar: oklch(0.982 0 0);           /* app frame, sidebar, settings nav, panel backgrounds */
  --card: oklch(1 0 0);                  /* composer, cards, popovers, dialogs, menus */
  --muted: oklch(0.965 0 0);             /* code, user message, quiet fills */
  --accent: oklch(0.955 0 0);            /* hover and keyboard-highlight fill (shadcn's meaning, NOT the brand colour) */
  --selected: oklch(0.932 0 0);          /* the selected row */
  --border: oklch(0.915 0 0);            /* dividers, card edges */
  --input: oklch(0.87 0 0);              /* control outlines, switch track off, off-dots */
  /* text: two levels only */
  --foreground: oklch(0.17 0 0);
  --muted-foreground: oklch(0.5 0 0);
  /* actions */
  --primary: oklch(0.2 0 0);
  --primary-foreground: oklch(0.985 0 0);
  /* accent colour: links, focus ring, selection, working dot, approval prompts, "Default" badge. Nothing else. */
  --brand: oklch(0.56 0.19 274);
  --brand-text: oklch(0.5 0.18 274);
  --brand-subtle: oklch(0.962 0.025 274);
  --brand-border: color-mix(in oklch, var(--brand) 40%, var(--border));          /* specimen: approval prompt */
  /* status */
  --success: oklch(0.55 0.13 155);
  --success-subtle: oklch(0.962 0.035 155);
  --warning: oklch(0.52 0.12 65);
  --warning-subtle: oklch(0.972 0.04 85);
  --warning-border: color-mix(in oklch, var(--warning) 30%, var(--border));      /* specimen: auto-approve chip */
  --destructive: oklch(0.56 0.2 27);
  --destructive-subtle: oklch(0.965 0.022 27);
  --destructive-border: color-mix(in oklch, var(--destructive) 30%, var(--border)); /* specimen: Remove button */
  /* effects */
  --ring: color-mix(in oklch, var(--brand) 55%, transparent);
  --selection: color-mix(in oklch, var(--brand) 24%, transparent);
  --overlay: oklch(0 0 0 / 0.4);                                                   /* (added in planning) dialog and image scrim */
  --shadow-card: 0 1px 2px oklch(0 0 0 / 0.05), 0 4px 16px -6px oklch(0 0 0 / 0.08);
  --shadow-popover: 0 2px 6px oklch(0 0 0 / 0.06), 0 12px 32px -12px oklch(0 0 0 / 0.18); /* (added in planning) close to today's popover shadows */
}

.dark {
  --background: oklch(0.175 0 0);
  --sidebar: oklch(0.145 0 0);
  --card: oklch(0.21 0 0);
  --muted: oklch(0.235 0 0);
  --accent: oklch(0.25 0 0);
  --selected: oklch(0.28 0 0);
  --border: oklch(0.27 0 0);
  --input: oklch(0.35 0 0);
  --foreground: oklch(0.955 0 0);
  --muted-foreground: oklch(0.7 0 0);
  --primary: oklch(0.93 0 0);
  --primary-foreground: oklch(0.2 0 0);
  --brand: oklch(0.68 0.15 274);
  --brand-text: oklch(0.77 0.12 274);
  --brand-subtle: oklch(0.29 0.06 274);
  --success: oklch(0.76 0.14 155);
  --success-subtle: oklch(0.29 0.045 155);
  --warning: oklch(0.82 0.13 80);
  --warning-subtle: oklch(0.3 0.045 80);
  --destructive: oklch(0.72 0.17 25);
  --destructive-subtle: oklch(0.3 0.06 25);
  --overlay: oklch(0 0 0 / 0.6);
  --shadow-card: 0 1px 2px oklch(0 0 0 / 0.3), 0 4px 16px -6px oklch(0 0 0 / 0.4);
  --shadow-popover: 0 2px 6px oklch(0 0 0 / 0.3), 0 12px 32px -12px oklch(0 0 0 / 0.6);
}
```

The `-border` mixes, `--ring` and `--selection` are defined once in `:root` and follow the theme
automatically, because they mix variables that `.dark` redefines.

### 2.3 The Tailwind vocabulary

This is the complete list of styling classes a component may use. The `@theme inline` block that produces it
(Phase 1) maps each variable above to a Tailwind name. Tailwind 4.3.3, the version installed, was checked with a
compiled probe: `--text-NAME--line-height`, `--text-NAME--letter-spacing` and `--text-NAME--font-weight` all
apply with the size, and `rounded-full` survives a `--radius-*: initial` reset.

| Kind | Allowed | Notes |
| --- | --- | --- |
| Colour | `background` `sidebar` `card` `muted` `accent` `selected` `border` `input` `foreground` `muted-foreground` `primary` `primary-foreground` `brand` `brand-text` `brand-subtle` `brand-border` `success` `success-subtle` `warning` `warning-subtle` `warning-border` `destructive` `destructive-subtle` `destructive-border` `ring` `overlay`, plus `transparent` and `current` | With any colour prefix (`bg-`, `text-`, `border-`, `ring-`, `fill-`, `stroke-`, `outline-`, `divide-`, `placeholder:`, `decoration-`). **No `/NN` opacity modifier.** |
| Text size | `text-meta` 12/16, `text-ui` 13/18, `text-body` 14/22, `text-title` 22/28 (weight 600, −0.01em), `text-code` 12 | Line height comes with the size; `text-code` goes with `font-mono`. |
| Weight | `font-normal` `font-medium` `font-semibold` | |
| Radius | `rounded-sm` 4px (inline code, badges, kbd), `rounded-control` 8px (buttons, inputs, rows, tool boxes), `rounded-card` 12px (composer, cards, dialogs, popovers, menus), `rounded-full` (chips, send, switches, dots, avatars), `rounded-none` | Side forms (`rounded-t-card`, `rounded-l-control`…) are fine. |
| Shadow | `shadow-card` (composer, approval prompt), `shadow-popover` (popovers, menus, dialogs, tooltips, sliding panels), `shadow-none` | |
| Line height | `leading-none` only | Every other line height comes from the text size. |
| Letter spacing | `tracking-wide` (0.04em) only, for uppercase meta labels | `text-title` carries its own. |
| Spacing, layout | All of Tailwind's numeric scale (4px grid), flex, grid, position, sizing, overflow, `opacity-*`, transitions | Arbitrary values only for layout (section 3, rule 9). |

The shadcn names `secondary`, `secondary-foreground`, `popover`, `popover-foreground`, `card-foreground` and
`accent-foreground` stay defined as aliases until Phase 4, so the app keeps rendering while files migrate. The
guard flags them, the translation table replaces them, and Phase 4 deletes them.

### 2.4 Decisions about structure

- **Screens may use token classes directly** (`text-meta text-muted-foreground`). An earlier sketch required
  every screen to go through primitives. That is not needed for consistency, because the guard enforces the
  vocabulary everywhere, and it would make Phases 2–3 rewrite markup instead of swapping classes, which is far
  riskier for a mechanical agent. Primitives (section 4.4) exist for multi-part patterns that repeat.
- **Dark mode lives only in the token file.** After Phase 3 no component contains `dark:`.
- **No pixel-diff screenshot tests.** Browser flows in this repo treat screenshots as evidence someone compares
  by eye (`tests/web-client/browser/playwright.config.ts` says so), and font rendering differs between macOS and
  the Linux CI runners. The lock is the guard plus the theme reset; screenshots are per-PR evidence.
- **The syntax-highlighting palette in `app/globals.css` (`.hljs-*`) is out of scope.** A code theme is its own
  palette, and it already sits in one place.

### 2.5 Open, defaulted until the owner says otherwise

1. **Control outlines** (`--input`) are 1.5:1 against `card`, as in stock shadcn. WCAG suggests 3:1 for the
   edges of controls. Default: keep.
2. **Chat text is 14px** (`--text-body`) in compact density. Today it is 15px. Default: 14px, as chosen.
   Changing it means editing one size and one line height.
3. **The approval prompt's border** is 40% brand mixed into the border colour, and on screen it barely reads
   as indigo. Default: 40%.
4. **The tokens marked `(added in planning)`** in section 2.2. Default: as written.

Any of these can change before Phase 1 at no cost, and later by editing one value.

## 3. The rules the guard enforces

The guard (section 4.5) reports each finding as file:line, category and the suggested replacement from
section 5. Scope: every `.tsx` under `components/` and `app/`.

1. **raw-colour:** a Tailwind palette colour (`zinc-500`, `teal-600`, `white`, `black`…) with any prefix or variant,
   or a colour literal (`#f7f7f8`, `rgb(`, `oklch(`…) in a `.tsx` file.
2. **dark-variant:** any `dark:` class.
3. **colour-opacity:** any colour class with a `/NN` modifier, tokens included (`bg-muted/50`).
4. **retired-token:** the aliases listed at the end of section 2.3.
5. **off-scale-text:** `text-xs` … `text-9xl`, or `text-[…]`.
6. **off-scale-radius:** `rounded` without a size, `rounded-xs`, `-md`, `-lg`, `-xl`, `-2xl`, `-3xl`, `-4xl`, `rounded-[…]`
   (and their side forms).
7. **off-scale-shadow:** `shadow`, `shadow-2xs` … `shadow-2xl`, `shadow-inner`, `shadow-[…]`.
8. **type-detail:** `leading-*` other than `leading-none`; `tracking-*` other than `tracking-wide`; `font-thin`,
   `-extralight`, `-light`, `-bold`, `-extrabold`, `-black`.
9. **arbitrary-visual:** an arbitrary value (`-[…]`) on anything except layout. Allowed: `w`, `h`, `size`, `min-w`,
   `min-h`, `max-w`, `max-h`, `basis`, `grid-cols`, `grid-rows`, `col-span`, `row-span`, `z`, `inset*`, `top`, `right`,
   `bottom`, `left`, `translate-*`, `transition`, `duration`, `ease`, `delay`, `origin`. Any arbitrary value containing
   `var(` is also allowed (e.g. `pt-[var(--draft-top-space)]`, `ml-[calc(-1*var(--sidebar-width))]`).

**Exceptions** go in `scripts/rule-baseline.json` under `webUiTokens`, the same way as `webShellEffects`: a
per-file ceiling `{ "file", "count", "reason" }`. Phase 1 records every file's current count with the reason
"pending migration, see docs/plans/web-client/web-ui-token-system.md". Each Phase 2–3 PR lowers its files'
ceilings, usually to zero, which removes the entry. **A ceiling is never raised.** After Phase 4 any remaining
entry needs a reason a reviewer would accept on its own.

## 4. Phase 1: foundation (strong agent, one PR)

The app's look changes in this phase wherever a component already uses shadcn tokens, because the token values
change and `components/ui/` is rewritten. That is expected. The screenshot evidence shows it.

### 4.1 Tokens

- In `app/globals.css`, replace the `:root` and `.dark` blocks with section 2.2. Keep the alias names from
  section 2.3 by defining them as `var()` references: `--secondary: var(--muted)`, `--secondary-foreground:
  var(--foreground)`, `--popover: var(--card)`, `--popover-foreground: var(--foreground)`, `--card-foreground:
  var(--foreground)`, `--accent-foreground: var(--foreground)`.
- Extend `@theme inline` to map every token to its Tailwind name, and add the text, radius, shadow and tracking
  tokens of section 2.3. **Do not reset Tailwind's default namespaces yet**: unmigrated files still use them.
  The reset is Phase 4.
- Register every custom text, radius and shadow name with `cn()`'s tailwind-merge in `web-client/lib/utils.ts`
  (`extendTailwindMerge`, `theme.text` / `theme.radius` / `theme.shadow`). Unregistered, tailwind-merge reads
  `text-meta` as a text colour and `cn('text-meta text-muted-foreground')` silently drops the size (or, in the
  other order, the colour). The guard checks the registration against the `@theme` block. A token added later is
  registered in the same change.
- Point `::selection` at `var(--selection)`. Point the scrollbar variables at `--input` and `--muted-foreground`.
  Point `.t2-shimmer`'s base and peak at `--muted-foreground` and `--foreground`. Delete
  `font-feature-settings: 'ss01', 'cv11'`: those are Inter features, and the font is `system-ui`, so it does nothing.

### 4.2 `components/ui/`, rewritten by hand

Rewrite all eleven files listed in section 8 so they use only the vocabulary in section 2.3. They must reach
zero guard findings in this PR. Variants:

| Component | Variants after Phase 1 |
| --- | --- |
| `Button` | `default` (primary), `outline` (card fill, `border-input`), `ghost`, `destructive` (destructive text, `border-destructive-border`, hover `bg-destructive-subtle`), `warning` (warning text, `border-warning-border`, `bg-warning-subtle`), `link` (`text-brand-text`, underlined). Sizes: `sm` (h-6), `default` (h-7, i.e. `--row` 28px), `icon` (size-7), `icon-sm` (size-6). |
| `Badge` | `default` (muted fill, muted text), `brand`, `success`, `warning`, `destructive` (each: `-subtle` fill, matching text). `rounded-sm`, `text-meta`, `font-medium`. |
| `Input`, `Select` trigger | `h-7`, `rounded-control`, `border-input`, `bg-card`, focus `ring-2 ring-ring border-brand`, invalid `border-destructive`. |
| `Switch` | Track off `bg-input`, on `bg-primary`; thumb `bg-background`. |
| `Dialog`, `AlertDialog` | Overlay `bg-overlay`; content `bg-card rounded-card shadow-popover border-border`; title `text-body font-semibold`. |
| `Popover`, `DropdownMenu`, `Select` content | `bg-card rounded-card shadow-popover border-border`; items `rounded-control`, highlight `bg-accent`; destructive item `text-destructive`, highlight `bg-destructive-subtle`. |
| `Tooltip` | `bg-primary text-primary-foreground rounded-control text-meta`. |

### 4.3 Remove the remaining `bg-[#f7f7f8]`

The three files that paint the app frame with `bg-[#f7f7f8]` (`components/term2/SessionShell.tsx`, `components/term2/shell/ChatSidebar.tsx`,
`components/term2/shell/TasksPanelRegion.tsx`) switch to `bg-sidebar` with their `dark:` twin removed. This is the only migration
done outside `components/ui/` in Phase 1. It is in Phase 1 because the frame colour is what makes the gallery
and the first screenshots comparable.

### 4.4 Primitives

Put new primitives in `components/ui/` next to the shadcn ones (lowercase file names, like shadcn), styled only
with section 2.3, each with its variants in `cva`. Keep the set to these until a PR shows a pattern repeating:

| Primitive | Props | Replaces |
| --- | --- | --- |
| `Notice` | `tone: 'info' \| 'warning' \| 'destructive' \| 'success'`, optional `icon`, `title`, `action`, children | The tinted boxes in `components/term2/shell/ChatNotices.tsx`, `components/term2/StatusBanner.tsx`, `components/term2/VersionWarning.tsx`, `components/term2/RememberFooter.tsx`, `components/term2/shell/TurnRecovery.tsx`. Look: `bg-{tone}-subtle border border-{tone}-border rounded-card`, title in `text-ui font-medium`, body in `text-ui text-foreground`. `info` uses `brand`. |
| `Chip` | `variant: 'default' \| 'warning' \| 'brand'`, `asChild` | Composer chips (model, approval mode, +), queue chips. Height 24px (`h-6`), `rounded-full`, `text-meta font-medium`, `border-border`; `warning` = warning text and `border-warning-border`, no fill. |
| `StatusDot` | `tone: 'brand' \| 'success' \| 'warning' \| 'destructive' \| 'off'`, `pulse?: boolean` | The coloured dots in the sidebar, provider list and task indicators. `size-1.5 rounded-full`; `off` = `bg-input`; `pulse` uses the existing `.t2-breathe` class. |
| `Kbd` | children | Keyboard hints (settings search `/`, help). `rounded-sm border-border text-meta px-1`. |
| `SectionHeading` | `label`, optional `description` | Settings group headings. `text-meta font-medium uppercase tracking-wide text-muted-foreground`; the description follows on the same line in normal case, as today. |

Write `components/ui/README.md`: the public interface of the token set and every primitive, as `AGENTS.md` asks of a large module.

### 4.5 The guard

- `scripts/gates/web-ui-tokens.mjs`, in the pattern of `scripts/gates/web-shell-rules.mjs`: parse-only, it
  reads class strings in JSX `className` attributes and in `cn()`, `clsx()` and `cva()` arguments (string
  literals and template literal parts), and checks section 3.
- Wire it into `scripts/check-rules.mjs` and add a `web-ui-tokens` entry to `RULES` in `scripts/gates/rules.mjs`
  with `why`, `fix` (point at section 5 of this plan), `avoid` ("do not move a raw value into a CSS file or an
  inline style to get green; do not add a token to make one component's value legal") and `exceptions`
  (`scripts/rule-baseline.json` → `webUiTokens`).
- Each finding prints file:line, the category, the class, and the table's replacement when one exists.
- Record today's per-file counts in `scripts/rule-baseline.json` (section 3).
- Check the gate against this inventory: its total should land near 1,990 (section 8). A large difference means
  either the guard or this plan's inventory reads class strings differently; resolve that before moving on.

### 4.6 The codemod

`scripts/web-ui-codemod.mjs <files…>`. It implements section 5.1 to 5.3 exactly, and nothing more.

- Rewrites class tokens inside the same string positions the guard reads. Keeps variant prefixes (`hover:`,
  `focus-visible:`, `group-hover:`, `has-[…]:`, `data-[…]:`, `placeholder:`, `marker:`, `read-only:`, `disabled:`…).
- Pairs each `dark:` class with its light twin in the same string (same property, same other variants). If the
  dark twin is consistent with the light mapping (section 5.1), it deletes the dark class. Otherwise it leaves
  both and reports residue.
- Leaves anything it cannot map unchanged and prints it as **residue**: file:line, the full class string, and
  the guard category.
- `--dry-run` prints the diff and residue without writing.
- Idempotent: a second run changes nothing.

### 4.7 Screenshot capture

The per-PR before/after evidence. `tests/web-client/browser/ui-snapshots.capture.ts` with its own config
`tests/web-client/browser/ui-snapshots.config.ts`, which extends the flows' config and matches `*.capture.ts`, so
CI's `*.flow.ts` lane never runs it. It uses `tests/web-client/browser/launch.ts` and the loopback model double to produce, at 1280×900,
in light and in dark:

1. The landing screen (empty chat, composer, sidebar).
2. A finished turn with prose, inline code, a link, a collapsed and an expanded tool row (a command and a file edit
   with a diff), and the message actions.
3. A pending approval prompt.
4. A running turn (working dot, live status text).
5. The model picker open; the approval-mode menu open.
6. Settings: Providers with a provider selected; Models; Approvals and safety.
7. The folder picker; the rewind dialog; the help dialog.
8. A warning notice and an error notice (version warning, failed turn).

Output goes to the directory given by `TERM2_UI_SNAPSHOTS_OUT`, default `.handoff/web-ui-system/shots/<git
short sha>/`, as `NN-name-light.png` and `NN-name-dark.png`. The command, after a build, goes into section 7.

### 4.8 The gallery

`app/dev/ui-gallery/page.tsx`, which returns `notFound()` unless `process.env.NODE_ENV === 'development'`. It shows
every token swatch, the type scale, the radii, and every `components/ui/` component and primitive in every
variant and state, light and dark side by side. Use real content, including the messy sidebar titles (`# Continuation
briefing`, `<system-notice>`, ` ``` `, long URLs). Owner checkpoint: the owner looks at it under `pnpm dev:web` before Phase 2.

### 4.9 Residue decisions (Appendix B)

Run the codemod with `--dry-run` over every file in section 8. For every residue pattern, decide the replacement
and write it into Appendix B as a row: the pattern (or file:symbol for a one-off), the replacement, and a few
words on why. Group repeats so one row covers them. This step is what makes Phases 2–3 mechanical. It is done
when the dry run's residue is fully covered by Appendix B rows.

### 4.10 Docs and done

- Update [web-ui-design](../../../.claude/skills/web-ui-design/SKILL.md). It says the web client uses shadcn's
  **default theme**; that stops being true. Replace that sentence with a pointer to `components/ui/README.md` and
  this plan. Keep the owner's reason (prefer existing shadcn components) attached.
- Phase 1 is done when:
  - `components/ui/` has zero guard findings;
  - every other file is at or under its recorded ceiling;
  - the codemod's dry run produces no residue without an Appendix B row;
  - section 7, step 3 names the exact capture command, and it has been run once;
  - `pnpm --dir web-client tsc`, `node scripts/check-rules.mjs`, `pnpm lint`, the web build and `pnpm test:web-browser`
    pass;
  - before/after shots are in the PR;
  - the owner has seen the gallery.

## 5. Translation table

The codemod applies 5.1–5.3. Appendix B covers what it leaves behind. "Light decides" means: map the light
class, then delete its `dark:` twin if that twin is in the "dark twin dropped" column; otherwise it is residue.

### 5.1 Colours

**Greys** (`zinc`, `neutral`, `gray`, `slate`, `stone`):

| Light class | Becomes | Dark twin dropped |
| --- | --- | --- |
| `text-{950,900,800,700}` | `text-foreground` | `dark:text-{50,100,200,300}`, `dark:text-white` |
| `text-{600,500,400,300}` | `text-muted-foreground` | `dark:text-{400,500,600}` |
| `text-white` + `dark:text-{900,950}` in the same string | `text-primary-foreground` | the twin |
| `bg-white`, `bg-white/NN` | `bg-card` | `dark:bg-{800,900,950}` with or without `/NN` |
| `bg-{50,100}`, with or without `/NN` | `bg-muted` | `dark:bg-{800,900,950}`, with or without `/NN` |
| `bg-200` | `bg-selected` | `dark:bg-{700,800}` |
| `bg-{300,400}` | `bg-input` | `dark:bg-{500,600,700}` |
| `bg-{800,900,950}` + `dark:bg-{50,100}` | `bg-primary` | the twin |
| `hover:bg-{50,100}`, `hover:bg-black/{5,10}`, `focus-visible:bg-black/10` | same prefix + `bg-accent` | `dark:…:bg-white/{5,10,15}`, `dark:…:bg-{800,900}` |
| `bg-black/{30…60}` | `bg-overlay` | — |
| `border-{100,200}`, `ring-{100,200}` | `border-border`, `ring-border` | `dark:border-{700,800}`, `dark:border-white/{5,10,15}` |
| `border-{300,400}` | `border-input` | `dark:border-{600,700}` |
| `placeholder:text-{400,500}` | `placeholder:text-muted-foreground` | `dark:placeholder:…` |
| `marker:text-*` | `marker:text-muted-foreground` | — |
| `accent-{900,950}` (form accent) | `accent-primary` | `dark:accent-*` |
| `bg-[#f7f7f8]` | `bg-sidebar` | `dark:bg-{900,950}` |
| a dark-only `dark:border-white/10` | delete (the token already changes in dark) | — |

**Brand** (`teal`, `sky`, `blue`, `cyan`, `indigo`, `violet`):

| Light class | Becomes | Dark twin dropped |
| --- | --- | --- |
| `text-{500…950}` with or without `/NN` | `text-brand-text` | `dark:text-{100…400}` |
| `text-400` (no twin) | `text-brand` | — |
| `bg-{50,100}`, `bg-{400,500}/{5…25}`, `bg-950/NN` | `bg-brand-subtle` | `dark:bg-*/NN`, `dark:bg-950*` |
| `hover:bg-{500}/{10…25}` | `hover:bg-brand-subtle` | — |
| `bg-{500,600}` (solid) | `bg-brand` | — |
| `border-*`, `has-[…]:border-*`, `focus:border-*` | `border-brand-border`; `focus:` and `focus-visible:` forms become `border-brand` | `dark:border-*` |
| `ring-*`, `focus:ring-*`, `focus-visible:ring-*` | `ring-ring` (same prefix) | `dark:ring-*` |
| `decoration-*` | `decoration-brand-text` | `dark:decoration-*` |
| `bg-blue-500` status dot | `<StatusDot tone="brand">` (section 4.4) | — |

**Warning** (`amber`, `yellow`, `orange`):

| Light class | Becomes | Dark twin dropped |
| --- | --- | --- |
| `text-{500…800}` with or without `/NN` | `text-warning` | `dark:text-{200…400}`, `dark:text-zinc-200` |
| `text-{900,950}` with or without `/NN` | `text-foreground` (body text inside a warning surface) | `dark:text-{50…200}` |
| `bg-{50,100}`, `bg-{400,500}/{5…25}` (any `/NN`) | `bg-warning-subtle` | `dark:bg-{900,950}*`, `dark:bg-500/NN` |
| `hover:bg-{100}`, `hover:bg-500/{10…25}` | `hover:bg-warning-subtle` | `dark:hover:*` |
| `bg-500` (solid dot) | `bg-warning` | — |
| `border-*`, `ring-*` | `border-warning-border`, `ring-warning-border` | `dark:border-*`, `dark:ring-*` |
| `bg-{600,700}` + `hover:bg-{700,800}` (filled button) | **residue**: the element becomes `<Button variant="warning">` | — |

**Destructive** (`red`, `rose`) and the shadcn `destructive` token with opacity:

| Light class | Becomes | Dark twin dropped |
| --- | --- | --- |
| `text-{500…900}` | `text-destructive` | `dark:text-{200…400}` |
| `bg-{50,100}` (any `/NN`), `bg-500/{5…20}`, `bg-destructive/{10,20}` | `bg-destructive-subtle` | `dark:bg-{900,950}*`, `dark:bg-destructive/NN` |
| `hover:bg-{50,100}`, `hover:bg-500/10`, `hover:bg-destructive/{10…30}` | `hover:bg-destructive-subtle` | `dark:hover:*` |
| `bg-500` (solid) | `bg-destructive` | — |
| `border-*`, `ring-destructive/NN`, `border-destructive/NN` | `border-destructive-border`, `ring-destructive-border` | `dark:*` twins |

**Success** (`emerald`, `green`, `lime`): `text-*` → `text-success`; `bg-500` → `bg-success`; `bg-50`, `bg-500/NN` →
`bg-success-subtle`; dark twins dropped.

**Tokens with an opacity modifier, and retired aliases:**

| Class | Becomes |
| --- | --- |
| `bg-muted/NN` | `bg-muted` |
| `hover:bg-muted/NN`, `dark:hover:bg-muted/NN` | `hover:bg-accent` |
| `text-foreground/NN` | `text-foreground` |
| `bg-background/NN` | `bg-background` |
| `ring-ring/NN`, `focus-visible:ring-ring/NN`, `focus-within:ring-ring/NN` | `ring-ring` (same prefix) |
| `ring-foreground/10`, `border-foreground/10` | `ring-border`, `border-border` |
| `bg-foreground/20` | `bg-input` |
| `bg-foreground/70` | `bg-overlay` |
| `disabled:bg-input/NN` | `disabled:bg-muted` |
| `bg-popover`, `text-popover-foreground`, `text-card-foreground`, `text-accent-foreground`, `bg-secondary`, `text-secondary-foreground` | `bg-card`, `text-foreground`, `text-foreground`, `text-foreground`, `bg-muted`, `text-foreground` |
| any other `dark:` token class with no light twin (`dark:bg-input/30`, `dark:aria-invalid:*`) | delete; the token already changes in dark |

### 5.2 Type

| Class | Becomes |
| --- | --- |
| `text-xs`, `text-[10px]`, `text-[10.5px]`, `text-[11px]`, `text-[11.5px]`, `text-[12px]`, `text-[12.5px]`, `text-[0.8rem]` | `text-meta` |
| `text-sm`, `text-[13px]` | `text-ui` |
| `text-base`, `text-[15px]` | `text-body` |
| `text-[0.86em]` (inline code inside prose) | `text-code` |
| `text-xl` in `components/term2/settings/SettingsPage.tsx` (section title) | `text-title` |
| `text-lg` (provider and add-provider headings, search results heading) | `text-body` (they already carry `font-semibold`) |
| `text-2xl sm:text-3xl` and `text-2xl` (empty-state and welcome headlines) | `text-title`; delete `sm:text-3xl` |
| `text-[2rem]`, `text-[1.4rem]`, `text-[1.18rem]` (markdown headings) | residue: Appendix B decides the heading scale |
| `leading-{4,5,6,snug,relaxed}`, `leading-[1.6]`, `leading-[1.7]` | delete when the same string has a text-size token after mapping; otherwise residue |
| `tracking-tight` | delete |
| `tracking-wider`, `tracking-widest` | `tracking-wide` |
| `font-bold` | `font-semibold` |

### 5.3 Radius and shadow

| Class (any side form) | Becomes |
| --- | --- |
| `rounded`, `rounded-xs`, `rounded-[1px]`, `rounded-[2px]` | `rounded-sm` |
| `rounded-md`, `rounded-lg`, `rounded-[min(var(--radius-md),10px)]` | `rounded-control` |
| `rounded-xl`, `rounded-2xl`, `rounded-3xl`, `rounded-4xl`, `rounded-[min(var(--radius-md),12px)]` | `rounded-card` |
| `shadow-xs`, `shadow-sm`, `shadow`, `shadow-[0_1px_…]` (one-layer hairline shadows) | delete |
| `shadow-md`, `shadow-lg`, `shadow-xl`, `shadow-2xl`, the multi-layer `shadow-[0_2px_6px…]` and `shadow-[0_12px_32px…]` | `shadow-popover` |
| The composer's shadow in `components/term2/shell/ChatDock.tsx` / `components/term2/shell/Composer.tsx` | `shadow-card` (Appendix B names the line) |
| `backdrop-blur-[…]` | delete (surfaces are opaque) |
| `border-[1.75px]`, `ring-[3px]` | `border-2`, `ring-2` |

### 5.4 Patterns that become primitives

Phases 2–3 replace these where Appendix B names the file and line. The codemod does not do this.

| Pattern | Primitive |
| --- | --- |
| A tinted box (subtle fill + tinted border) holding an icon and a message | `<Notice tone=…>` |
| A rounded-full outlined button in the composer or queue | `<Chip>` |
| A `size-1.5`–`size-2` rounded-full coloured `span` | `<StatusDot tone=…>` |
| A `kbd` or bordered single-key hint | `<Kbd>` |
| An uppercase group heading in settings | `<SectionHeading>` |
| A filled warning button (amber 600/700) | `<Button variant="warning">` |

## 6. Expected changes (do not "fix" these)

A Phase 2–3 PR changes how its screens look in these ways, and only these:

- Greys lose their blue tint (zinc → neutral). Dark mode is neutral too, with slightly different steps.
- Teal, sky and blue become indigo in their accent roles. Amber stays amber, red stays red, green stays green.
- Small text snaps to 12px (10–11.5px text grows; 12.5px shrinks). UI text goes from 14px to 13px, chat text
  from 15px to 14px.
- Corners are smaller: 4, 8 or 12px, or fully round.
- Hairline shadows on chips and small buttons disappear; popovers and dialogs keep one consistent shadow.
- Text that was zinc-400 on white (about 2.5:1) gets darker, to the muted level (6:1).

Anything else (a layout shift, a missing border that separated two things, an element that lost its hover state,
text that became unreadable, a changed behaviour) is a defect. Report it in the PR description. Do not patch it.

## 7. Procedure for one Phase 2–3 PR

Do these steps in order. Do not skip any.

1. **Read** sections 2.3, 3, 5, 6 and Appendix B of this plan, and your group's file list in section 8.
2. **Worktree:** from the repository root, `git worktree add -b web-ui/<group> .worktrees/web-ui-<group> main`,
   then `pnpm install` in it (never symlink `node_modules`).
3. **Build and capture "before":** `pnpm build && node scripts/build-web.mjs`, then:
   `npx playwright test --config tests/web-client/browser/ui-snapshots.config.ts --trace off`
   (run from the repository root; the capture is `tests/web-client/browser/ui-snapshots.capture.ts`,
   section 4.7). Output lands in `.handoff/web-ui-system/shots/<git short sha>/` (or
   `$TERM2_UI_SNAPSHOTS_OUT`). Keep the output folder name.
4. **Codemod:** `node scripts/web-ui-codemod.mjs <every file in your group>`. Keep its residue output.
5. **Apply Appendix B:** for each residue line, find its row in Appendix B and apply exactly that replacement.
   Apply the section 5.4 primitive replacements that Appendix B lists for your files.
6. **Stop rule:** if a residue line has no Appendix B row, **do not invent a replacement**. Leave the line unchanged
   and add a row under "Unresolved" in Appendix B: file:line, the class string, and one sentence on what the
   element is (e.g. "the dot left of a running task's name"). Continue with the rest. A strong agent or the owner
   resolves Unresolved rows between PRs.
7. **Lower the ceilings:** run `node scripts/check-rules.mjs`. For each file in your group, set its `webUiTokens`
   ceiling in `scripts/rule-baseline.json` to the new count, and delete entries that reach zero. Never raise a
   ceiling. Never touch another group's entries.
8. **Verify:** `pnpm --dir web-client tsc`, `node scripts/check-rules.mjs`, `pnpm lint`, the build again, and
   `pnpm test:web-browser`. All must pass. If a browser flow fails, check whether it fails on `main` too before
   blaming your change (the `testing` skill's recurring failure notes help).
9. **Capture "after"** with the same command and compare every screen, light and dark, against "before" and against
   the specimen. Everything that differs must be on the section 6 list. Write down anything else.
10. **Commit** on your branch. The message lists the group and the files. End with the attribution lines the
    harness gives you.
11. **Stop and report** to the owner: the file list, the finding count before → after, the Unresolved rows you
    added, any section 6 exceptions, and the path to the before/after shots. Open the PR only after the owner's
    go-ahead (`AGENTS.md`), then put the same report and the most telling before/after pairs in its description.
12. **Update section 11**: the PR link once open, the merge commit once merged. Nothing else in this file.

**Never** (these are what turn a mechanical migration back into patching):

- Add a token, a variant or a primitive. Edit `app/globals.css` or anything in `components/ui/`.
- Use an inline `style` for a colour, size, radius or shadow; add a CSS class to a stylesheet.
- Raise a ceiling, or add a `webUiTokens` entry for a new file.
- Change behaviour, text, DOM structure or props, other than the section 5.4 replacements Appendix B names.
- "Fix" a section 6 change back to how it looked.
- Touch files outside your group.

## 8. The PR groups

Counts are this plan's inventory at `ad93475b6`: every class in a string literal, `dark:` counted separately, so
a `dark:` raw colour counts twice. "Other" is colour opacity, arbitrary values, leading, tracking, shadow and
colour literals. Phase 1's guard numbers replace these.

### 1 · `components/ui/` — 11 files, 150 findings (Phase 1, by hand)

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/ui/button.tsx` | 37 | 0 | 9 | 2 | 5 | 21 |
| `components/ui/dropdown-menu.tsx` | 21 | 0 | 1 | 6 | 6 | 8 |
| `components/ui/select.tsx` | 19 | 0 | 4 | 3 | 3 | 9 |
| `components/ui/badge.tsx` | 18 | 0 | 4 | 1 | 1 | 12 |
| `components/ui/input.tsx` | 15 | 0 | 4 | 3 | 1 | 7 |
| `components/ui/alert-dialog.tsx` | 11 | 1 | 0 | 2 | 3 | 5 |
| `components/ui/dialog.tsx` | 10 | 1 | 0 | 3 | 2 | 4 |
| `components/ui/switch.tsx` | 8 | 0 | 3 | 0 | 0 | 5 |
| `components/ui/popover.tsx` | 5 | 0 | 0 | 2 | 1 | 2 |
| `components/ui/tooltip.tsx` | 5 | 0 | 0 | 1 | 2 | 2 |
| `components/ui/spinner.tsx` | 1 | 0 | 0 | 0 | 0 | 1 |

### 2a · Frame and sidebar — 10 files, 174 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/ChatHeader.tsx` | 60 | 23 | 17 | 3 | 4 | 13 |
| `components/term2/SessionList.tsx` | 32 | 3 | 9 | 12 | 5 | 3 |
| `components/term2/shell/ChatSidebar.tsx` | 17 | 2 | 2 | 2 | 0 | 11 |
| `components/term2/shell/RunningTasksIndicator.tsx` | 16 | 9 | 6 | 1 | 0 | 0 |
| `components/Term2Entry.tsx` | 13 | 7 | 2 | 2 | 2 | 0 |
| `components/term2/shell/TasksPanelRegion.tsx` | 10 | 2 | 1 | 0 | 0 | 7 |
| `components/term2/shell/ChatColumn.tsx` | 8 | 2 | 2 | 0 | 1 | 3 |
| `components/term2/SessionShell.tsx` | 7 | 3 | 2 | 0 | 0 | 2 |
| `components/term2/shell/SidebarResize.tsx` | 6 | 4 | 2 | 0 | 0 | 0 |
| `components/term2/shell/Wordmark.tsx` | 5 | 2 | 1 | 0 | 0 | 2 |

Owner checkpoint after 2a: the first real screen on the new system.

### 2b · Tool output — 3 files, 316 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/ToolContent.tsx` | 254 | 113 | 77 | 13 | 18 | 33 |
| `components/term2/CommandCard.tsx` | 43 | 17 | 14 | 4 | 2 | 6 |
| `components/term2/ToolGroup.tsx` | 19 | 1 | 4 | 7 | 3 | 4 |

### 2c · Transcript — 13 files, 265 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/Markdown.tsx` | 67 | 25 | 19 | 3 | 6 | 14 |
| `components/term2/FilePreview.tsx` | 47 | 18 | 10 | 9 | 3 | 7 |
| `components/term2/SubagentCard.tsx` | 35 | 15 | 8 | 6 | 2 | 4 |
| `components/term2/shell/TranscriptTail.tsx` | 34 | 13 | 8 | 9 | 3 | 1 |
| `components/term2/TurnTimeline.tsx` | 24 | 8 | 7 | 2 | 2 | 5 |
| `components/term2/shell/TurnRecovery.tsx` | 14 | 2 | 1 | 3 | 3 | 5 |
| `components/term2/MessageActions.tsx` | 12 | 2 | 2 | 3 | 2 | 3 |
| `components/term2/shell/TranscriptTurns.tsx` | 11 | 0 | 2 | 5 | 2 | 2 |
| `components/term2/ImagePreview.tsx` | 8 | 2 | 0 | 1 | 2 | 3 |
| `components/term2/UserContent.tsx` | 6 | 0 | 0 | 3 | 0 | 3 |
| `components/term2/shell/SavedEdit.tsx` | 4 | 0 | 0 | 2 | 0 | 2 |
| `components/term2/NativeEvidence.tsx` | 2 | 0 | 0 | 1 | 0 | 1 |
| `components/term2/shell/TranscriptScroll.tsx` | 1 | 0 | 0 | 0 | 0 | 1 |

### 2d · Composer — 11 files, 298 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/QueueBar.tsx` | 77 | 41 | 18 | 3 | 10 | 5 |
| `components/term2/UsagePopover.tsx` | 71 | 41 | 20 | 4 | 0 | 6 |
| `components/term2/ComposerPopovers.tsx` | 35 | 0 | 2 | 18 | 7 | 8 |
| `components/term2/shell/ComposerAttachments.tsx` | 24 | 13 | 6 | 2 | 2 | 1 |
| `components/term2/ModelPickerSections.tsx` | 21 | 1 | 0 | 6 | 4 | 10 |
| `components/term2/ModelPicker.tsx` | 20 | 8 | 2 | 4 | 1 | 5 |
| `components/term2/shell/ChatDock.tsx` | 18 | 8 | 4 | 1 | 2 | 3 |
| `components/term2/shell/Composer.tsx` | 16 | 2 | 4 | 1 | 1 | 8 |
| `components/term2/ModelPickerList.tsx` | 9 | 0 | 0 | 5 | 1 | 3 |
| `components/term2/shell/ComposerToolbar.tsx` | 5 | 2 | 1 | 1 | 0 | 1 |
| `components/term2/CommandMenu.tsx` | 2 | 0 | 0 | 2 | 0 | 0 |

### 2e · Prompts and notices — 7 files, 337 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/InteractionPanel.tsx` | 88 | 35 | 24 | 11 | 8 | 10 |
| `components/term2/RememberFooter.tsx` | 80 | 37 | 22 | 6 | 6 | 9 |
| `components/term2/shell/WelcomeChecklist.tsx` | 51 | 22 | 13 | 10 | 2 | 4 |
| `components/term2/ApprovalPicker.tsx` | 50 | 28 | 13 | 5 | 2 | 2 |
| `components/term2/shell/ChatNotices.tsx` | 37 | 14 | 13 | 5 | 2 | 3 |
| `components/term2/StatusBanner.tsx` | 20 | 9 | 8 | 1 | 0 | 2 |
| `components/term2/VersionWarning.tsx` | 11 | 6 | 3 | 1 | 1 | 0 |

### 3a · Settings and setup — 9 files, 160 findings

`ProviderForm.tsx` arrived with the provider setup rework (#667) after the inventory; its 23 is the guard's
count, which also moved `ProvidersSection.tsx` to 41 and `ProviderSetup.tsx` to 13 (`scripts/rule-baseline.json`).

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/settings/ProvidersSection.tsx` | 60 | 6 | 1 | 43 | 5 | 5 |
| `components/term2/settings/SettingsPage.tsx` | 27 | 6 | 3 | 14 | 2 | 2 |
| `components/term2/settings/ModelsSummary.tsx` | 24 | 2 | 1 | 9 | 3 | 9 |
| `components/term2/settings/SettingRow.tsx` | 14 | 2 | 1 | 10 | 0 | 1 |
| `components/term2/SshWorkspaceForm.tsx` | 13 | 0 | 0 | 8 | 3 | 2 |
| `components/term2/settings/ListSettingControls.tsx` | 10 | 0 | 0 | 8 | 1 | 1 |
| `components/term2/ProviderSetup.tsx` | 5 | 0 | 0 | 5 | 0 | 0 |
| `components/term2/settings/ProviderForm.tsx` | 23 | — | — | — | — | — |
| `components/term2/settings/CredentialField.tsx` | 5 | 0 | 0 | 3 | 0 | 2 |
| `components/term2/SetupDialog.tsx` | 2 | 0 | 0 | 0 | 0 | 2 |

### 3b · Folders, dialogs and panels — 9 files, 290 findings

| File | Findings | raw colour | dark: | text size | radius | other |
| --- | --: | --: | --: | --: | --: | --: |
| `components/term2/FolderSelector.tsx` | 111 | 42 | 42 | 17 | 9 | 1 |
| `components/term2/HelpContent.tsx` | 58 | 27 | 13 | 7 | 3 | 8 |
| `components/term2/RewindContent.tsx` | 54 | 28 | 16 | 6 | 4 | 0 |
| `components/term2/WorkspacePicker.tsx` | 19 | 8 | 4 | 4 | 2 | 1 |
| `components/term2/ContextDialog.tsx` | 17 | 1 | 1 | 6 | 4 | 5 |
| `components/term2/RunningTasksPanel.tsx` | 12 | 1 | 1 | 7 | 1 | 2 |
| `components/term2/SessionConfig.tsx` | 8 | 4 | 2 | 1 | 1 | 0 |
| `components/term2/SavedFolderMenu.tsx` | 7 | 0 | 0 | 5 | 0 | 2 |
| `components/term2/ContextPresetPanel.tsx` | 4 | 0 | 0 | 2 | 1 | 1 |

Groups 2b–2e and 3a–3b touch disjoint files, so once 2a has merged they can run in parallel worktrees. Each
edits only its own `webUiTokens` entries, so `scripts/rule-baseline.json` merges cleanly; if two PRs conflict there,
rebase and keep both sides' lowered numbers.

## 9. Phase 4: lock (strong agent, one PR)

1. Confirm the guard reports zero findings and `webUiTokens` in `scripts/rule-baseline.json` is empty, or holds only
   entries whose reason stands on its own.
2. In `app/globals.css`, open the theme with the namespace resets, before the token mappings:
   `--color-*: initial; --radius-*: initial; --text-*: initial; --shadow-*: initial; --tracking-*: initial;`
   then define only section 2.3's names. Delete the alias tokens and the old `--radius` with its derived sizes.
3. **Check that no class silently disappeared.** Tailwind generates nothing for an unknown class and reports
   nothing, so a class that depended on a removed default would render unstyled without any error. Extract every
   class token the guard reads, compile `app/globals.css` with `@tailwindcss/postcss` against a file holding those
   tokens, and list tokens that produced no CSS. Static utilities (`flex`, `p-4`) always generate, so the list
   should be empty. (This method was tried while planning: with the resets above, `bg-zinc-500`, `bg-white`,
   `rounded-xl`, `text-xs`, `shadow-sm` and `tracking-tight` produce nothing, and `rounded-full`, `bg-transparent`,
   `leading-5`, `bg-muted/50` and `text-[11px]` still generate, which is why rules 3, 5 and 8 exist.) Keep the
   script as `scripts/check-web-classes.mjs` and run it in the web-browser CI lane after the web build.
4. Run the whole verification set (section 7, step 8), capture all screens, compare with the Phase 3 shots: there
   should be no visible difference.
5. Update `components/ui/README.md`, the `web-ui-design` skill, and this plan's status line to "shipped" with the
   merge commits.

## 10. What this does not catch

- **A valid token on the wrong element** (a card radius on a button, muted text where the content should be the
  loudest thing). Only the before/after review and the owner's eye catch that. The section 6 list keeps that review
  short.
- **Hierarchy and wording** (what a screen emphasises, how an empty state reads, raw markdown in sidebar titles).
  These are judgement calls, not tokens. The sidebar-title display rule is a separate task.
- **Contrast of combinations no screen shows today.** The guard checks vocabulary, not contrast. The gallery shows
  every token pair that components use.

## 11. Status

| PR | Scope | PR link | Merge commit |
| --- | --- | --- | --- |
| Phase 1 | Tokens, `components/ui/`, primitives, guard, codemod, capture, gallery, Appendix B | #670 | 0628424f9 |
| 2a | Frame and sidebar | #671 | 0f036b584 |
| 2b | Tool output | #672 | bd1628226 |
| 2c | Transcript | #674 | cc8aeb6a4 |
| 2d | Composer | #673 | b1b9bcf80 |
| 2e | Prompts and notices | #675 | deca63c5c |
| 3a | Settings and setup | #676 | 2a7d4d076 |
| 3b | Folders, dialogs and panels | #677 | 568e52efa |
| Phase 4 | Lock | #678 | 2198029e7 |

### What we learned

- **(a) Guard counts differ from the inventory.** The guard counts a `dark:` raw colour twice (dark-variant and raw-colour) and reads class lists in object literals, so its numbers are the authoritative ones, not Appendix A's.
- **(b) The `!`-prefix blind spot.** Tailwind's important flag (`!text-xs`, `dark:!text-zinc-400`, and v4's `text-xs!`) hid the base class from the guard. The guard now strips it; the codemod still leaves `!` tokens untouched, so they are reported by the guard, not as codemod residue.
- **(c) Capture folders are named by sha.** `TERM2_UI_SNAPSHOTS_OUT` is stripped by `tests/helpers/isolate-test-env.ts`, so each capture lands in `.handoff/web-ui-system/shots/<short sha>/`, which must be renamed before the next capture.
- **(d) Short-exchange scroll flow.** The chat text went from 15px/1.7 (25.5px lines) to 14px/22px `text-body`, so the scroll height settles 1px apart; the two exact polls in "scrolling toward a short exchange does not snap it to the top inset" (`transcript.flow.ts`, ~lines 981 and 983) now allow `Math.abs(gap - 160/40) <= 1`.
- **(e) Dark mode nesting.** `bg-muted` is close to `card` in dark mode, so a box nested inside a card loses its fill. The owner may want a token tweak; no change made here.

## Appendix A: how the inventory was taken

A read-only scan of every `.tsx` under `components/` at `ad93475b6`: each string literal split into class tokens,
variants stripped, each base class sorted into the categories of section 3, and `dark:` classes paired with their
light twin in the same literal. 199 distinct light/dark colour pairs; the frequent ones are the explicit rows in
section 5.1. Pairing within one literal misses twins split across `cn()` arguments, which is one reason the guard's
numbers will differ slightly. The guard (section 4.5) replaces this scan.

Phase 1 resolution (section 4.5's "land near 1,990"): the guard reports 2,315 findings over 60 files at the
Phase 1 baseline. The gap from the ~1,990 inventory is counting method, checked per file before accepting the
guard: the inventory deduplicated class pairs within a literal (FolderSelector: 111 there, 259 occurrences here),
while the guard counts every occurrence and every `dark:` token twice (its own finding plus its category). The
guard also reads class lists in object-literal tone maps outside `className`/`cn()` (section 4.5 named only the
latter), which the inventory's every-literal scan also saw and a positions-only guard would silently miss at the
Phase 4 lock (e.g. ApprovalPicker's tone maps: 25 findings at className/`cn()` positions, 55 guard-wide). Spot
checks against section 8 otherwise track: ChatHeader 58 guard vs 60 inventory. The first baseline generated
during Phase 1 matched neither counter (ChatHeader recorded 37, against guard 58 and inventory 60), so it was
generated from a superseded counter; the committed baseline is regenerated from the guard's own output, with
`components/ui/` at zero findings and no entries.

## Appendix B: residue decisions

Phase 1 fills this in (section 4.9). Phase 2–3 agents add rows only under "Unresolved".
Rows apply after the codemod (section 7, steps 4–5), so replacements name the string as the
codemod leaves it. Every residue token of the Phase 1 dry run (268 tokens over the section 8
files) is covered by a row below or by an Unresolved row; a residue with no row is a plan gap
(section 7, step 6), not a licence to invent a replacement.

| Pattern or file:symbol | Replacement | Why |
| --- | --- | --- |
| `border-black/[0.04–0.1]` resting hairlines, incl. `lg:border-black/[0.06]` | `border-border` (same variant prefix); delete the `dark:border-white/[0.05–0.09]` twin | Dividers and card edges; the border token already flips in dark. The bracket-opacity form is why the codemod left these. |
| `divide-black/[0.04]` (`FolderSelector.tsx:673`) | `divide-border`; delete the `dark:divide-white/[0.04]` twin | The same hairline as the row above, drawn between list children instead of on one edge. |
| `border-black/[0.1]` on controls: `InteractionPanel.tsx:172,174,300`, `RememberFooter.tsx:13` (`outline` const) | `border-input`; delete `dark:border-white/10` twin | These are input and button outlines, the `--input` token's job (section 5.1, `border-{300,400}`). |
| `hover:border-black/[0.16]` (`FolderSelector.tsx:381`, folder chip) | `hover:border-input`; delete the dark twin | Hover should strengthen the resting `border-border` to the control-outline step, as the alpha did. |
| `hover:bg-black/[0.025–0.1]` | `hover:bg-accent`; delete the `dark:hover:bg-white/…` twin | The hover-fill row of section 5.1; bracket opacity (`/[0.05]`) instead of `/5` is the only reason these are residue. |
| Resting `bg-black/[0.04–0.06]` quiet fills (`CommandCard.tsx:174` meta chip, `FolderSelector.tsx:386,802` chips, `SessionList.tsx:273,456`, `StatusBanner.tsx:64` chip, `SubagentCard.tsx:21` status pill) | `bg-muted`; delete the `dark:bg-white/[0.06–0.07]` / `dark:bg-white/10` twin | Code, kbd and quiet-fill surfaces are `--muted`; the white-alpha dark form is the same step in dark. |
| `bg-black/[0.06]` active session row (`SessionList.tsx:108`) | `bg-selected`; delete `dark:bg-white/[0.08]` | This fill marks the selected row, which is `--selected`'s job, not a quiet fill. |
| Dark twins the codemod could not pair: `dark:border-{amber-700,amber-700/60,amber-700/70,red-900/50,teal-400/20,zinc-700,zinc-800}`, `dark:text-{zinc-200,zinc-300,zinc-500,zinc-600,emerald-400,red-100}`, `dark:bg-{teal-950/25,zinc-700}` | Delete the dark class; keep the codemod's light mapping | The `-border` mixes redefine through `--border` and `--warning`/`--destructive`, and every text token redefines in `.dark` (section 2.2). The codemod missed these because the twin sits in another `cn()` argument or its shade is outside section 5.1's dropped lists; the token makes the same decision in both modes. |
| `leading-{4,5,snug,relaxed}` in a string with no text-size token (`CommandCard.tsx:140`, `ToolGroup.tsx:214`, `TurnTimeline.tsx:195`, `TurnRecovery.tsx:63,87,89`, `UsagePopover.tsx:212`, `settings/ProviderForm.tsx:350`, `UserContent.tsx:48`) | Delete | Section 5.2 deletes these when a size is present; here the size token is on the ancestor (`text-sm` → `text-ui` after mapping) and carries the line height with it. One leading per size, no second opinion. |
| `shell/ChatDock.tsx:38` `shadow-md` (jump-to-latest round button) | `shadow-card` | Section 5.3 names the composer's shadow `shadow-card`; this floating control sits on the composer and takes its elevation. |
| `shell/Composer.tsx:190` composer shell: `shadow-[0_2px_6px…]`, `focus-within:shadow-[0_2px_6px…]`, `dark:shadow-[…]`, `dark:focus-within:border-white/[0.18]`, `focus-within:border-black/[0.16]`, resting `border-black/[0.08]` | `shadow-card`; `focus-within:shadow-popover`; delete both dark classes; `focus-within:border-input`; `border-border` | Section 5.3's composer row. The focus shadow stays the deeper of the two shadow tokens, preserving the lift-on-focus intent; the dark forms are the same tokens' dark values. |
| `Markdown.tsx:107` h1 `text-[1.4rem]`, `:108` h2 `text-[1.18rem]` | h1 → `text-title`; h2 → `text-body` (both already carry `font-semibold`) | The heading scale section 5.2 deferred: 22.4px is the title step; like `text-lg` elsewhere, h2 drops to body-carried text. h3 already maps `text-base` → `text-body`; margins separate h2 from h3. |
| `shell/WelcomeChecklist.tsx:40` `text-[2rem]` (the Wordmark span) | `text-title` | The largest size in the vocabulary; the welcome lockup is the screen's title. |
| `shell/WelcomeChecklist.tsx:39` `pt-[7vh]` | Leave unchanged; keep a `webUiTokens` ceiling entry with the reason "viewport-relative welcome spacing; no numeric equivalent" | Arbitrary values still generate after the Phase 4 namespace resets (section 9.3), so this one is safe to exempt on its own merits; padding in `vh` has no spacing-scale form. |
| Numeric spacing snaps: `sm:pl-[8.5rem]` (`ModelsSummary.tsx:177`), `mr-[0.35em]` (`Wordmark.tsx:4`), `ml-[7px]` (`TurnTimeline.tsx:206`), `px-[0.35em]` + `py-[0.1em]` (`Markdown.tsx:84` inline code), `underline-offset-[3px]` (`Markdown.tsx:122`) | `sm:pl-34`; `mr-1.5`; `ml-2`; `px-1` + `py-px`; `underline-offset-4` | Each is the nearest 4px-grid step (8.5rem is exactly `pl-34`; 0.35em at code size is ≈4px). Optical nudges move at most 1px, inside section 6's snap-to-grid. |
| `from-popover` (`ModelPickerList.tsx:444`, `ModelPickerSections.tsx:247,253`) | `from-card` | The retired-alias row for `bg-popover` applies to every colour prefix; the codemod only had the `bg-` form. |
| Filled amber buttons: `ApprovalPicker.tsx:171` (`bg-amber-600 text-white hover:bg-amber-700` on a `Button`), `QueueBar.tsx:54` (raw `button`, `bg-amber-700 … hover:bg-amber-800`) | `<Button variant="warning">`: ApprovalPicker keeps its props and drops the colour `className`; QueueBar's raw button becomes `<Button variant="warning" size="sm" type="button">` keeping `onClick`/`disabled`, dropping the layout classes the Button base provides | Section 5.1 already calls these residue for `Button variant="warning"` (section 5.4); the variant carries text, border and hover in both modes. |
| `QueueBar.tsx:123` save button: `text-white` (codemod leaves `bg-brand` from `bg-teal-600`) | `text-primary-foreground` | The text that sits on the primary/brand fill; near-white on indigo in light, near-black on the lighter dark indigo. |
| `ImagePreview.tsx:26` enlarge chip: codemod leaves `bg-overlay text-white` | `bg-primary text-primary-foreground` | A scrim chip must read in both modes; the inverting pair does, while white text on the dark-mode primary fill would not. |
| `InteractionPanel.tsx:78` `bg-teal-50/60` (approved advisory tone) | `bg-brand-subtle` (its `dark:bg-teal-950/25` twin goes with the dark-twin row above) | Section 5.1's brand-subtle row with an opacity the codemod's pattern did not include. |
| `InteractionPanel.tsx:76` `text-red-950` (blocked advisory body text) | `text-foreground` (its `dark:text-red-100` twin likewise deleted) | Body text inside a tinted surface, as in section 5.1's warning row for `text-{900,950}`. |
| `InteractionPanel.tsx:304` `accent-teal-600` (option checkbox) | `accent-brand` | The form-accent row of section 5.1; the brand token is visible in both modes. |
| `QueueBar.tsx:91` `bg-zinc-200/80` (queue delivery chip) | `bg-selected` (its `dark:bg-zinc-700` twin deleted) | Section 5.1's `bg-200` row; the `/80` changes nothing about which step it is. |
| `hover:bg-zinc-700` + `dark:hover:bg-white` on primary buttons (`InteractionPanel.tsx:173` `primaryButton`, `RememberFooter.tsx:12` `filled`) | `hover:opacity-90`; delete the dark hover | After the codemod these read `bg-primary`; `Button`'s primary hover is `opacity-90` in both modes, which is what the zinc-700/white pair was approximating. |
| Section 5.4 primitive sites beyond the token swaps: goal notice `shell/ChatNotices.tsx:47`, the tinted boxes in `StatusBanner.tsx`, `VersionWarning.tsx`, `shell/TurnRecovery.tsx`; the amber dot in `shell/RunningTasksIndicator.tsx` (`size-2 bg-amber-500` span); queue/composer `rounded-full` outlined chips (`QueueBar.tsx`) | `<Notice tone="info">` for the goal notice, the matching tone elsewhere; `<StatusDot tone="warning" />` for the dot; `<Chip>` for the chips | The repeats section 4.4 built the primitives for. Replace markup only where the pattern matches (tinted box + icon + message; coloured dot span; outlined pill), per section 7 step 5. |
| Always-dark terminal and output surfaces: `bg-zinc-950`, `bg-zinc-900/95`, `bg-black/50`, `text-zinc-100`/`text-zinc-200`, secondary `text-zinc-300`/`text-zinc-400`/`text-zinc-500`, `border-zinc-800/80`, `border-white/[0.07]`/`[0.08]`, `hover:bg-white/10`, `hover:text-zinc-200` (`ToolContent.tsx` and `InteractionPanel.tsx:203`) | `bg-muted`; `text-foreground`; secondary text `text-muted-foreground`; borders `border-border`; hover fills `hover:bg-accent`; hover text `hover:text-foreground`; delete every `dark:` twin of these. Radius, size and leading follow section 5 | Decided by the owner on 2026-12-15 delegation: theme-following like Markdown code blocks. These surfaces stop being dark in both modes. |
| `!`-prefixed (important) classes, e.g. `!text-zinc-500`, `!text-xs`, `!leading-5`, `dark:!text-zinc-400` | Same section 5 translation with the `!` kept: `!text-ui !text-muted-foreground`, `!text-meta`; delete the dark twin and the `!leading-*` when a size token is present | The codemod and guard do not see important-prefixed classes (the `!` stays in the base token), so they are never counted or migrated automatically. Applied by hand at `components/term2/TurnTimeline.tsx:209` and `components/term2/SubagentCard.tsx:48`. Phase 4 compile check should cover them. |

### Unresolved

| File:line | Class string | What the element is | Resolved by |
| --- | --- | --- | --- |
| `components/term2/shell/WelcomeChecklist.tsx:39` | `pt-[7vh]` | Viewport-relative top spacing of the empty state | Decided in the main table above: leave unchanged with a reasoned ceiling entry; listed here only so Phase 2a's agent does not "fix" it |
