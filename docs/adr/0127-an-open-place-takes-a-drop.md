# 0127 — An open place takes a drop

**Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26; before that accepted, 2026-09-06
**Amends:** [0012](0012-one-drag-many-drop-targets.md) — one row of its table

**Context:** "check that the opened directory thing is a drag and drop target to move stuff to that
folder / link stuff to that folder." It was not.

ADR 0012 settled what every drop target does, and its table ends with **the middle of anything else →
opens it as a tab in that pane**. That is right over a document, over a drawing, over a mailbox — and
wrong over a folder, which is the one kind of pane whose whole content is a list of what is filed
inside it. Dragging something onto the folder you are looking at is the obvious way to file it, and it
was the only place in the product where that gesture did nothing.

## The decision

**A pane showing a structural container files what is dropped in its middle**, by exactly the rule the
container's own row in the sidebar would apply.

- **Structural, not `directory`.** A wiki category and a calendar's month are listings of a place too.
  What each will actually hold is decided a moment later by the containment rules, not by naming a
  type here.
- **The rule is shared, not restated.** `ContainerRow`'s two-outcome decision — moved where the
  destination will hold it, linked where it will not — moves to `state/placement.ts` and both callers
  read it. Two copies of a rule this long is two answers to "why did that drop turn into a link".
- **A tab dragged into the pane is still a tab being moved.** Only a row or a block is something being
  filed, which is ADR 0012's own distinction: a tab or a block files a _name_, never the container.
- **The edges still split.** Only the middle changes, and only over a place.
- **A drop nothing will hold still opens a tab.** A folder that refuses this type, a document's pane:
  the gesture lands somewhere rather than dying, which is what the middle of a pane has always meant.

## Consequences

The pointer says which of the two is on offer before the mouse comes up — `move` for a move, `copy`
for a link — the same pair the sidebar shows, because it is now the same answer.

Nothing is added to the plugin API. The decision needs the container-type registry and the tree cache,
which are the shell's; a plugin drawing a listing does not have to know that its pane is a drop target,
and the directory plugin is unchanged.

Dropping onto a _row_ of the listing — filing into a subfolder without opening it — is not this, and
is not offered. The pane is one target, for the place it is showing.
