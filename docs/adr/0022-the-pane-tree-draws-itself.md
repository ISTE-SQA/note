# 0022 — The pane tree draws itself

- **Status:** superseded by [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-15
- **Refines:** [0008](0008-the-shell-layout-document.md)

## Context

ADR 0008 settled the layout document: a flat list of nodes, each naming its parent, each carrying a
`size` that is a **relative weight among its siblings**. `lib/layout-tree.ts` turns gestures into new
documents and is pure and tested; `LayoutNode.vue` drew whatever came out. It drew it with reka's
`SplitterGroup` — the shadcn `resizable` component — because a splitter with a keyboard-accessible
handle is not nothing, and the shell had one installed.

A splitter component and a pane tree turn out to want different things. `SplitterPanel` tells its
group its `defaultSize` and its `order` **once, when it mounts**, and the group keeps that snapshot:
the constraints are re-read only when a min or max changes, and the panels are re-sorted only when one
registers. A form with three fixed panes is exactly what that is for. Our panes come and go while the
window is up — every split inserts one, every emptied pane removes one — so both numbers went stale
the moment anybody split anything, and the group then recomputed the whole layout from them:

- **Splitting one pane of a row rescaled the panes beside it.** The stale sizes did not add up to 100,
  so the group normalised every panel to make them fit (`Invalid layout total size: 50%, 50%, 25%` in
  the console) and emitted the result — which the `@layout` handler wrote straight back to the
  document. Splitting the left of two panes measurably moved the right one from 643px to 514px.
- **Inserting a pane before an existing one crossed the wires.** Two panels then claimed the same
  `order`, the group's idea of which panel was which drifted from the document's, and the sizes landed
  on the wrong panes: the document said 40/40/20 while the screen showed 40/20/40. Dragging a divider
  from that state moved a different pair of panes than the one it sat between.

Neither is configurable, and neither can be fixed by remounting: keying the group so its panels
re-register tears down every editor inside it, which is precisely what `EditorPane` keeps `liveTabs`
around to avoid — a split would cost the scroll position, selection and undo history of every open
document in the workspace.

## Decision

**The pane tree renders itself: flexbox for the panes, and a divider of ours between them.**

A split is a flex container along its axis; each child gets `flex-grow` from the document's weights
and `flex-basis: 0`, so what is inside a pane never gets a say in how wide it is. `PaneResizer` turns
a pointer or a key press into an **offset in pixels**, and the node above it turns that offset into
sizes for the two panes either side and writes them to the document.

Which makes the document the only source of a pane's size. **Nothing measures the panes and writes
back what it found**, so a pane whose size nobody changed cannot move — the property that was actually
being violated, stated as an invariant rather than as a bug that was fixed.

Two things follow from having the arithmetic here rather than in a library:

- **A divider moves exactly two panes.** The pair it sits between trade the offset; the rest of the
  group is untouched. A divider that pushes a run of panes along once its neighbour bottoms out is a
  gesture nobody can predict the end of.
- **One minimum, in pixels, shared by both places that need it** (`minPaneSize`). A divider will not
  pull a pane below it, and — the other half of the same rule — **a pane that cannot give both halves
  that much is not offered a split zone at all**. Without the second half a window can be divided
  until the panes are shorter than their own tab strips, a state with no way out: the dividers are
  hidden under the strips and the panes are too small to drop anything on.

The shell was already half-way here. `PanelResizer` — the edge of the sidebar and of the agent panel —
has always been ours, and `.note-resizer` has always been the one description of a divider you can
pull. This makes the third one a sibling of the other two instead of a component with its own ideas.

## Consequences

- `components/ui/resizable` is now unused. It stays: it is shadcn CLI output, it is not ours to curate
  (CLAUDE.md §3), and a future form with a fixed set of panels is exactly what it is good at.
- Keyboard resizing is ours to keep working. The divider is a `separator` with `aria-valuenow`, and
  arrow keys move it in the same 16/64 pixel steps the side panels use.
- Window resizing needs no code at all — flex weights are already proportional — where the splitter
  needed a `ResizeObserver` and a recalculation.
- The divider stops taking pointer events while anything is being dragged across the shell. Its hit
  strip is wider than its line, and it sits above the panes either side; the edge of a pane is exactly
  where somebody aims a tab they mean to split the window with, and for the four pixels nearest the
  border that aim used to land on the divider, which accepts nothing.
- `normalize` had to become a **fixed point**. It rescales a sibling group to add up to a hundred and
  rounds to a thousandth, so a row of six lands on 100.001 and the next pass took a thousandth off the
  largest pane — for ever, a little more on every mutation. Nothing moved on screen, but the
  arrangement was never equal to itself twice, which is what ADR 0019 compares to decide whether a
  saved workspace has anything to save.

## Alternatives considered

**Remount the group when its children change.** One line, and it works: every panel re-registers with
the right size and order. It also rebuilds every editor under that group on every split, which is a
much worse thing than the bug.

**Re-assert the document's sizes after each structural change**, by driving the panels' imperative
`resize()` left to right. Converges, and leaves the shell fighting the component for control of the
layout on every split, with a guard flag to stop the resulting `layout` events from being written back
as if a person had dragged something.

**Patch the constraints into the group's snapshot** by perturbing a `min-size` that nothing uses, which
is the one path that makes it re-read them. It does not fix the ordering half at all — the panel array
is only sorted when a panel registers — and it is a trick that depends on undocumented internals of a
component the CLI may overwrite.
