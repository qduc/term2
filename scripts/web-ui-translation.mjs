// The web UI token translation tables (docs/plans/web-client/web-ui-token-system.md, sections 5.1-5.3),
// in one place so the guard's suggestions (scripts/gates/web-ui-tokens.mjs) and the codemod
// (scripts/web-ui-codemod.mjs) cannot drift apart. Pure helpers, no I/O.
//
// Result shapes for one class token:
//   { action: 'replace', to: '<class>' }   rewrite the token (variant prefixes are re-added by the caller)
//   { action: 'delete' }                   remove the token from the string
//   null                                   unmapped: residue if the guard would flag it, silent otherwise

// Colour families the tables name (section 5.1). The guard flags every Tailwind palette; the
// codemod maps only these.
export const FAMILIES = {
  grey: ['zinc', 'neutral', 'gray', 'slate', 'stone'],
  brand: ['teal', 'sky', 'blue', 'cyan', 'indigo', 'violet'],
  warning: ['amber', 'yellow', 'orange'],
  destructive: ['red', 'rose'],
  success: ['emerald', 'green', 'lime'],
};

const ALL_PALETTE = [
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'rose',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
];

// Token (CSS variable) names of the vocabulary, for the rules that treat a token like a colour.
const TOKEN_NAMES = [
  'background',
  'sidebar',
  'card',
  'muted',
  'accent',
  'selected',
  'border',
  'input',
  'foreground',
  'muted-foreground',
  'primary',
  'primary-foreground',
  'brand',
  'brand-text',
  'brand-subtle',
  'brand-border',
  'success',
  'success-subtle',
  'warning',
  'warning-subtle',
  'warning-border',
  'destructive',
  'destructive-subtle',
  'destructive-border',
  'ring',
  'overlay',
];

const COLOUR_PREFIXES = new Set([
  'bg',
  'text',
  'border',
  'ring',
  'fill',
  'stroke',
  'outline',
  'decoration',
  'accent',
  'caret',
  'divide',
  'from',
  'via',
  'to',
  'shadow',
]);

const RETIRED_ALIASES = new Set([
  'secondary',
  'secondary-foreground',
  'popover',
  'popover-foreground',
  'card-foreground',
  'accent-foreground',
]);

const LAYOUT_ARBITRARY = new Set([
  'w',
  'h',
  'size',
  'min-w',
  'min-h',
  'max-w',
  'max-h',
  'basis',
  'grid-cols',
  'grid-rows',
  'col-span',
  'row-span',
  'z',
  'inset',
  'inset-x',
  'inset-y',
  'inset-s',
  'inset-e',
  'top',
  'right',
  'bottom',
  'left',
  'translate-x',
  'translate-y',
  'translate-z',
  'transition',
  'duration',
  'ease',
  'delay',
  'origin',
]);

export const TEXT_SIZE_TOKENS = new Set(['text-meta', 'text-ui', 'text-body', 'text-title', 'text-code']);

// An opacity modifier, numeric or bracketed: /50 or /[0.06].
const OP = String.raw`(?:\/\d{1,3}|\/\[[^\]]*\])?`;

/** Split a class token into its variant prefixes and its base: `hover:dark:bg-zinc-50/50` ->
 *  variants ['hover', 'dark'], base 'bg-zinc-50/50'. Colons inside brackets (data-[a=b]:,
 *  has-[&:hover]:) do not split. */
export function splitToken(token) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of token) {
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
    if (ch === ':' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  const base = parts.pop() ?? '';
  return { variants: parts, base };
}

/** { prefix, name, shade, opacity } for `bg-zinc-500/50`-style bases, else null. `name` is the
 *  palette name alone (`zinc`), never the utility prefix. */
function paletteShade(base) {
  const match = base.match(/^([a-z]+)-([a-z]+)-(\d{2,3})((?:\/\d{1,3})|(?:\/\[[^\]]*\]))?$/u);
  return match ? { prefix: match[1], name: match[2], shade: Number(match[3]), opacity: match[4] ?? '' } : null;
}

