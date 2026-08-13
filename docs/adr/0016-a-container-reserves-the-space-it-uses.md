# 0016 — A container reserves the space it is using, and the shell's chrome moves

- **Status:** accepted
- **Date:** 2026-08-13

## Context

The shell floats the agent's button over the bottom right corner of the pane area (§8.1). Inside a
pane, that corner belongs to whatever plugin is rendering there — and plugins put things in it: the
chat composer's Send button, the mail composer's, Excalidraw's help button. A floating control on top
of another control is not a cosmetic problem; the one underneath cannot be clicked at all, which is how
this was first found, by a browser refusing to press Send.

The first answer was `--note-inset-bottom-end`: a custom property the shell set on the pane area,
inherited through every shadow root, which each plugin added to its own bottom-right padding. It
worked, and it was backwards in three ways.

- **Every plugin pays for a button it cannot see.** A view with nothing in that corner still had to
  know the variable existed, and one that forgot got a broken control instead of a cosmetic flaw.
- **The reservation is a guess.** A composer with a `max-inline-size` does not reach the corner at all,
  so padding it is space taken from a box that was never in the way.
- **It only ever describes one obstacle.** The variable is a single number; what is actually in the
  corner is a set of boxes, and the shell has no way to ask about any of them.

## Decision

**The container declares what must stay clear, as an element; the shell measures it and moves its own
chrome.**

`ctx.ui.reserve(element)` registers one of the plugin's own elements and returns the release.
`state/reserved.ts` keeps the registry, measures every reservation with `getBoundingClientRect()`
whenever anything moves, and `clearanceAbove()` decides where a floating control may sit.

Three properties follow, and each is the fix for one of the failures above.

**It is a rectangle, not a height.** What the shell needs to know is the box, because a composer capped
at 40rem in a 90rem pane leaves both corners free and a help button occupies one corner and nothing
else. `clearanceAbove` intersects the control's own box with the reservations and climbs only over what
it actually overlaps, so the narrow-composer case keeps the corner without anybody special-casing it.

**It is measured, not declared.** A reservation is a live element, so a box that grows as somebody
types, a control that moves when the sidebar is dragged, and a panel that appears with a selection are
all the same code path — the answer is always the element's rectangle at the moment it is asked for.
A number passed once is a number that eventually disagrees with the screen.

**The control climbs; it does not slide.** When the corner is taken, the button moves straight up, over
the highest box it touches, and asks again — clearing one obstacle can move it into another. Sideways
would be worse: the corner is where the button lives, and a control that wanders along the bottom edge
is harder to find again than one that is a little higher up. The movement is a CSS transition on
`bottom`, so it reads as the button getting out of the way rather than as the interface flickering.

Two details that are not obvious and were both wrong first:

- **Visibility, not layout.** A pane hides its inactive tabs with `visibility: hidden` rather than
  `display: none`, deliberately, so their scroll offsets survive (`EditorPane.vue`). Their boxes are
  therefore still measurable, and a chat left open in a background tab went on reserving the corner of a
  pane showing a document. `checkVisibility()` is the question with the right answer, and unlike
  `closest("[inert]")` it sees through shadow roots.
- **Switching tabs resizes nothing**, so no observer fires. The layout is watched as well, and a change
  to it re-measures on the next frame.

## Consequences

- A plugin with nothing in the corner writes no code, which is the common case.
- The shell can add a second piece of floating chrome without touching a single plugin.
- Reserving library DOM — Excalidraw's footer, which this plugin does not own — means selecting it by
  class and watching for it, because it mounts after the editor's API arrives and is rebuilt when the
  pane becomes narrow enough to count as mobile. A class that disappears in a future version costs a
  reservation that is no longer made, which is exactly the state everything was in before this existed.
- `--note-inset-bottom-end` is gone. Nothing reads it.

## Alternatives considered

**Keep the variable and make it a rectangle.** Four custom properties instead of one, and every plugin
still paying attention to chrome it cannot see. The direction is the problem, not the arity.

**Let the shell find obstacles itself**, by scanning panes for interactive elements near the corner. No
rule distinguishes "a control that must stay clickable" from "the last paragraph of a document", and a
guess that is wrong is a button that is either in the way or floating in the middle of a page.

**Put the button somewhere nobody uses.** There is no such corner; every one of them is inside a pane
that belongs to a plugin. The rail was tried and rejected before (§8.1): it puts the door to a
conversation as far from the conversation as the window allows.
