# Decisions to get right on the first build

The first two examples show how an early design can pass its tests and
still put work on the user. Predict the failure in your own product before
choosing a layout. The remaining cases explain specific trade-offs.
Borrow the reasoning. Your audience determines the visual language.

## Can I recognize the right item before I open it?

The first Term2 Web sidebar showed workspace names, event counts and
creation times. Four chats in one workspace could all read “atlas session.”
A redesign added search and another simplified the typography. The names
could still repeat. Only the open chat knew its first message. Later the
list could use a saved title before opening a chat.

**Design it in.** Put several plausible siblings side by side. What would
someone remember about the right one? Supply that detail in the list data.
Check a narrow view where two names start the same way. Let people reach
the difference before they act. Stable internal identity and a useful
visible description solve different problems.

## Which facts belong together, and which controls can wait?

Early Branchwork placed the repository on one edge and the checked-out
branch on the other. History always showed author, path and date fields.
The desktop version grew a sidebar with several unrelated groups expanded.
The later layout paired branch and repository, grouped occasional tools and
gave the patch uninterrupted height. The visible path to daily work got
shorter even as the product gained capabilities.

**Design it in.** Arrange the facts needed for one decision so they can be
read together. Draw the default screen without the occasional controls.
Add back a clear route to each needed action. Keep a visible cue if a
hidden filter, selection or setting still changes the result.

**A counterexample to removing status.** Three quilt editors each restored
a design after reload. Only one kept “Saved locally” visible on a phone.
That small cue answered “Can I close this now?” Try the narrow view during
a save, after success and after failure. Preserve the information people
need to decide whether it is safe to leave.

## What should stand out from across the room?

**Term2, Models.** Grouping seven helper settings into four rows left every
chip, dropdown and Reset competing with the chosen models. The owner preferred
a summary over quieter versions of the same controls. Aligning the model names
in one stronger column made comparison possible. Provider and effort remained
visible. Only the selected list opened its editor.

**Boundary.** A setting people adjust constantly deserves direct manipulation.
A later pass kept single values editable in one click and added a visible cue
for touch. Compare the time to identify a value with the effort to change it.
If all values differ from defaults, try showing the actual defaults instead
of repeating “Modified”.

## What should the user do when blocked?

**Branchwork, blocked Merge.** The owner found early mockups wordy. The
original dialog showed a blocker, an outcome, references and a diff together.
The available way forward looked like Cancel. The accepted design put the
target in the heading, gave the blocker one line, kept Merge visibly disabled
and emphasized Review Local Changes. Detailed review returned when actionable.

**Boundary.** Removing words alone could hide the consequence. Ask someone
what is blocked, which object would change and how to proceed. Test that the
blocked action cannot write. A risky operation still needs review.

## What job does each entry point promise?

**Term2, folders.** Seven entrances led to a dialog mixing adding, switching
and managing. Restyling had preserved the overlap. A saved-folder menu
supported quick switching, a breadcrumb revealed the current folder and a
browser added a new folder. A draft had to survive the switch.

**Boundary.** Keyboard shortcuts and a command palette can be valuable
alternate routes. Inventory each trigger, its implied promise, actual
destination and state on return. Retire duplicate work while preserving
access in collapsed layouts and restricted modes.

## What moves when the state changes?

**Branchwork, Local Changes.** Placing the commit message below the files
returned vertical space to the patch. A later rewrite brought back a five-pixel
shift when checkboxes appeared. A still image of either state could look fine.

**Boundary.** Test the transition. Compare the same icon's position in both
directions. Keep the next object easy to reach without moving a destructive
target under a repeated click. When a filter hides staged files, state the true
commit scope even if that adds a line.

**A related failure in a repair log.** On a phone, adding two jobs worked
at an ordinary pace. Saving one and immediately starting another left a
blank dialog. The first close event removed the second form. If work can
outlive a view, start the next action before the previous one finishes.
Once it settles, check the active item, draft, focus and saved result.

**Try the same judgment elsewhere.** Preview one photo in a batch of eight.
Will Export save one or eight? Read the label before clicking, then count the
files. If the preview changes but the whole batch still exports, keep “Export
8 photos” steady. If the selection narrows the export, update the count.

## What gives the product its own character?

**Term2, visual direction.** A single accent had grown into 35 variations.
The owner compared the same chat in three treatments. Holding the layout
steady exposed the effect of teal versus monochrome. Keeping density, corners
and accent fixed isolated cool versus neutral grays. The owner mixed neutral
surfaces with indigo cues, compact rows and crisp corners. The primary action
stayed dark while links gained color. A longer chat title fit in the same
sidebar. Agents could then give those roles shared styles and check for drift.

**When the direction is unclear.** Render the same task at the same size
with a different type scale, density or surface treatment. Look for a
concrete gain, such as a title becoming recognizable or a safer action
becoming easier to find. Check what got harder. Combine the best choices
and carry them into another state before settling on a style.

**Boundary.** Changing the palette would never have fixed the competing
editors in the first case. Start by hiding the logo. Which element still
belongs unmistakably to this product? A trail planner might give the route
and elevation profile pride of place. If a generic activity chart occupies
that space, try the real route before adding more decoration. Keep expressive
imagery, color or motion when it makes the work recognizable or memorable.

## When the owner gives a reference

Ask what a person can do in that product without stopping to think. For
example, a developer browsing commits can inspect a file, open it and return
to the same row. Borrow that continuity. In a gallery the equivalent may be
returning to the same image and scroll position. Applying the Git client's
compact columns to the gallery would miss the reason for the reference.

Use [the UI workflow](../.agents/skills/ui-craft/SKILL.md) to try alternatives.
A useful review question is “Which version lets you spot the affected files
before committing?” Follow with “What is harder in that version?” A preference
is evidence about this task and audience. Keep the exception visible.
