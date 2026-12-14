# `components/ui/` — the token system

The public interface of the web UI's closed token vocabulary and its primitives.
Plan and rationale: [`docs/plans/web-client/web-ui-token-system.md`](../../../docs/plans/web-client/web-ui-token-system.md).
Token values live in `web-client/app/globals.css` (`:root` / `.dark`); this file is the
component-facing contract. Update it when a variant, size or primitive changes.

## The vocabulary (section 2.3 of the plan)

Components may use only these styling classes. Two checks enforce it. The theme resets in `globals.css`
(Phase 4) make every name outside this list generate no CSS, so it renders unstyled rather than with
Tailwind's default. `scripts/gates/web-ui-tokens.mjs` (`node scripts/check-rules.mjs`) reports the
forbidden names in source, and `scripts/check-web-classes.mjs` fails if a class the source uses no
longer generates CSS (it runs in the web-browser CI lane). `scripts/web-ui-codemod.mjs` translates
legacy classes.

| Kind | Allowed |
| --- | --- |
| Colour | `background sidebar card muted accent selected border input foreground muted-foreground primary primary-foreground brand brand-text brand-subtle brand-border success success-subtle warning warning-subtle warning-border destructive destructive-subtle destructive-border ring overlay`, plus `transparent` and `current`. Any colour prefix (`bg-`, `text-`, `border-`, `ring-`, `fill-`, `stroke-`, `outline-`, `divide-`, `placeholder:`, `decoration-`, …). **No `/NN` opacity modifier.** |
| Text size | `text-meta` 12/16, `text-ui` 13/18, `text-body` 14/22, `text-title` 22/28 (600, −0.01em), `text-code` 12 (`font-mono` with it). Line height comes with the size. |
| Weight | `font-normal`, `font-medium`, `font-semibold` |
| Radius | `rounded-sm` 4px, `rounded-control` 6px, `rounded-card` 10px, `rounded-full`, `rounded-none` (side forms fine) |
| Shadow | `shadow-card`, `shadow-popover`, `shadow-none` |
| Leading / tracking | `leading-none`; `tracking-wide` (0.04em, uppercase meta labels) only |
| Spacing, layout | Tailwind's numeric spacing scale, flex/grid/position/sizing/overflow, `opacity-*`, transitions. Arbitrary values on layout properties only (plan section 3, rule 9). |

`cn()` (`web-client/lib/utils.ts`) merges classes with tailwind-merge, which only knows Tailwind's
default scales. Every custom text, radius and shadow name above is registered there; an unregistered
`text-meta` reads as a colour, and `cn()` drops whichever of the size or the colour comes first. Add a
new name to `globals.css` and `lib/utils.ts` in the same change; the guard checks the two agree.

Dark mode lives only in the token file: no `dark:` classes in components. The shadcn colour and
radius aliases (`secondary`, `popover`, `card-foreground`, `accent-foreground`, the derived
`rounded-md`/`lg`/`xl`/`2xl`) were deleted in Phase 4; the theme reset means they no longer exist.
The guard's `!`-prefixed (important) classes are checked too: `!text-xs` is reported like `text-xs`.

## shadcn components, on the vocabulary

All eleven files reach zero guard findings. Heights are the compact density: rows are 28px
(`h-7`, `--row`).

