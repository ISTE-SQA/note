# ADR 0082 — A block moves within one page, and a cell says where

- **Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-27
- **Follows:** [ADR 0079](0079-a-text-drag-is-a-move-between-editors.md) — which made a _text_ drag
  between two editors a move, and is the mechanism this borrows
- **Follows:** [ADR 0081](0081-a-block-lands-between-blocks.md) — the rule this hands to a cell
- **Related:** [ADR 0072](0072-a-table-cell-is-a-page.md) — an editor inside an editor, which is what
  makes "the same page" a question at all

## Context

Reported on 2026-08-27, about dragging embeds into a nested table:

> - the embed is copied, not moved when dragged from the enclosing document
> - same issue when dragging out
> - dragging stuff into mostly empty cells is still broken: the first enter registers it correctly,
>   but when I move in the cell it is no longer detected as valid insertion position

**Copied, not moved.** `block-drag.ts` says in as many words that a block dropped in another document
embeds and the original stays — cutting and pasting is how text moves — and that rule is right for two
documents in two panes. It is wrong for a table cell, because since ADR 0072 a cell is a document while
being, to the person looking at it, the middle of the page they are already on. Dragging a card from
the page into a cell of the table on that page left two cards, and dragging it back out left two
again. ADR 0079 had already decided this exact question for text and answered "move".

**The cell went quiet below its own text.** ADR 0079 gave the cell's dead space a drop _line_ for text
by handing the drag to the cell's editor; a container got nothing. Over the text the editor drew a
rule (ADR 0081); two pixels lower it drew nothing, and the drop then appended the embed to the **end**
of the cell rather than putting it where the pointer was. So the answer changed twice on the way down
one cell, and neither of the last two answers was the one on offer at the top.

## Decision

1. **One page, by containment.** A receiving editor announces `note-block-taken` on `document` with
   the source document's id, the block's range, and **its own element**. The source deletes its lines
   only if one of the two editors is drawn inside the other — `sharesAPage`, which climbs out of each
   shadow root by its host, because `Node.contains` stops at a boundary and every embedded container
   is one.

   Either direction counts, and that is the whole definition: dropping _into_ a cell makes the
   receiver a descendant of the source, dropping back _out_ makes the source a descendant of the
   receiver, and two documents in two panes are neither — so a block dropped there still embeds and
   leaves the original alone, exactly as before.

2. A DOM event rather than a registry, for ADR 0079's reason: the two editors may be in different
   plugin bundles with different copies of this module, so a shared registry would be two objects.

3. **Whole lines.** The range names an embed's line or a heading and its section; leaving the newline
   would leave a blank line where the card was, which is not what "moved" looks like.

4. `offerBlockDrop` / `takeBlockDrop` / `endBlockDrop` are ADR 0079's three host calls for a container
   instead of a word. The `<td>` calls all three, so the whole cell draws the rule and the drop lands
   on the line the rule was drawn on instead of at the end of the cell. No synthetic event is needed
   here, unlike the text version: `insertionLineAt` reads the pointer directly, and the imprecise
   `posAtCoords` answers "the end of the document" for a point below the last line — which is what the
   space under a cell's text means.

### Which editor gives it up

The document id is **not** enough to name one editor. `TableView` hands every cell the _table's_
container id, so a `documentId` match names all of them at once — and the first version of this
emptied a cell nobody had touched: dragging an embed out of one cell deleted the same line range from
every other cell in the table, so a cell reading `test test test` lost its text to a drag two columns
away. Reported within the hour.

So the source arms itself: an editor remembers the block it put in the air at `dragstart` and gives up
only a range that matches it. The listener is on `view.dom` rather than the content, because an
editor's own `dragstart` is on `contentDOM` and the payload does not exist until it has run.

### An empty line is one gap

`insertionLineAt` used to answer "above this line" or "below this line" by which half of it the pointer
was in. For an **empty** line those are the same character position and the same result, so an empty
table cell — which is nothing but an empty line — flipped the rule from one edge to the other as the
pointer crossed its middle and offered a choice with one outcome.

And landing on an empty line wrote the embed _and_ a newline, leaving the cell a blank line taller than
it needed to be. Filling the line is what "put it here" means when here is already empty.

## Consequences

- An embed dragged from a page into a cell of a table on that page, or back out, is **moved**.
  Measured in a browser: the page's source goes from two blocks to one, the words above it untouched,
  and a `note-block-taken` naming the same page but landing outside it changes nothing.
- The whole of a cell says where a block would go, and puts it there.
- **Two undo stacks**, as in ADR 0079: undo in the cell takes the embed out, undo in the page puts it
  back. There is no cross-document history and CRDT undo is deliberately not one (ADR 0001).
- An empty cell offers one insertion point and ends up holding exactly the embed, with no blank line
  under it. Measured: one rule at the top of the cell and the same rule at the bottom, and the cell's
  text is `⠿` and nothing else.
- `note-block-taken` is a third piece of shared vocabulary between bundles, beside `note-text-taken`
  (ADR 0079) and `note-embed-claim` (ADR 0077).
- A block dragged between two **separate** documents still embeds and leaves the original. That is the
  scope this was deliberately held to; the accidental-deletion argument in `block-drag.ts` still holds
  for a drag whose two ends are not on one screen together.
