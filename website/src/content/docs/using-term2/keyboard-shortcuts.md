---
title: Keyboard Shortcuts
description: Keyboard shortcuts for input, approvals, menus, and tasks.
---

## Composer & Input Shortcuts

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Enter` | Composer (idle) | Submit prompt to model. |
| `Shift + Enter` | Composer (idle) | Insert a newline in terminals that send a supported newline sequence (including the Alt+Enter sequence). |
| `Enter` | Composer (active turn) | Send an instruction with the next model request in the current turn. |
| `Alt + Enter` / `Esc + Enter` | Composer (active turn) | Queue prompt to execute after the current turn completes. |
| `@` | Composer | Open interactive file / path completion menu. |
| `!` prefix | Composer (empty) | Enter direct shell mode. Prompt turns red (`! `). |
| `Backspace` | Composer (empty `!`) | Exit direct shell mode back to normal prompt. |
| `/` | Composer (start of line) | Open interactive slash commands menu. |
| `Ctrl + O` | Composer | Open interactive model picker menu. |
| `Ctrl + T` | Composer | Open reasoning effort selection menu. |
| `Ctrl + G` | Global / Composer | Toggle Background Task Manager. |
| `Escape` | Composer | First press shows an Escape hint; a second press clears typed text. With an empty composer during a turn, double Escape interrupts the turn. |
| `Up` / `Down` | Composer (empty) | Navigate input history (or queued messages if any are pending). |
| `Ctrl + U` | Composer | Delete from the cursor back to the start of the current line. |
| `Ctrl + C` | Global | Clear the draft first, or interrupt the active turn when the draft is empty. Press again within 2 seconds to exit with the usage summary. |

## Transcript Shortcuts

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Page Up` / `Ctrl + ↑` | Overflowing live transcript | Snapshot the visible output so streaming tokens and new rows cannot move the reading position. |
| `Page Down` / `Ctrl + ↓` | Scrolled transcript | Move toward newer output; at the newest line, return to live output. |
| `Escape` | Scrolled transcript | Return to live output without changing the composer draft. |

## Approval Prompt Shortcuts

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `y` / `n` | Ordinary tool approval (not Docker host control, not a question) | Allow once / reject. `n` followed by text uses that text as the rejection reason. |
| `1`–`9` | Ordinary tool approval | Selects the first choice (allow once) or the Deny/Reject choice. Other choices, including persistent grants, use arrow keys and `Enter`. |
| `↑` / `↓` and `Enter` | Docker host-control approval | Navigate and select. A number key selects Deny only. |
| `Escape` | Rejection Prompt | Cancel rejection reason prompt. |
| `Enter` | Rejection Prompt | Submit rejection reason to model. |

## Interactive Menu Shortcuts

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Up` / `Down` | Any Menu | Navigate menu list items. |
| `Enter` | Any Menu | Select highlighted item. |
| `Escape` | Any Menu | Close menu or go back to parent menu. |
| `Ctrl + A` / `Ctrl + E` | Menu text input | Move the cursor to the start / end of the input. |
| `Ctrl` or `Alt` + `Left` / `Right` | Any Menu | Move the cursor backward / forward by one word. |
| `Alt + B` / `Alt + F` | Any Menu | Move the cursor backward / forward by one word. |
| `Ctrl + R` | Model Menu | Refresh provider model catalog from API (bypass cache). |
| `Ctrl + F` | Model Menu | Toggle model as a favorite (`agent.favoriteModels`). |
| `Ctrl + N` | Model Menu (Favorites) | Assign a short nickname to the selected model (`agent.modelNicknames`). |
| `Ctrl + D` | Settings Menu | Reset highlighted setting to its default value. |

## Background Task Manager Shortcuts (`Ctrl+G`)

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Ctrl + G` or `Escape` | Task Manager | Close the task manager. |
| `Up` / `Down` | Task Manager | Navigate background and foreground tasks. |
| `Enter` | Task Manager | Inspect task details. |
| `b` + `Enter` | Task Manager (Foreground) | Move highlighted foreground task to background. |
| `x` + `Enter` | Task Manager (Background) | Request stop on highlighted background task. |

## Queue Editing Shortcuts

| Shortcut | Context | Action |
| :--- | :--- | :--- |
| `Up` (on empty input) | Composer | Focus pending queued message list. |
| `e` or `Enter` | Queue Item | Pull selected queued item back into composer for editing. |
| `d` | Queue Item | Delete / retract selected queued message. |
| `Escape` | Queue Item | Exit queue selection. |
