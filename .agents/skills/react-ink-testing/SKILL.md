---
name: react-ink-testing
description: >
  Guide for writing temporary React Ink CLI component tests in Term2 using
  ink-testing-library and Vitest. Use when writing a temporary probe for an Ink
  component or hook (useInput, useFocus, useApp, useStdin). For input-ownership
  and transition races, use terminal-input-ownership.
---

# React Ink Component Testing (Term2)

During the evidence-driven development experiment, Ink component tests are
**temporary**: write them under `tests/` to verify a change, run them via
`pnpm test path/to/tmp.test.ts`, then delete them before committing.
`scripts/check-no-unit-tests.mjs` rejects committed unit tests. Permanent TUI
tests drive the built CLI in `tests/cli/*.e2e.test.ts` (see the `testing` skill).

`ink` (v7), `vitest`, and `ink-testing-library` are already installed. Always
run Vitest with `NODE_ENV=test` (the `pnpm test` script sets it; React's
production build lacks `act`).

## Core API (`ink-testing-library`)

```tsx
import React from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';

const { lastFrame, frames, rerender, unmount, stdin, stderr } = render(<MyComponent />);
```

- `lastFrame()` / `frames` — latest or all rendered terminal strings (contain ANSI codes; prefer `.toContain()` or strip ANSI for exact equality).
- `rerender(<El />)` — re-render with updated props.
- `stdin.write(str)` — simulate keyboard input (see [`references/escape-codes.md`](references/escape-codes.md) for key sequences).
- `unmount()` / `stderr.lastFrame()` — verify clean teardown with no stderr noise.

## Common Ink gotchas

- **Async `useEffect` updates:** Initial render and `useLayoutEffect` are synchronous, but `useEffect` callbacks that update state settle on the next microtask/macrotask tick. Flush microtasks (`await Promise.resolve()`) or wrap input in React's `act()` when needed.
- **Fake timers:** Use `vi.useFakeTimers()` / `vi.advanceTimersByTime(ms)` and restore with `vi.useRealTimers()` in `afterEach`.
- **Multiple `useInput` hooks:** Every mounted `useInput` receives all stdin bytes. Use the `terminal-input-ownership` skill when testing overlay/modal handoffs, Escape/double-Escape, or bracketed paste.
- **Passive effect timing:** Ink draws a newly mounted component at commit, then subscribes `useInput` in a passive effect. Sending input immediately after render without letting effects flush can drop the key.
- **Theme/skin boundaries:** Components use `useTheme()` and `useSkin()`, never raw color literals (`tests/guards/no-raw-colors.guard.test.ts` enforces this).
