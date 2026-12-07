---
name: terminal-input-ownership
description: Diagnose and design keyboard input ownership in React Ink terminal user interfaces. Use when Escape or double-Escape behaves incorrectly, text remains after a menu closes, keys are dropped or handled twice during view transitions, modal and editor input conflict, cursor state is lost across remounts, or an interactive terminal boundary misbehaves. For temporary Ink component tests, use react-ink-testing.
---

# Terminal input ownership (React Ink)

Model keyboard behavior as an event-routing problem over authoritative state — never infer ownership from whichever view is rendered, because Ink draws at commit and subscribes `useInput` in a passive effect.

## Core invariants

1. **Priority order:** Signal keys (`Ctrl-C`, `Ctrl-D`) belong to the root unconditionally (no overlay may capture them) > modal/approval prompt > menu/picker/dialog > editor.
2. **Authoritative state:** Keep editor text, cursor position, and overlay stack in one controller/store. Components are projections; never let a stale component-local closure overwrite controller state across a remount.
3. **Transition boundary outside React:** Subscribe once at the controller/store level (or above every surface that can remount) for handoff-sensitive keys so a keypress arriving between overlay-stack update and child `useInput` subscription is not dropped. Read the current snapshot, not a render-time closure.
4. **Single-consumer dispatch:** Every mounted `useInput` receives all stdin bytes. Route handlers through one dispatch that stops at the first consumer; controller-level fallbacks run **only** when no view handler consumed the key. Idempotency is not enough — an idempotent close still pops two stacked overlays on one Escape.
5. **Explicit, atomic close semantics:** Couple stack pops with buffer and cursor effects in one typed transition (e.g. root command overlay clears trigger text; nested picker restores parent text and cursor; modal leaves editor untouched). Never scatter buffer cleanup across view-unmount callbacks.
6. **Terminal encoding & bracketed paste:** Ink can deliver rapid `ESC ESC` as one chunk or metadata+Escape; test both `stdin.write` and raw chunking, keep double-Escape timing in a mutable ref with one centralized window constant, and keep single-Escape independent. Detect bracketed paste (or multi-byte paste chunks) and route directly to the editor as literal text, bypassing Escape/gesture detection.

## Debugging & boundary tests

- **Intermittent races:** Log `{snapshot, chosenOwner, transition, consumed}` at the ownership decision point and diff passing vs failing runs rather than hunting a deterministic key sequence.
- **Common signatures:**
  - *First Escape does nothing:* effect-timed listener or stale closure.
  - *One Escape closes two overlays:* multiple consumers or fallback firing alongside view handler.
  - *Command text stays / cursor jumps on close:* missing atomic close policy or remount echoing stale local state.
  - *Paste triggers Escape/clear:* paste chunks entering gesture detection.
- **Regression matrix:** Test root close, nested close (exact parent text + cursor restore), Escape during open/close handoffs, two ESC bytes in one chunk, single ESC not double-consumed, ESC inside bracketed paste, and `Ctrl-C` during an open or transitioning overlay.