| Component | Variants | Sizes / notes |
| --- | --- | --- |
| `Button` (`button.tsx`) | `default` (primary), `outline` (`bg-card`, `border-input`), `ghost`, `destructive` (destructive text, `border-destructive-border`, hover `bg-destructive-subtle`), `warning` (`border-warning-border`, `bg-warning-subtle`, `text-warning`), `link` (`text-brand-text`, underlined) | `default` h-7, `sm` h-6 + `text-meta`, `icon` size-7, `icon-sm` size-6. Focus: `ring-2 ring-ring`. |
| `Badge` (`badge.tsx`) | `default` (muted fill, muted text), `brand`, `success`, `warning`, `destructive` (each `-subtle` fill + matching text) | `rounded-sm`, `text-meta`, `font-medium`. |
| `Input` (`input.tsx`) | — | h-7, `rounded-control`, `border-input`, `bg-card`; focus `border-brand` + `ring-2 ring-ring`; invalid `border-destructive`; disabled `bg-muted`. |
| `Select` (`select.tsx`) | — | Trigger h-7 (`h-6` at `sm`), as `Input`; content `bg-card rounded-card shadow-popover border-border`; items `rounded-control`, highlight `bg-accent`, destructive item `text-destructive` on `bg-destructive-subtle`. |
| `Switch` (`switch.tsx`) | — | Track off `bg-input`, on `bg-primary`; thumb `bg-background`. |
| `Dialog` / `AlertDialog` (`dialog.tsx`, `alert-dialog.tsx`) | — | Overlay `bg-overlay`; content `bg-card rounded-card shadow-popover border-border`; title `text-body font-semibold`. |
| `Popover` (`popover.tsx`) | — | `bg-card rounded-card shadow-popover border-border`. |
| `DropdownMenu` (`dropdown-menu.tsx`) | item `variant="destructive"` | Content as `Popover`; items `rounded-control`, highlight `bg-accent`; destructive item `text-destructive`, highlight `bg-destructive-subtle`. |
| `Tooltip` (`tooltip.tsx`) | — | `bg-primary text-primary-foreground rounded-control text-meta`. |
| `Spinner` (`spinner.tsx`) | — | `border-2 border-current border-t-transparent`, `animate-spin`. |

### Transitional aliases (removed as call sites migrate, Phases 2–3)

Still accepted so unmigrated call sites typecheck, with no new uses:

- `Button`: `secondary` (≈ `outline`), sizes `xs` (≈ `sm`) and `icon-xs` (≈ `icon-sm`).
- `Badge`: `outline`, `secondary` (≈ `default`).

## Primitives (plan section 4.4)

Added for patterns that repeat; style them only with the vocabulary above.

| Primitive | Props | Look |
| --- | --- | --- |
| `Notice` (`notice.tsx`) | `tone: 'info' \| 'warning' \| 'destructive' \| 'success'`, optional `icon`, `title`, `action`, children | `bg-{tone}-subtle border border-{tone}-border rounded-card`; `info` uses `brand`. There is no `--success-border` token, so a success notice keeps a `border-border` edge. Title `text-ui font-medium`, body `text-ui`. |
| `Chip` (`chip.tsx`) | `variant: 'default' \| 'warning' \| 'brand'`, `asChild` | h-6, `rounded-full`, `text-meta font-medium`, `border-border`; `warning`/`brand` swap text and border colour, no fill. |
| `StatusDot` (`status-dot.tsx`) | `tone: 'brand' \| 'success' \| 'warning' \| 'destructive' \| 'off'`, `pulse?` | `size-1.5 rounded-full`; `off` is `bg-input`; `pulse` uses the `.t2-breathe` class in `globals.css`. |
| `Kbd` (`kbd.tsx`) | `children` | `rounded-sm border border-border text-meta px-1`. |
| `SectionHeading` (`section-heading.tsx`) | `label`, optional `description` | `text-meta font-medium uppercase tracking-wide text-muted-foreground`; description follows on the same line in normal case. |

## Seeing the system

`pnpm dev:web` then open `/dev/ui-gallery` (development only; 404 in production): every token
swatch, the type/radius/shadow scales, and every component and primitive above in light and
dark side by side (`app/dev/ui-gallery/page.tsx`).

## Rules for changes here

- A new colour, size, radius or shadow needs a token in `globals.css` **and** a plan decision —
  never a value chosen for one component (the guard's `why`/`fix`/`avoid` in
  `scripts/gates/rules.mjs` says the same).
- `components/ui/` must stay at zero `web-ui-tokens` findings; no baseline entries for this folder.
- Per-PR screens: `tests/web-client/browser/ui-snapshots.capture.ts` (plan section 4.7).