const familyOf = (name) => Object.entries(FAMILIES).find(([, list]) => list.includes(name))?.[0];

const isTokenName = (name) => TOKEN_NAMES.includes(name);

/** The guard categories of section 3 for one base token, in the plan's order. Returns the first
 *  category that matches; a `dark:` variant is the guard's separate finding. */
export function classifyBase(base) {
  if (/^text-(xs|sm|base|lg|xl|[2-9]xl)$/u.test(base) || /^text-\[/u.test(base)) return 'off-scale-text';
  if (/^rounded$/u.test(base)) return 'off-scale-radius';
  if (/^rounded(-[a-z]{1,2})?-(xs|md|lg|xl|[2-4]xl)$/u.test(base) || /^rounded(-[a-z]{1,2})?-\[/u.test(base))
    return 'off-scale-radius';
  if (/^shadow$/u.test(base) || /^shadow-(2xs|xs|sm|md|lg|xl|[2-9]xl|inner)$/u.test(base) || /^shadow-\[/u.test(base))
    return 'off-scale-shadow';
  {
    const [prefix, ...rest] = base.split('-');
    // shadow-popover is vocabulary; the alias check is for colour utilities only.
    if (prefix !== 'shadow' && COLOUR_PREFIXES.has(prefix) && RETIRED_ALIASES.has(rest.join('-')))
      return 'retired-token';
  }
  {
    const prefix = base.split('-')[0];
    if (COLOUR_PREFIXES.has(prefix)) {
      const s = paletteShade(base);
      if (s && ALL_PALETTE.includes(s.name)) return 'raw-colour';
      if (
        /^(bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|divide)-(white|black)(\/\d{1,3}|\/\[[^\]]*\])?$/u.test(
          base,
        )
      )
        return 'raw-colour';
      if (/#|rgba?\(|oklch\(|hsla?\(|color-mix/u.test(base)) return 'raw-colour';
    }
  }
  {
    const prefix = base.split('-')[0];
    if (COLOUR_PREFIXES.has(prefix) && base.includes('/')) return 'colour-opacity';
  }
  if (/^leading-/u.test(base) && base !== 'leading-none') return 'type-detail';
  if (/^tracking-/u.test(base) && base !== 'tracking-wide') return 'type-detail';
  if (/^font-(thin|extralight|light|bold|extrabold|black)$/u.test(base)) return 'type-detail';
  {
    const match = base.match(/^([a-z][a-z0-9-]*)-\[.*\]$/u);
    if (match && !LAYOUT_ARBITRARY.has(match[1]) && !base.includes('var(')) return 'arbitrary-visual';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Light mapping (section 5.1). `ctx` carries what the tables need from the string:
//   file                  repo-relative path (file-specific rows of section 5.2)
//   lightVariants         variant prefixes of this token without `dark`
//   hasDarkTwin(lightVariants, prefix, shades)  a dark: twin with that prefix and shade exists
//   hasTextSize           the string carries a text-size token after mapping (set by the caller)

const pal = (names) => `(?:${names.join('|')})`;
const GREY_PAL = pal(FAMILIES.grey);
const BRAND_PAL = pal(FAMILIES.brand);
const WARN_PAL = pal(FAMILIES.warning);
const DESTR_PAL = pal(FAMILIES.destructive);
const SUCC_PAL = pal(FAMILIES.success);

/** An opacity modifier as a percentage: '/50' -> 50, '/[0.08]' -> 8. */
function opacityPct(op) {
  if (!op) return null;
  const inner = op.startsWith('/[') ? op.slice(2, -1) : op.slice(1);
  const n = Number(inner);
  return Number.isFinite(n) ? (n <= 1 ? Math.round(n * 100) : n) : null;
}

/** Maps a light (non-dark) base token. Returns { action, to } or null (residue). */
export function mapLightBase(base, ctx) {
  const s = paletteShade(base);
  const family = s ? familyOf(s.name) : undefined;
  const prefix = base.split('-')[0];
  const plain = ctx.lightVariants.length === 0;
  const replace = (to) => ({ action: 'replace', to });
  const whiteBlack =
    /^(bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|divide)-(white|black)(\/|$)/u.test(base);

  // --- greys (zinc, neutral, gray, slate, stone) and white/black ---
  if (family === 'grey' || whiteBlack) {
    if (new RegExp(`^text-(?:${GREY_PAL})-(950|900|800|700)$`, 'u').test(base)) return replace('text-foreground');
    if (new RegExp(`^text-(?:${GREY_PAL})-(600|500|400|300)$`, 'u').test(base)) return replace('text-muted-foreground');
    if (base === 'text-white') {
      // Only with its dark twin: text-white + dark:text-{900,950} is text-primary-foreground;
      // a lone text-white is a decision for Appendix B.
      return ctx.hasDarkTwin(ctx.lightVariants, 'text', [900, 950]) ? replace('text-primary-foreground') : null;
    }
    if (prefix === 'bg') {
      if (new RegExp(`^bg-(?:${GREY_PAL}|white)-(800|900|950)$`, 'u').test(base))
        return ctx.hasDarkTwin(ctx.lightVariants, 'bg', [50, 100]) ? replace('bg-primary') : null;
      if (new RegExp(`^bg-(?:${GREY_PAL})-(50|100)${OP}$`, 'u').test(base))
        return plain ? replace('bg-muted') : replace('bg-accent');
      if (new RegExp(`^bg-(?:${GREY_PAL})-200$`, 'u').test(base)) return replace('bg-selected');
      if (new RegExp(`^bg-(?:${GREY_PAL})-(300|400)$`, 'u').test(base)) return replace('bg-input');
      if (/^bg-white(?:\/\d{1,3}|\/\[[^\]]*\])?$/u.test(base)) return replace('bg-card');
      if (/^bg-black\/(5|10|15|20)$/u.test(base) && !plain) return replace('bg-accent');
      if (/^bg-black\/(\d{1,2})$/u.test(base)) {
        const pct = Number(base.split('/')[1]);
        if (pct >= 30 && pct <= 60) return replace('bg-overlay'); // the plan's range {30…60}
      }
    }
    if (new RegExp(`^border-(?:${GREY_PAL}|white)-(100|200)$`, 'u').test(base)) return replace('border-border');
    if (new RegExp(`^ring-(?:${GREY_PAL})-(100|200)$`, 'u').test(base)) return replace('ring-border');
    if (new RegExp(`^border-(?:${GREY_PAL})-(300|400)$`, 'u').test(base)) return replace('border-input');
    if (new RegExp(`^accent-(?:${GREY_PAL})-(900|950)$`, 'u').test(base)) return replace('accent-primary');
    if (base === 'bg-[#f7f7f8]') return replace('bg-sidebar');
    return null;
  }

  // --- brand (teal, sky, blue, cyan, indigo, violet) ---
  if (family === 'brand') {
    if (new RegExp(`^text-(?:${BRAND_PAL})-(500|600|700|800|900|950)${OP}$`, 'u').test(base))
      return replace('text-brand-text');
    if (new RegExp(`^text-(?:${BRAND_PAL})-400${OP}$`, 'u').test(base))
      return ctx.hasDarkTwin(ctx.lightVariants, 'text', [100, 200, 300, 400])
        ? replace('text-brand-text')
        : replace('text-brand');
    if (prefix === 'bg') {
      if (new RegExp(`^bg-(?:${BRAND_PAL})-(50|100)$`, 'u').test(base)) return replace('bg-brand-subtle');
      if (s.opacity && new RegExp(`^bg-(?:${BRAND_PAL})-(400|500)${OP}$`, 'u').test(base)) {
        const pct = opacityPct(s.opacity);
        return pct !== null && pct >= 5 && pct <= 25 ? replace('bg-brand-subtle') : null;
      }
      if (new RegExp(`^bg-(?:${BRAND_PAL})-950${OP}$`, 'u').test(base) && s.opacity) return replace('bg-brand-subtle');
      if (new RegExp(`^bg-(?:${BRAND_PAL})-(500|600)$`, 'u').test(base)) return replace('bg-brand');
    }
    if (prefix === 'border')
      return replace(
        ctx.lightVariants.some((v) => v === 'focus' || v === 'focus-visible') ? 'border-brand' : 'border-brand-border',
      );
    if (prefix === 'ring') return replace('ring-ring');
    if (prefix === 'decoration') return replace('decoration-brand-text');
    return null;
  }

  // --- warning (amber, yellow, orange) ---
  if (family === 'warning') {
    if (new RegExp(`^text-(?:${WARN_PAL})-(500|600|700|800)${OP}$`, 'u').test(base)) return replace('text-warning');
    if (new RegExp(`^text-(?:${WARN_PAL})-(900|950)${OP}$`, 'u').test(base)) return replace('text-foreground');
    if (prefix === 'bg') {
      if (new RegExp(`^bg-(?:${WARN_PAL})-(50|100)${OP}$`, 'u').test(base)) return replace('bg-warning-subtle');
      if (new RegExp(`^bg-(?:${WARN_PAL})-(400|500)${OP}$`, 'u').test(base) && s.opacity) {
        const pct = opacityPct(s.opacity);
        return pct !== null && pct >= 5 && pct <= 25 ? replace('bg-warning-subtle') : null;
      }
      if (new RegExp(`^bg-(?:${WARN_PAL})-500$`, 'u').test(base)) return replace('bg-warning');
      // bg-{600,700} filled buttons and anything darker: residue, Appendix B (Button variant="warning").
      return null;
    }
    if (prefix === 'border') return replace('border-warning-border');
    if (prefix === 'ring') return replace('ring-warning-border');
    return null;
  }

  // --- destructive (red, rose) ---
  if (family === 'destructive') {
    if (new RegExp(`^text-(?:${DESTR_PAL})-(500|600|700|800|900)$`, 'u').test(base)) return replace('text-destructive');
    if (prefix === 'bg') {
      if (new RegExp(`^bg-(?:${DESTR_PAL})-(50|100)${OP}$`, 'u').test(base)) return replace('bg-destructive-subtle');
      if (new RegExp(`^bg-(?:${DESTR_PAL})-500${OP}$`, 'u').test(base) && s.opacity) {
        const pct = opacityPct(s.opacity);
        return pct !== null && pct >= 5 && pct <= 20 ? replace('bg-destructive-subtle') : null;
      }
      if (new RegExp(`^bg-(?:${DESTR_PAL})-500$`, 'u').test(base)) return replace('bg-destructive');
      return null;
    }
    if (prefix === 'border') return replace('border-destructive-border');
    if (prefix === 'ring') return replace('ring-destructive-border');
    return null;
  }

  // --- success (emerald, green, lime) ---
  if (family === 'success') {
    if (new RegExp(`^text-(?:${SUCC_PAL})-\\d{2,3}$`, 'u').test(base)) return replace('text-success');
    if (prefix === 'bg') {
      if (new RegExp(`^bg-(?:${SUCC_PAL})-(50|100)$`, 'u').test(base)) return replace('bg-success-subtle');
      if (new RegExp(`^bg-(?:${SUCC_PAL})-500$`, 'u').test(base)) return replace('bg-success');
      if (new RegExp(`^bg-(?:${SUCC_PAL})-500${OP}$`, 'u').test(base)) return replace('bg-success-subtle');
    }
    return null;
  }

  // --- tokens with an opacity modifier (section 5.1, "Tokens with an opacity modifier") ---
  {
    const slash = base.indexOf('/');
    if (slash !== -1) {
      const root = base.slice(0, slash);
      const opacity = base.slice(slash + 1);
      if (root === 'bg-muted') return plain ? replace('bg-muted') : replace('bg-accent');
      if (root === 'text-foreground') return replace('text-foreground');
      if (root === 'text-muted-foreground') return replace('text-muted-foreground');
      if (root === 'bg-background') return replace('bg-background');
      if (root === 'ring-ring') return replace('ring-ring');
      if (root === 'ring-foreground' && opacity === '10') return replace('ring-border');
      if (root === 'border-foreground' && opacity === '10') return replace('border-border');
      if (root === 'bg-foreground' && opacity === '20') return replace('bg-input');
      if (root === 'bg-foreground' && opacity === '70') return replace('bg-overlay');
      if (root === 'bg-input') return replace('bg-muted');
      if (root === 'bg-destructive' && ['10', '20', '30'].includes(opacity)) return replace('bg-destructive-subtle');
      if (root === 'ring-destructive') return replace('ring-destructive-border');
      if (root === 'border-destructive') return replace('border-destructive-border');
      return null;
    }
  }

  // --- retired shadcn aliases ---
  if (base === 'bg-popover') return replace('bg-card');
  if (base === 'text-popover-foreground') return replace('text-foreground');
  if (base === 'text-card-foreground') return replace('text-foreground');
  if (base === 'text-accent-foreground') return replace('text-foreground');
  if (base === 'bg-secondary') return replace('bg-muted');
  if (base === 'text-secondary-foreground') return replace('text-foreground');
  return null;
}
/** Maps a dark: base token. `ctx.lightTwinMapped`: the light twin (same variants without `dark`,
 *  same utility prefix) exists and maps. Returns { action } or null (residue). */
export function mapDarkBase(base, ctx) {
  const prefix = base.split('-')[0];
  const s = paletteShade(base);
  const palette =
    (s !== null && ALL_PALETTE.includes(s.name)) ||
    /^(bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|divide)-(white|black)(\/|$)/u.test(base);
  const root = base.split('/')[0];

  // The dark-only decision the plan names: the token already changes in dark.
  if (base === 'border-white/10') return { action: 'delete' };
  // Any other dark: token class (a token name, with or without opacity) is deleted: the token
  // already changes in dark (section 5.1, last row).
  if (!palette && COLOUR_PREFIXES.has(prefix) && (isTokenName(root) || RETIRED_ALIASES.has(root)))
    return { action: 'delete' };
  // A palette or non-colour dark class whose light twin mapped: the twin row owns the decision.
  if (ctx.lightTwinMapped) return { action: 'delete' };
  return null;
}

// ---------------------------------------------------------------------------
// Section 5.2: type. Section 5.3: radius and shadow.

const TYPE_MAP = new Map([
  ['text-xs', 'text-meta'],
  ['text-[10px]', 'text-meta'],
  ['text-[10.5px]', 'text-meta'],
  ['text-[11px]', 'text-meta'],
  ['text-[11.5px]', 'text-meta'],
  ['text-[12px]', 'text-meta'],
  ['text-[12.5px]', 'text-meta'],
  ['text-[0.8rem]', 'text-meta'],
  ['text-sm', 'text-ui'],
  ['text-[13px]', 'text-ui'],
  ['text-base', 'text-body'],
  ['text-[15px]', 'text-body'],
  ['text-[0.86em]', 'text-code'],
  ['text-lg', 'text-body'],
  ['text-2xl', 'text-title'],
  ['font-bold', 'font-semibold'],
  ['tracking-wider', 'tracking-wide'],
  ['tracking-widest', 'tracking-wide'],
]);

const LEADING_DELETE = /^(leading-(4|5|6|snug|relaxed)|leading-\[1\.6\]|leading-\[1\.7\])$/u;

const RADIUS_MAP = new Map([
  ['rounded', 'rounded-sm'],
  ['rounded-xs', 'rounded-sm'],
  ['rounded-[1px]', 'rounded-sm'],
  ['rounded-[2px]', 'rounded-sm'],
  ['rounded-md', 'rounded-control'],
  ['rounded-lg', 'rounded-control'],
  ['rounded-[min(var(--radius-md),10px)]', 'rounded-control'],
  ['rounded-xl', 'rounded-card'],
  ['rounded-2xl', 'rounded-card'],
  ['rounded-3xl', 'rounded-card'],
  ['rounded-4xl', 'rounded-card'],
  ['rounded-[min(var(--radius-md),12px)]', 'rounded-card'],
]);

const SHADOW_DELETE = new Set(['shadow', 'shadow-xs', 'shadow-sm']);
const SHADOW_POPOVER = new Set(['shadow-md', 'shadow-lg', 'shadow-xl', 'shadow-2xl']);

/** Maps one token of a class string. `ctx` additionally carries:
 *   file                  repo-relative path
 *   hasDarkTwin(lightVariants, prefix, shades)
 *   lightTwinMappedFor(lightVariants, darkBase)
 *   hasTextSize           the string carries a text-size token after mapping (leading rows)
 * Returns { action, to } | null. */
export function mapToken(token, ctx) {
  const { variants, base } = splitToken(token);
  const dark = variants.includes('dark');
  const lightVariants = variants.filter((v) => v !== 'dark');

  if (dark) return mapDarkBase(base, { lightTwinMapped: ctx.lightTwinMappedFor(lightVariants, base) });

  // Section 5.3. The composer's own shadows are Appendix B's decision (shadow-card), so the
  // generic shadow rows do not apply in those two files.
  const composerFile = ctx.file.endsWith('shell/ChatDock.tsx') || ctx.file.endsWith('shell/Composer.tsx');
  if (!composerFile) {
    if (/^shadow-\[0_2px_6px/u.test(base) || /^shadow-\[0_12px_32px/u.test(base))
      return { action: 'replace', to: 'shadow-popover' };
    if (/^shadow-\[/u.test(base)) {
      const inner = base.slice('shadow-['.length, -1);
      return countLayers(inner) === 1 ? { action: 'delete' } : { action: 'replace', to: 'shadow-popover' };
    }
    if (SHADOW_DELETE.has(base)) return { action: 'delete' };
    if (SHADOW_POPOVER.has(base)) return { action: 'replace', to: 'shadow-popover' };
    if (/^backdrop-blur-\[/u.test(base)) return { action: 'delete' };
  }

  // Section 5.3 radius, including side forms (rounded-t-md -> rounded-t-control).
  {
    const side = base.match(/^rounded-([a-z]{1,2})-(.+)$/u);
    if (side) {
      const mapped = RADIUS_MAP.get(`rounded-${side[2]}`);
      if (mapped) return { action: 'replace', to: `rounded-${side[1]}-${mapped.slice('rounded-'.length)}` };
      if (/^rounded-[a-z]{1,2}$/u.test(base)) return { action: 'replace', to: `rounded-${side[1]}-sm` };
    } else if (RADIUS_MAP.has(base)) return { action: 'replace', to: RADIUS_MAP.get(base) };
  }

  if (base === 'border-[1.75px]') return { action: 'replace', to: 'border-2' };
  if (base === 'ring-[3px]') return { action: 'replace', to: 'ring-2' };

  // Section 5.2 type.
  if (base === 'text-xl')
    return ctx.file.endsWith('settings/SettingsPage.tsx') ? { action: 'replace', to: 'text-title' } : null;
  if (base === 'text-3xl' && variants.includes('sm')) return { action: 'delete' }; // the text-2xl row deletes it
  if (TYPE_MAP.has(base)) return { action: 'replace', to: TYPE_MAP.get(base) };
  if (base === 'tracking-tight') return { action: 'delete' };
  if (LEADING_DELETE.test(base)) return ctx.hasTextSize ? { action: 'delete' } : null;

  // Section 5.1 colours.
  return mapLightBase(base, { ...ctx, lightVariants });
}

/** Count the comma-separated layers of a shadow arbitrary value, ignoring commas inside
 *  functions (rgb(...), cubic-bezier(...)). */
function countLayers(inner) {
  let depth = 0;
  let layers = 1;
  for (const ch of inner) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) layers += 1;
  }
  return layers;
}

/** Translates one class string (the text of one literal or template part). Returns
 *  { rewritten, residue }: `rewritten` is null when nothing changed; `residue` lists the tokens
 *  the engine left unmapped that the guard would flag. */
export function translateString(text, file) {
  const tokens = text.split(/\s+/u).filter(Boolean);
  if (!tokens.length) return null;

  const parsed = tokens.map((token) => ({ token, ...splitToken(token) }));

  // A dark: twin of the light token being mapped: same variants without `dark`, same utility
  // prefix, one of `shades`.
  const hasDarkTwin = (lightVariants, prefix, shades) =>
    parsed.some((p) => {
      if (!p.variants.includes('dark')) return false;
      if (p.variants.filter((v) => v !== 'dark').join('|') !== lightVariants.join('|')) return false;
      if (p.base.split('-')[0] !== prefix) return false;
      const twin = paletteShade(p.base);
      return twin !== null && shades.includes(twin.shade);
    });

  const lightTwinMappedFor = (lightVariants, darkBase) => {
    const prefix = darkBase.split('-')[0];
    const twin = parsed.find(
      (p) =>
        !p.variants.includes('dark') &&
        p.variants.join('|') === lightVariants.join('|') &&
        p.base.split('-')[0] === prefix,
    );
    if (!twin) return false;
    const probe = buildCtx(false);
    const result = mapToken(twin.token, probe);
    return result !== null && result.action !== 'delete';
  };

  const buildCtx = (hasTextSize) => ({
    file,
    hasDarkTwin,
    lightTwinMappedFor,
    hasTextSize,
  });

  // First pass: everything except leading-*, which depends on whether a text size survives.
  const deferred = [];
  const results = new Map();
  for (const p of parsed) {
    if (LEADING_DELETE.test(p.base) && !p.variants.includes('dark')) {
      deferred.push(p);
      continue;
    }
    results.set(p.token, mapToken(p.token, buildCtx(false)));
  }
  const hasTextSize = parsed.some((p) => {
    if (p.variants.includes('dark')) return false;
    const { base } = p;
    if (TEXT_SIZE_TOKENS.has(base)) return true;
    const result = results.get(p.token);
    return result?.action === 'replace' && TEXT_SIZE_TOKENS.has(result.to);
  });
  for (const p of deferred) results.set(p.token, mapToken(p.token, buildCtx(hasTextSize)));

  const out = [];
  const residue = [];
  let touched = false;
  for (const p of parsed) {
    const result = results.get(p.token);
    if (result === null) {
      if (classifyBase(p.base) !== null) residue.push(p.token);
      out.push(p.token);
      continue;
    }
    touched = true;
    if (result.action === 'delete') continue;
    const prefix = p.variants.length ? `${p.variants.join(':')}:` : '';
    out.push(`${prefix}${result.to}`);
  }
  if (!touched) return { rewritten: null, residue };
  const rewritten = out.join(' ');
  return { rewritten: rewritten === text ? null : rewritten, residue };
}

/** The guard's suggested replacement for one token, best-effort from the section 5 tables. */
export function suggestForToken(token) {
  const { variants, base } = splitToken(token);
  const dark = variants.includes('dark');
  const lightVariants = variants.filter((v) => v !== 'dark');
  const result = mapToken(token, {
    file: '',
    hasDarkTwin: () => true,
    lightTwinMappedFor: () => true,
    hasTextSize: true,
  });
  if (result?.action === 'replace') {
    const prefix = lightVariants.length ? `${lightVariants.join(':')}:` : '';
    return `${prefix}${result.to}`;
  }
  if (result?.action === 'delete') return dark ? '(delete: the token changes in dark)' : '(delete)';
  return undefined;
}
