# ADR 0081 — A block lands between blocks, and says so before it lands

- **Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-27
- **Follows:** [ADR 0012](0012-one-drag-many-drop-targets.md) — one drag, many drop targets, which is
  where a container dropped into a document came from
- **Related:** [ADR 0078](0078-a-drag-inside-a-card-belongs-to-the-card.md) and
  [ADR 0079](0079-a-text-drag-is-a-move-between-editors.md) — the two rounds before this on the same
  gesture

## Context

Reported on 2026-08-27, about dragging an embed into a table cell:

> it shows a cursor at arbitrary insert positions like for text, not the blue lines in between where
> it would actually be inserted (actually this is the same issue when dragging a container from
> outside, e.g. the sidebar into the document)

Two things drop a **block** into a document and they did not agree about what a drop looks like.
`block-drag.ts` — a section picked up by its own grip — has always drawn a rule between two blocks,
which is what the gesture means and what every other editor draws for it. A **container** arriving from
anywhere else drew CodeMirror's **text caret**: a thin bar between two characters, offered in the
middle of a word.

**And the caret was telling the truth.** That is the part that turns a cosmetic complaint into a
correctness one. `placeEmbed` inserted at `posAtCoords` — the exact character under the pointer — and
opened a `\n` in front of itself if there was anything to its left on that line. So a drop aimed at the
middle of a sentence really did cut the sentence in half. Measured on 2026-08-27 by dropping a document
80px into `Alpha beta gamma delta epsilon`:

```
Alpha beta
⠿
 gamma delta epsilon
```

Nobody aiming there meant that. They meant "here, between these two things" — which is what the rule
would have said, and is what the same drag already does when it starts from a grip six lines up.

So the promise and the thing promised were both wrong, and in the same direction. Fixing the caret
alone would have left the editor drawing a rule and then splitting a line anyway; fixing the insertion
alone would have left it landing somewhere the pointer never pointed.

**A reference is not a block.** Holding shift drops a badge naming the container, and that _is_ a word
in a sentence: it belongs exactly where it was aimed, and a rule between two blocks would be the wrong
promise for it. The two are told apart while the pointer is still moving, which is the same moment
shift already changes the drop effect.

## Decision

1. `block-drop.ts`: one state field holding the line a block would land on, drawn with the two classes
   `block-drag.ts` already uses (`cm-note-block-drop-before`, `cm-note-block-drop-after`), so one
   gesture cannot look like two things depending on where it started.
2. `insertionLineAt` is the rule for which line that is — above the line under the pointer if the
   pointer is in its top half, below it otherwise. It uses the **imprecise** `posAtCoords`, because it
   is asked for pointers in the margins and below the last line, where the precise form answers null
   and the rule would blink out exactly where a drop still works.
3. `containerDrop` draws the rule on every `dragover` of an embed, takes it away for a reference, and
   clears it on `dragleave` out of the editor and on `dragend` — so a cancelled drag leaves nothing
   behind.
4. **The drop lands where the rule was drawn**: at the start of that line, or at the end of the
   document for the rule under the last block. Read from the field at the drop rather than recomputed,
   so a pointer that moved between the last `dragover` and the release cannot land one line off.
5. The text caret is hidden by a class while the rule is up (`cm-note-block-dropping`). CodeMirror's
   `dropCursor` asks nothing about what is being dragged, so without this both are on screen at once,
   saying different things about one drop. In CSS rather than by dropping the extension, because the
   same editor wants the caret a moment later for text and for a shift-held reference.

## Consequences

- A container dragged from the sidebar, from a tab, or out of another editor shows a rule between two
  blocks and lands there. Verified in a browser: the rule drawn, the caret hidden, and
  `Alpha beta gamma delta epsilon` still one line with the embed above it — the same drop that used to
  split it.
- The margin either side of the text draws the rule too, since `insertionLineAt` resolves an x beside
  the text to the line at that y, which is what the strip means.
- **Not addressed here**, and reported in the same message: an embed dragged between a page and a cell
  of a table on that page is still copied rather than moved, and a mostly-empty cell stops offering
  itself after the pointer moves inside it. Both are about which editor owns a drag rather than about
  what the drop draws, and neither is changed by this.
