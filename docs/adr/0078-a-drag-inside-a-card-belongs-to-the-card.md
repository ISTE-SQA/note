# ADR 0078 — A drag that starts inside a card belongs to the card

- **Status:** superseded by [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0076](0076-a-cell-is-a-box.md) — which made the whole cell a target for a container
  from the sidebar, and is the work this was reported against
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — an editor inside an editor, which is what
  makes both of the questions below askable at all
- **Related:** [ADR 0012](0012-one-drag-many-drop-targets.md) — one drag, many drop targets, and the
  innermost one wins

## Context

Two reports, one gesture: "I can still not drag a block like an embed into a table", and "I can drag
text, but the target area is insufficient: the whole cell should act as target".

Dragging a card from a page into a cell of the table on that page did **nothing at all** — no embed,
no tab, no move. Two independent bugs sat on top of each other, and both are a page being certain that
a drag inside it is its own.

**The page answers for the drop before the cell can.** `block-drag.ts` takes `dragover` and `drop` on
the editor's scroller in the **capture** phase while one of its blocks is in the air, and stops
propagation. That is right over the page's own text, and it is what keeps CodeMirror's `drop` from
pasting the drag's `text/plain` in as well as moving it. Over an embedded container it is wrong: since
ADR 0072 a cell is a document and can take a container exactly as the page can, so a drop aimed at one
has a second and better meaning. The page took it anyway and reordered the card to where it already
was.

**And the drag was already the wrong drag by then.** `dragstart` was read off `event.target`, which is
retargeted at every shadow boundary it crosses — so a drag starting anywhere inside an embedded
container arrived as a drag of the card that contains it. Dragging a _word_ between two cells filled
`dataTransfer` with the **table's own id**, and the drop was then read as an attempt to embed the table
inside itself. `EmbeddedContainer.vue` already said what should have happened, in a comment written
when the caption became the grip: the strip is chrome, and "everything below belongs to the container
inside, whose own drags are its business". Nothing enforced it.

**A cell took containers over its whole box and text nowhere.** ADR 0076 gave the `<td>` `dragover`
and `drop`, standing back on `defaultPrevented` — which works for a container because the editor's own
handler prevents the default over the text and says so. Text has no such handler: `contentDOM` is
`contenteditable` and the browser takes a text drop on one **natively**, with nothing prevented. So
the `<td>` saw no difference between a word aimed at the middle of the cell and one aimed at the empty
space below it, and took neither.

## Options

### Who answers for a drop over an embedded container

**The page, as now.** Rejected by the report.

**The page, unless the pointer is over a cell.** Rejected — it puts a table-shaped exception in the
document editor, and the next container that accepts a drop would need another.

**Whoever prevents the default, which is how the rest of the product arbitrates.** Chosen. Over an
embed the capture handlers let the event through and a **bubble** pair decides on the way back up: if
something inside took it, the page stands back and its insertion line goes; if nothing did, the drop is
still the page's and the reorder still happens. That keeps a picture, a card that accepts nothing, and
the table's own chrome as blocks you can drag a heading past.

Capture is kept everywhere else, and the reason it existed is safe here: CodeMirror ignores an event
that came out of a widget whose `ignoreEvent` is true (`eventBelongsToEditor`), which every embed's is,
so nothing of ours pastes the text a second time.

### How a page tells its own drag from a container's

**`event.target`.** Rejected: it is the retargeted one, and that is the bug.

**`composedPath()`.** Chosen. Every root involved is `mode: "open"`, so the path is not retargeted and
`path[0]` is the element the person actually took hold of, several shadow roots down and named. The
first `.cm-editor` on the way out is whose drag it is — which also settles a card nested in a cell,
whose caption belongs to the **cell's** editor and not to the page's.

**A `dragstart` handler inside the embed that stops propagation.** Rejected. It would need every plugin
to remember to do it, and a plugin that forgot would be hijacked exactly as before — the same class of
contract as "every container implements `toText()`", but for something a plugin author has no reason to
think about.

Being inside the right editor is not enough on its own, because the caption and the table's chrome are
inside no editor of their own. So it must also be a **grip**: the page's own
(`.cm-note-block-handle`), or an embed's caption, which now says so with `data-note-embed-grip` rather
than being inferred. One more piece of `data-note-*` vocabulary between the shell and the editor, on
the same footing as `data-note-embed` itself.

### What a cell does with dropped text

**Where the pointer is.** Not available: outside the text there is no insertion point, which is the
same reason `appendEmbed` gives about a message.

**At the end of the cell.** Chosen, because it is where the next thing typed would go — and the press
that misses the editor and the container dropped in the same space already agree on that (ADR 0076).

**Move or copy.** Out of another editor it is a **copy**, which is what CodeMirror does between any two
editors: `inputState.draggedContent` belongs to the view handling the drop, and that is never the view
the text came from. Out of its **own** cell it is a **move**, and that one this code has to make
itself, because the drop never reaches the editor that would have made it. Without it the word is in
the cell twice, which is the one outcome nobody dragging something means.

## Decision

1. `block-drag.ts` stands back over `.cm-note-embed-block` in the capture phase and decides on the
   bubble phase instead, on `defaultPrevented`. Its `dragover` and `drop` are registered in both.
2. `blockFrom` reads `composedPath()`: the innermost `.cm-editor` must be this view's, and the drag
   must have started on a grip — `.cm-note-block-handle` or `[data-note-embed-grip]`.
3. `EmbeddedContainer.vue`'s caption button carries `data-note-embed-grip`.
4. The table's `<td>` takes a text drag as well as a container, told apart by what the drag carries.
   Text only when the pointer **missed the editor**, since nothing prevents the default over
   `contenteditable` and taking every text drag would land the aimed ones at the end of the cell.
5. Two e2e tests in `documents.spec.ts`, each checked by putting its bug back — all four of them, the
   copy-instead-of-move included (`"DragmeDragme"`).

## Consequences

- A card, a heading or a fenced block can be dragged from a page into a cell of a table on that page,
  and a cell is a target for text over its whole box.
- **A block dropped into a cell is embedded there, and stays where it was.** That is the rule for every
  other document (`block-drag.ts`: "dragging a block into another document does not move it"), and a
  cell is a document. It is more visible here than anywhere else, because both ends of the drag are on
  screen at once — if it turns out to read as a bug rather than as a rule, the place to change it is
  that rule, not this cell.
- A drag inside an embedded container is now invisible to the page around it. That is the point, and it
  is also the cost: an embed whose own view does nothing with a drag no longer offers the page's
  reorder over its whole surface, only over the wrapper around it and its caption.
- **Not changed:** a task item still moves only inside its own list (`task-drag.ts`), so dragging one
  into a cell does nothing. Standing that handler back the same way would land the item's text in the
  cell while leaving the task in the list — a copy, on a gesture that looks like a move — and choosing
  between those is a decision of its own.
