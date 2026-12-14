# 0234 — On a phone, a dialog is the screen

- **Status:** accepted
- **Date:** 2026-12-14
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

Every dialog in the shell and the plugins is the shadcn `DialogContent`: centred, `max-w-lg`, and,
where it holds a list, `max-h-[80vh]` with the list's viewport bounded by `calc(80vh - Nrem)`. The
bound exists because the dialog is only _max_-height, so a `ScrollArea` inside it has nothing
definite to fill, and `N` was worked out against the desktop layout.

On a phone every term of that sum changes at once. The header wraps to two or three lines, the footer
stacks its buttons into a column (about 80px), and the content is 310px wide, so more of everything
wraps. The fixed parts outgrow `N`, the list's viewport stays taller than the box its parent was
squeezed to, and nothing clips it. "Forward message" in RocketChat drew its rooms over the comment
box (reported 2026-12-14; reproduced at 390×844). The same arithmetic was in New channel, New
discussion, the slash-command form and Configure. The soft keyboard makes it worse:
`interactive-widget=resizes-content` shrinks the viewport, and `80vh - 22rem` goes to nothing.

An inventory of the 28 dialog-like surfaces found exactly two that did anything for a phone, both
by hand: Settings and the phone's search, which take the whole screen.

## Decision

**On a phone (`data-phone`), every `Dialog` takes the whole screen.** One rule in
`@note/ui/base.css`, keyed on `[data-slot="dialog-content"]`, with the usual second selector for a
plugin's shadow root:

- `inset: 0` replaces the centring and the size caps, so the box has a **definite** height. A
  `flex-1 min-h-0` list inside it gets exactly the room that is left and scrolls in it, and with the
  keyboard up that is the room above the keyboard.
- The `ScrollArea` bounds inside are lifted, because what they guessed at is now known. A nested
  picker (`PeoplePicker` inside `DialogForm`) grows to its length, and the form scrolls once instead
  of twice.
- The box scrolls natively as a last resort, for a dialog that is a plain stack of rows. This is a
  rule over content it does not render, so it cannot be a `ScrollArea` (CLAUDE.md §3). A dialog built
  around its own `ScrollArea` never overflows and never shows this scrollbar.
- The safe-area insets are in the padding, the close button is a 44px target below the status bar,
  and the title reads from the left.
- **`AlertDialog` stays a small centred box.** A confirmation is a sentence and two buttons, which
  is what a centred dialog is for on every phone; a full screen for "Discard this draft?" would be a
  page for a yes or no. Its footer buttons may wrap (`white-space: normal`): the longest approval
  label ran past both edges at 310px.
- **`data-phone-own`** on a dialog's content opts out, for a dialog that lays itself out on a phone.
  The phone search carries it. Settings sets its own `data-slot`, so the rule never matches it.

**Why not a bottom sheet.** A sheet only as tall as its content has no definite height either, so
the lists inside it would be back to guessing in `vh`. Long dialogs would end up full height anyway.
`BottomSheet` remains what a long-press menu becomes.

**Why CSS, not a wrapper component.** `components/ui/**` is CLI output and is not edited, and
switching every import to a wrapper would be 20 files for the same five declarations. The menus
already become sheets this way (`note-phone-sheet`).

## Consequences

- A new dialog is right on a phone without doing anything, as long as its list is `flex-1 min-h-0`
  in a `flex flex-col` content. Its desktop `vh` bounds are ignored there.
- Verified with `.measure/dialog-phone.mjs` (Forward, New channel, Share at 390×844, 360×740 and
  390×500 with the keyboard up): no child runs past an unclipped parent, and nothing overlaps a
  footer.
- `IconPickerDialog`'s grid became `auto-fill` columns of 2.25rem. A fixed eight was 316px of tiles
  and did not fit a 360px phone even full screen, and a desktop dialog now fits nine.
- Not covered: popovers (they are capped by reka's available width and were judged low-risk), and
  `ContainerPickerDialog`, which uses reka directly with no `data-slot` and already sizes itself by
  the viewport. `SimulateTriggerDialog`'s list now shrinks to the space left in the dialog on the
  desktop too.
- `ConfigureContainerDialog` replaced `data-slot="dialog-content"` with a value of its own, so the rule
  never reached it until that became a `data-testid`. A dialog must keep reka's `data-slot`.

## History

- 2026-12-14 — Configure takes the whole screen too (it had overwritten `data-slot`); Simulate trigger is bounded on the desktop; New discussion and the slash-command form measured at 390, 360 and 1280.
