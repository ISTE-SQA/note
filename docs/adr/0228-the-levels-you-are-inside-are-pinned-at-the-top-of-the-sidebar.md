# 0228 — The levels you are inside are pinned at the top of the sidebar

- **Status:** accepted
- **Date:** 2026-10-10
- **Related:** [0003](0003-the-containment-tree-is-a-movable-tree.md), [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md)

## Context

Reported on 2026-10-10: "imagine a container has 1000 children. scrolling all the way up to close it is
obviously not feasible. vscode has sth for large folded areas, basically all the hierarchies are shown
at the top (so that I can close a section in the text file even when scrolled far below). I want this
too".

An open level's row is the only place it can be closed from (the keyboard's Left climbs from a focused
row, but nobody reading the middle of a long level has a row focused). Once the level is long, that row
is hundreds of rows above whatever is being read.

What the sidebar already was narrowed the answer. The tree is one flat list of lines (`flatten.ts`),
virtualised at a **fixed stride** (`SidebarRows`): a line's position is `index × stride`, no row is
measured, and only the forty or so on screen exist as components. Depth is a number on each line. The
same `SidebarRows` draws all three sections — Files, Favourites and Shared — on the desktop and, as
the Browse screen, on the phone.

## Options

- **A breadcrumb above the tree.** One extra strip, cheap. Rejected: it is a second control that only
  looks like the rows, a level is closed from a crumb by a gesture the tree does not have, and it costs
  its height when nothing is scrolled.
- **"Collapse all" / "collapse parent" buttons or keys.** Rejected as the answer: they close something
  the reader cannot see, and they do not show where the reader is.
- **CSS `position: sticky` on each real row.** Rejected: rows are absolutely positioned in a virtual
  list and are unmounted when they leave the window, which is exactly when they would need to stick.
- **VS Code's sticky scroll, computed from the stride** — chosen. It is what the person asked for by
  name, and with a fixed stride its whole state is arithmetic.

## Decision

### What is pinned

While an open row's children are on screen and the row itself has scrolled off the top, the row stays
at the top of the scroll box; nested open levels stack, outermost on top, each at its own
indentation. The algorithm is VS Code's (`findStickyState`), on indices (`components/sidebar/sticky.ts`):
look at the row under the bottom edge of what is pinned so far, walk up to the row directly inside the
last pinned one, pin it — unless it is that very row and its real line starts exactly at the edge — and
repeat. A pinned row is never drawn lower than its own last descendant, so the next sibling **pushes it
out** pixel for pixel instead of covering it or making it vanish.

`stickyShape` reads each line's parent and last descendant off the depths once per change of the rows;
`pinnedRows` is a few steps up those parent pointers per scroll event. Nothing is measured on scroll.

### How many

At most **five rows, and at most 40% of the scroll box** (`stickyCap`); none in a box too short to give
any away. A full stack **keeps its outermost rows and drops the innermost**, as VS Code does:

- the stack stays a path from the top level with no gap in it, so it reads as a breadcrumb without an
  ellipsis;
- it stays continuous — each pinned row is found just below the stack that is actually drawn. Dropping
  the outer rows would find the inner ones below a stack that is not drawn, so a row could show both in
  the stack and in its own place, and the stack would jump a whole row whenever a level opened or ended.

Nothing becomes unreachable: the deepest pinned row closes everything inside it, and Left climbs one
level at a time.

### What a pinned row is

**It is the row itself, held by the browser.** An open row within the cap is drawn inside a box as tall
as its whole level and is `position: sticky` in it, at the section's top padding (`inset`, where the
first row stands with the list at its top) plus one stride per level above it. The browser keeps it
there on the compositor and the end of its box pushes it out, which is exactly where `pinnedRows` puts
it. Everything that makes it a row is its own: the `treeitem`, the focus, the rename box, the chevron,
the menu, the drag, and the selected and hover styles. The box lets the pointer through to the rows it
lies over; only the row takes it. The virtual list keeps the rows the visible run is inside mounted,
however far above it they are — one path up the tree.

`pinnedRows` still runs on scroll, a frame behind, for what the script needs to know and nobody can see
lag: which row casts the shadow, which rows take a drop only **into** themselves (their siblings are not
beside them on screen), what a click brings back, and how far the keyboard must scroll to clear the
stack.

**A plain click on a pinned row takes the reader to its own line**, at the height it was held at.
That is what makes closing a level from the stack land somewhere sensible: the closed row is where the
eye already is, with its parents pinned above it, instead of wherever the shorter list happens to leave
the reader. The scroll waits for the next animation frame — the click is still being handled, and the
frame comes before any paint — and a capture listener sees the chevron, which stops its own click.
Shift and Ctrl clicks build a selection and move nothing.

### Living with the stack

- **Each pinned row is a full stride tall and opaque** (`bg-background`, both themes), gap included;
  the deepest casts a small shadow. Outer rows lie over inner ones, so a row being pushed out slides
  under its parent. The strip of padding above the stack is covered by a sticky layer of its own
  (`data-slot="sidebar-pinned"`, which the sections tell from their empty space), so rows passing
  beneath do not show through it.
- **The keyboard does not focus a row under the stack.** `focusRow` scrolls by `offsetToClear`, which
  finds the offset at which the row clears the stack it will have _there_; and every line sets
  `--pinned-clearance` (its depth, capped, in strides) which the row's `scroll-margin-top` reads, so
  `scrollIntoView` in auto-reveal and the browser's own focus scrolling leave room too.
- Rows begin a few pixels into the scroll box (the section's padding, and the skeleton lines while
  loading); that offset is measured on resize and when the rows change, never on scroll.

## Consequences

- A level of any length can be closed from wherever it is being read, on the desktop with the mouse or
  the wheel and on the phone with a finger, and the reader lands on the row they closed.
- All three sections get it, and the Shared section's per-person headings are pinned like folders.
- The fixed stride is now load-bearing for one more thing: a row whose height depended on its content
  would break the pinned positions as well as the windowing.
- Shell only. It reaches a browser on the next deploy of the client, and every desktop and Android app
  on its next launch against that server — nothing in an installer changes.
- Verified against a 300-row folder holding a 100-row folder (`.measure/sticky-probe.mjs`): pinning,
  push-out, wheel, collapse from the stack and from its chevron, the menu, a drop onto a pinned row, the
  keyboard walking up, the dark theme, and the phone layout with touch scrolling. A real phone's touch
  drag onto a pinned row was not tried (no device here). The native rows were checked again with
  `.measure/sticky-native.mjs`: two levels held at 4 and 38 px, pushed out 38 → 28 → 8 px, and a level
  collapsed from its chevron in the stack stays at 38 px with the focus.

## History

- 2026-10-10 — Written with the change it describes.
- 2026-10-11 — The pinned rows are the real rows, made `sticky`, instead of copies placed from the
  scroll event, which arrives a frame after the compositor has drawn: each level visibly scrolled past
  and snapped back as it pinned (reported). The stack also stands at the section's top padding rather
  than at the very edge, where a pinned row sat 4 px higher than the row had a moment before.
