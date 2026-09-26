# ADR 0076 — A cell is a box, and a card in one needs a width

- **Status:** superseded by [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — which made a cell the document editor, and is the
  reason both of the things below are now reachable at all
- **Related:** [ADR 0012](0012-one-drag-many-drop-targets.md) — one drop, one outcome, which is the rule the
  dead zone below was quietly breaking

## Context

ADR 0072 ended with a promise: everything that can go into a document can go into a table cell —
headings, lists, code, and a **container**, embedded. It is true in the sense that matters, and the
user found the two ways it was not true in practice within a day of using it. Both are about the cell
as a _box on screen_ rather than as a document, which is exactly the half that ADR was not looking at.

**A card takes its width from the page it is on, and a cell is not a page.** `.cm-note-embed` carries
`contain: inline-size` — the declaration that stops an embedded table dragging the document it is in
off the side of the window — and one consequence of it is that nothing inside the card contributes any
width to what is above it. In a document that is right and invisible: the page is 512px wide and gives
the card 512px. In a cell there is no page. The column is as wide as its _text_, the card was given
that, and it kept it. Measured on 2026-08-26: a directory dropped into a 113 × 33 cell was drawn
**98 × 723**, every word of its empty state broken one letter to a line, in a row that grew to 869
pixels. The identical card one paragraph above the table is 512 × 166.

**A row is as tall as its tallest cell, and only the text in each was listening.** So a cell holding
one word, in a row holding an embedded page, is thirty pixels of editor at the top of two hundred and
fifty pixels of `<td>`. Everything below that line was dead:

- A container dropped there embedded nothing. Nobody called `preventDefault`, so the shell's pane took
  back the drop it had stood aside for (`EditorPane.onDragOverBubble`) and **opened the container in a
  tab** — the failure looks like the shell working correctly, because it is.
- A click there focused nothing at all.

Neither is a wrong rule. Both are the same thing missing, and it was missing because everywhere else
in the product the editor _is_ what you can see.

## Options

### How much room an embed asks a column for

**None, as now.** Rejected by the measurement above.

**As wide as the card wants (drop `contain: inline-size` in a cell).** Rejected. Containment is what
keeps a container from deciding how wide the thing it was dropped into is, and a table is the container
that most wants to: an embedded table's minimum contribution is its widest layout, so a nested grid
would set the outer column's width and the outer table would follow it off the side of the pane. That
is the bug `contain` was added to fix, and re-introducing it one level down is not better.

**A minimum, and let the column decide the rest.** Chosen. `min-inline-size` survives containment —
it is a property of the element rather than a fact about its contents — so it reaches the cell's
min-content width and, through it, automatic table layout. The column is still the one that decides:
it takes this as a floor and gives whatever more it can, up to the cell's own `max-w-[26rem]`.

17rem, because it is about where the things people put in cells stop wrapping to nothing — a directory
row, an appointment, a line of an embedded page. Wider and a three-column table of embeds scrolls for
no reason; narrower and the card is a column of syllables again.

The cost is stated where the sizing already states its neighbour: a column holding an embed cannot be
dragged below this. The stylesheet's existing note says a column cannot be dragged narrower than the
longest word in it — an embed is simply a wide one.

**`min(17rem, 100%)` is the trap, and it is worth naming** because it is what a careful person writes
first. It reads as "but never wider than the cell" and it resolves against the width being asked to
grow: 98px. The rule computed to exactly the number it was written to replace, and applied cleanly
while doing nothing.

### What is the target — the editor, or the cell

**Make the editor fill the cell.** Rejected, and it is the tempting one because it needs no new
handlers. `.cm-note-host` is `flex: 0 0 auto` in a cell for a reason ADR 0072 measured: a table that
_is_ a pane is as tall as the pane, its rows divide that height, and a growing host fills a third of
the window with one empty cell — 446px for a cell holding three words.

**The `<td>` answers for the whole cell.** Chosen. The cell already knows which row and column it is,
which is what the drop needs, and the `<td>` is the element whose box is the cell — including the
padding, which the editor never covered either.

Standing back is `defaultPrevented`, the same mechanism the mail composer uses around the same editor:
over the text CodeMirror's own handlers run first and take it, and one drop stays one embed.

### Where a drop in the dead space lands

**The end of the cell's text**, for the reason `appendEmbed` already gives about a message: outside the
text there is no insertion point, and the end is where the next thing typed would go. The press that
missed the editor puts the caret in the same place, so the two gestures agree.

Dispatched through the **view** rather than written to the CRDT, which is why `appendEmbedToEditor`
exists beside `appendEmbed`: an editor is on screen here, and a splice made behind one is a splice its
binding treats as its own and never applies back — the mail composer rebuilds itself to work around
exactly that.

## Decision

1. `--note-table-embed-min: 17rem` on `.note-table-cell`, applied as `min-inline-size` to a block
   embed inside one. A plain length, never a `min()` against a percentage.
2. The body `<td>` takes `dragover`, `drop` and `mousedown`, each standing back for
   `defaultPrevented`, for the editor, and for the column boundary.
3. `appendEmbedToEditor(ctx, view, containerId, requested, options)` is exported from
   `@note/editor-document`: the insertion `containerDrop` already did, addressed at a view, at the end
   of its text. `containerDrop`'s own path was refactored onto the same helper rather than duplicated.
4. One e2e test in `documents.spec.ts` holds both halves — the card's width, and a drop aimed at the
   bottom of a tall cell — and was checked by putting each bug back in turn.

## Consequences

- An embedded container in a cell is the size it is in a document, and a cell is a target all over.
- A column holding an embed has a floor of 17rem, and the boundary between it and its neighbour stops
  at that. This is visible and intended; nothing says it out loud on screen.
- The `<td>` handlers are **per cell**, unlike `cellCommands` and `cellExtensions`, which ADR 0072
  builds once for the grid. They are two closures over a row and column index rather than three arrays
  of extensions, and they need the position the extensions deliberately do not have.
- A prevented `pointerdown` suppresses the compatibility `mousedown`, which is why the column boundary
  never reached the new handler. The exclusion is kept anyway: that protection is incidental, and an
  edit that dropped the `preventDefault` would break the resize from thirty lines away.
- **Not built:** a cap on how tall a cell may get. An embedded page in a cell is as tall as an embedded
  page, which is what ADR 0072 promised; a row that is mostly one card is a table somebody built that
  way.
