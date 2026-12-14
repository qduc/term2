import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// tailwind-merge only knows Tailwind's default scales. Without these lists it reads `text-meta`
// as a text colour, so `cn('text-meta text-muted-foreground')` silently drops the size (and the
// reverse order drops the colour); `rounded-control rounded-card` would both survive instead of the
// later one winning. Every custom text, radius and shadow name in globals.css's @theme block must be
// listed here; scripts/gates/web-ui-tokens.mjs checks it.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['meta', 'ui', 'body', 'title', 'code'],
      radius: ['control', 'card'],
      shadow: ['card', 'popover'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
