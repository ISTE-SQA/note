# ADR 0079 — A text drag is a move, and the box around an editor is the editor's

- **Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — which turned one editor per page into a
  dozen, and is why both halves of this stopped holding
- **Follows:** [ADR 0076](0076-a-cell-is-a-box.md) and
  [ADR 0078](0078-a-drag-inside-a-card-belongs-to-the-card.md) — the same report, two rounds earlier

## Context

Reported on 2026-08-26, against the cell drop that ADR 0078 had just shipped:

> - it shows the cursor but not the blue line like in the same thing
> - moving it inside a table copies it there instead of moving, same for moving out of table
> - moving in empty cells is still very weird, sometimes the cursor appears briefly but then
>   disappears again

Three sentences, two causes, and both of them are "a view is not the page it is on".

**CodeMirror moves text only within one view.** `handlers.dragstart` puts the dragged range in
`inputState.draggedContent` and `drop` deletes it in the transaction that inserts the text — but that
field is private to the view that started the drag, deliberately: a view cannot tell a sibling editor
from an unrelated widget, and deleting out of a document because _something on the page_ claims to
have taken the text would be a bad default for a library. Between two views the delete never happens,
so the gesture is a copy. Until ADR 0072 a page was one view and nobody could see this.

**A cell is thirty pixels of editor in two hundred and fifty pixels of `<td>`.** ADR 0076 gave the
whole box to container drops and ADR 0078 gave it to text, but text was landing **at the end of the
cell** rather than under the pointer, and with no insertion line: `dropCursor` moves its position
from a `dragover` observer on the content, and out in the dead space there is no such event. Hence
"the cursor but not the blue line", and hence the flicker — over the one line of text the line
appeared, a pixel below it the pointer left the content and `dragleave` took it away again.

## Options

### Making the move cross a view boundary

**Reach into `inputState.draggedContent` from the receiving view.** Rejected: it is private, it names
a range in a document the receiver cannot dispatch to, and the two views may be in different plugin
bundles with different copies of the module.

**A module-level registry of live drags.** Rejected for the reason ADR 0077 gives: a plugin bundles
its own copy of this module, so the table's registry and the shell's are different objects.

**An id in `dataTransfer`, and an event on `document`.** Chosen. The drag carries
`application/x-note-text-drag`; the editor that inserts the text announces that id on `document`, and
the editor holding it deletes its range. A DOM event crosses shadow roots and bundles, needs no
registry to keep in step, and an editor torn down mid-drag simply stops listening — the worst outcome
of a lost end is a copy, which is what this did before.

It is a **type** rather than a field of the payload because `dataTransfer` cannot be read during
`dragover`, only its `types` can, and "is this Note's own text" has to be answerable while the pointer
is still moving.

### Giving the dead space a drop cursor

**Draw our own line.** Rejected: it is `dropCursor` reimplemented, in a second place, against the same
`coordsAtPos`.

**Stretch the editor to fill the cell.** Rejected, and it is the obvious one. `.cm-note-host` is
`flex: 1 1 auto` everywhere else and the table plugin's stylesheet already turns that off with a
measurement behind it — a table that is a pane divides that height between its rows, and a growing
host then fills a third of the window with one empty cell. Making the box a click target is not worth
changing what the box _is_.

**Tell `dropCursor` where the pointer is, in the language it listens to.** Chosen: the host hands the
drag to the editor (`offerTextDrag`), which dispatches a `dragover` of its own on the content with the
real coordinates. `bubbles: false`, which keeps it from climbing back out and is also what makes
CodeMirror accept it — an event that does not bubble belongs to the editor by definition
(`eventBelongsToEditor`). No `dataTransfer` travels with it, because the drop cursor asks only where
the pointer is.

The drop itself is then `posAtCoords(…, false)`: the imprecise form never answers null, and its answer
for a point below the last line is the end of the document — which is where a person pointing at the
empty space under a cell's text means, and is what the click in that same space already does.

## Decision

1. `text-drag.ts` in `editor-document`, in `editorSetup` for every editor in the product.
   `dragstart` marks the drag and remembers the range, mapped through every change while it is in the
   air; `dragover` prevents the default and sets `move` or `copy`; `drop` inserts at the pointer and
   announces the id. A modifier at the drop (Control or Alt) means copy, which is CodeMirror's own
   rule restated — its default is not reachable from outside the facet.
2. `offerTextDrag`, `takeTextDrag` and `endTextDrag` are exported for a host that draws a box bigger
   than the editor in it. The table's `<td>` calls all three; nothing else needs to yet.
3. The editor claims its **own** margin the same way (`marginText`), which is `marginDrop` from
   `containers.ts` for text instead of a container.
4. **`defaultPrevented` first, in the margin handlers.** An embedded container is not inside its host
   editor's `contentDOM` as far as `contains()` is concerned — measured — so a drop anywhere in a
   table arrives at the page around it looking exactly like a drop in the margin beside it. Without
   the test the word was inserted twice: once by the cell that had already claimed it, and once by the
   page, which then also deleted it from where it came from.
5. One e2e test, four assertions, each checked by putting its bug back: the line while the drag is in
   the air (sampled top to bottom of an empty cell), the cross-cell move, the own-cell move, and the
   page that must not take a drop the cell has answered for.

## Consequences

- A word dragged between two cells, out of a table onto the page, or from the page into a cell, is
  **moved**. The same gesture with Control held copies.
- The whole of a cell takes text, and says where it will land before the mouse comes up.
- A page's own margin now takes text as well, which it did not before. It is the same rule and it fell
  out of the same file; it has no test of its own.
- **A move between two documents is two undo stacks.** Undo in the receiving document takes the text
  back out; undo in the source puts it back. There is no way to make it one step without a
  cross-document history, which the product does not have and which CRDT undo (ADR 0001, Loro's undo
  manager) is deliberately not.
- The `note-text-taken` event is a second piece of shared vocabulary between bundles, alongside
  `note-embed-claim` (ADR 0077) and the `data-note-*` attributes.
- **Not changed:** a drag out of a read-only document is still a copy — it registers no range, so
  nothing is announced to it, and the text still lands wherever it was dropped. Nor does a **task
  item** move: it is dragged by a grip whose widget ignores events, so this never sees it, and its
  text lands in the cell while the item stays in its list.
