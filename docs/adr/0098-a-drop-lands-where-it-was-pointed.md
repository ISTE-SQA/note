# ADR 0098 — A drop lands where it was pointed, and says so first

- **Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Refines:** [ADR 0081](0081-a-block-lands-between-blocks.md) — a block lands between blocks, and
  [ADR 0012](0012-one-drag-many-drop-targets.md) — one drag, many drop targets

## Context

CodeMirror answers "what position is under this point?" two ways. `posAtCoords(coords, true)` — the
default, the _precise_ form — resolves the point against the rectangles of the characters that are
there, and answers **`null`** when there are none. `posAtCoords(coords, false)` estimates a column
from the character width and always answers.

A line with no characters on it is not an edge case in this product. It is an empty composer, an empty
page, the blank paragraph somebody just made with Enter, an empty table cell — which is to say, it is
most of the places a person drags something _into_. Measured on an empty composer on 2026-08-29:
precise `null` at every x across the line, imprecise `0` at every one of them.

Two things were built on the precise form, and both went quiet in exactly those places:

- **CodeMirror's `dropCursor`**, which is what drew the caret promising where a drop would land. The
  report: "when dropping of a container on the agent chatbox, it has the annoying bug that the cursor
  is shown when I enter the text field, but no longer when I move in there — documents had this in the
  past, too." The four pixels of padding above the line answer `0` (the point is above the text, so
  the lookup short-circuits), which is why it appeared on the way in and vanished inside the box.
- **Two drop handlers**, which fell back to `state.selection.main.head` when the answer was `null` —
  that is, they put the thing where the _cursor_ was rather than where the pointer was, silently.

## Decision

**Never ask the precise form about a drop.** `dropPointAt(view, event)` is the one call, it never
answers null, and both the caret and the insert are made from it — so what is promised and what
happens cannot disagree, which they could before.

The caret is **ours** (`drop-caret.ts`), a replacement for `dropCursor()` in `editorSetup` rather than
an addition: same state-field-and-measure design, same `.cm-dropCursor` class so the base theme,
`style.css` and the rule that hides it under a block promise (ADR 0081) all keep working. Two things
change beyond the position:

- The position can be set from **outside** an event the editor sees (`showDropCaret`, `hideDropCaret`),
  which is what the margins either side of the text and the space around a card need — they are
  `.cm-scroller`, and CodeMirror discards a `dragover` there before any observer runs. `text-drag.ts`
  used to do this by dispatching a _synthetic non-bubbling `dragover`_ at the content, the only
  language the private state field understood; that trick is gone.
- A `dragleave` for a hop between two elements **inside** the content is not a departure. CodeMirror's
  clears on those and redraws on the `dragover` that follows, which is a caret that blinks its way
  down a page.

## Consequences

- A caret now appears in places it never used to: an empty box, the space past the end of a line, an
  empty cell. That is the fix, and it is the same rule the block rule already followed —
  `insertionLineAt` has asked the imprecise form since ADR 0081.
- `dropPointAt` is exported from `@note/editor-document`, because the plugins do their own drops: the
  chat composer inserts a reference at it, and a mail or a room message will.
- Nothing else changes about who takes a drop. `containers.ts`, `text-drag.ts` and each plugin still
  decide that; this decides only where it lands and what is drawn while it is still in the air.
