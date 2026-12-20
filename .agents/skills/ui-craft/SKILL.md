---
name: ui-craft
description: Use before planning or coding any user interface, including a new app's first feature, a new workflow, visual polish or an interaction change. Also use for design reviews and feedback about usability or appearance.
---

# Deliver a finished experience on the first handoff

Own the design review. The first version you show for use should be one you
would release to the intended audience. Respect an explicit request for a
sketch, prototype or critique. Scale the work to the change. A label fix
rarely needs a new composition.

## Design the result before choosing components

Read the brief, existing product conventions and [decisions](../../../docs/decisions.md).
For a new interface, use the [early examples](../../../docs/ui-judgment.md).
Decide these things yourself before coding. A few lines in your working
notes suffice.

1. **What deserves the screen?** Picture a specific person arriving. Name
   what they should recognize first, what they can do next and what proves it
   worked. Imagine them coming back tomorrow. What would they have to find,
   remember or redo? Specify the information needed to spare them that work.
2. **What does the finished screen look like?** Compose the actual content
   at a useful size. Choose one relevant reference and identify the decision
   it makes effortless. Sketch a distinct alternative if the structure is
   uncertain. Choose a direction and identify one tempting pattern it rules
   out. Follow the user's taste where known. Own reversible choices.
3. **What would make it unfit to ship?** Walk the first visit, real use,
   interruption and return. Include an awkward example that breaks the happy
   path. Trace what each action changes, how to tell similar items apart,
   and what happens when the operation fails. Design the data and recovery
   alongside the screen.

## Build the intended design from the start

- Use the product's own material to give it character. A field guide might
  lead with a specimen at a deliberate scale. A live instrument might use
  steady rows of aligned readings. If the logo disappeared, what would
  still belong unmistakably to this product?
- Set a consistent type hierarchy, spacing rhythm, alignment, surfaces and
  roles for color. Put related facts together. Use space before adding a
  container. Give imagery and motion a job. Check where a long name wraps.
- Give each visible control one predictable job. Keep frequent actions
  direct, occasional detail available and the next safe step prominent.
  Keep consequences visible. Retire displaced controls. Drop decoration,
  placeholder actions, tutorial prose and status readouts that do no work.
- Build the complete requested path. Include real content or an honest way
  to start empty. Confirm completion against the actual result. Preserve
  work when a save fails and give the user a way forward.

## Review it yourself before asking the owner

Open the running product from a clean start. For a new screen, capture and
**look at** the main task and the hardest relevant state at normal and
constrained sizes. Check the actual pane. Use disposable data. Keep useful
captures in `.handoff/` or equivalent private storage.

- **Look away and back.** At thumbnail size, does the intended subject win?
  At actual size inspect type, contrast, edges, wrapping, rhythm and balance.
  Remove one competing element or try a different grouping. Keep the version
  that makes the decision clearer without sacrificing access or character.
- **Use it without your explanation.** Start with no setup or saved state.
  Then try a crowded or ambiguous case. Activate each changed control, use
  the keyboard and check touch without hover where applicable. Watch for
  moving targets, hidden actions, lost context and unexpected focus changes.
- **Try to disprove the result.** Cancel mid-task. Force a realistic failure
  or delay. Retry, reopen and repeat the job. Check what changed outside the
  UI, what stayed put and whether the screen tells the truth about both.

Fix problems you discover in this delivery. Render again and repeat the
affected checks. Protect observable behavior with [verify-change](../verify-change/SKILL.md).
If a consequential preference remains unresolved, show comparable options
with the same data and recommend one. Ask only about the unresolved choice.

Hand over the working path, visual evidence, tested behavior and material
limitations. Name any unverified states. A passing build alone cannot
establish visual quality. Record lasting decisions, reasons and exceptions
where the next change will find them.
