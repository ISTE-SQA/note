# 0072 — A table cell is the document editor in a box, and a page of many editors has one selected card

- **Status:** accepted
- **Date:** 2026-08-26
- **Revised:** 2026-08-26
- **Absorbs:** 0076, 0077
- **Related:** [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), [0025](0025-an-unsent-message-is-a-container.md), [0083](0083-an-embed-is-the-thing-itself.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)

## Context

A table cell used to be a `<textarea>` over a list of text blocks, and the model said so: a cell is
ordinary written content, not a place to hang a container. The `<textarea>` had one sound reason — the
browser gives back exactly the characters typed, so a pipe is a pipe and a newline is a newline with
nothing escaped, which is why a table here is not markdown. Its cost was everything a cell could not
be: _"a caption above a diagram is still the ceiling"_. The user's answer was the whole specification:
**"basically everything that can go into a document should be able to go there (this is like an
embedded document so to say)"**.

Making a cell an editor turned one editor per page into a dozen — a cell, a document embedded in a
cell, a table in _that_ — nested through shadow roots and mounted from different plugin bundles. Two
things that had held because the editor _was_ the page stopped holding: a cell is a box on screen
that the editor does not fill, and per-view state such as the selected card is no longer the page's.

## Options

- **A richer block list** (`kind: "embed"` beside `kind: "text"`). Rejected: drawing the list, a caret
  between blocks, what Enter does at the end of one — that is a second editor, and the first one
  already exists. It also fixes what a cell can hold to whatever the list enumerates.
- **A `document` container per cell.** Rejected on arithmetic: a ten-by-ten table is a hundred rows in
  the tree and a hundred CRDT documents to load before the grid can be drawn.
- **Drop `contain: inline-size` on a card in a cell** so it can ask for its width. Rejected: an
  embedded table's minimum contribution is its widest layout, so a nested grid would push the outer
  table off the side of the pane — the bug `contain` was added to fix, one level down.
- **Make the editor fill the cell.** Rejected: `.cm-note-host` is `flex: 0 0 auto` in a cell because a
  growing host fills a third of the window with one empty cell (446px for three words).
- **Coordinate selection through a module-level variable, or a registry on the shell.** A module
  variable is one per plugin bundle, so each editor believes it is alone. A shell registry is a
  cross-plugin platform contract for one bit, and needs every editor to deregister reliably.

## Decision

### 1. A cell is the document editor over the cell's own text

1. `NoteEditor` takes an optional `textOf: (doc) => LoroText`, defaulting to the document's `CONTENT`.
2. `TableCell` renders `NoteEditor` over `cellTextContainer(doc, rowId, columnId)` with the host's
   embed renderer, slash commands and extensions — built **once per grid**, not per cell. Everything a
   page has comes with it: live preview, headings, lists, task lists, code blocks, quotes, the slash
   menu, block grips, sidebar drops, and **an embedded container**.
3. **The CRDT shape does not change.** Same `LoroText` per cell, same per-character merge, two people
   in two cells of one row never touch the same text. `setCellText` stays for import, and a cell's text
   is still exactly the characters typed.
4. **Cell navigation is a `Prec.highest` keydown handler.** Tab, Shift-Tab, and the arrows at the edges
   of the text are reported to the grid, which decides where they land and calls `preventDefault` only
   if something moved; the handler returns `event.defaultPrevented`. Highest precedence because
   `editorSetup` ends with `indentWithTab`, and among equal precedence the earlier extension runs first.
5. `focusCell` and the search reveal find a cell's editor with `EditorView.findFromDOM` and dispatch a
   selection.
6. **`table.contains` is `["*"]`, and a table may be created in a table** (`plugins/table/manifest.ts`).
   A container made in a cell is filed under the **table**, as a document's embeds are filed under the
   document — so it is in the tree when the cell is off screen, and travels with the table.

### 2. A cell is a box, and all of it belongs to the cell

1. **A card in a cell has a floor width.** `--note-table-embed-min: 17rem` on `.note-table-cell`,
   applied as `min-inline-size` to a block embed inside one (`plugins/table/src/style.css`). A card
   carries `contain: inline-size`, so it contributes no width to what is above it; in a page the page
   gives it 512px, in a cell nothing does and a directory was drawn 98px wide, one letter to a line.
   `min-inline-size` survives containment, reaches the cell's min-content width and so automatic table
   layout; the column still decides the rest, up to the cell's `max-w-[26rem]`.
   **The trap:** `min(17rem, 100%)` is what a careful person writes first, and it resolves against the
   width being asked to grow — it computed to exactly the 98px it was written to replace. A plain
   length, never a `min()` against a percentage.
2. **The body `<td>` answers for the whole cell.** A row is as tall as its tallest cell, so the editor
   is thirty pixels at the top of a two-hundred-pixel box, and the space below was dead: a container
   dropped there fell through to `EditorPane.onDragOverBubble` and **opened in a tab**; a click focused
   nothing. The `<td>` takes `mousedown`, `dragover`, `dragleave` and `drop` (`TableView.vue`), each
   standing back for `defaultPrevented`, for anything inside `.cm-editor`, and for the column resizer.
   Over the text CodeMirror's own handlers run first and take it, so one drop stays one embed.
3. **What the dead space does.** A press puts the caret at the end of the cell's text. A container drag
   is offered to the cell's own editor (`offerBlockDrop` / `takeBlockDrop` / `endBlockDrop`, see
   [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)), so the insertion rule is drawn over the whole cell and the drop lands on that line
   through `placeEmbedInEditor` — through the **view**, never a splice behind a live binding, which
   would treat the change as its own and never apply it. A text drag is handed to the editor the same
   way. A block dragged from the page into a cell, or back out, moves rather than copies ([0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)).
4. `appendEmbedToEditor` stays exported from `@note/editor-document` for callers that genuinely mean
   the end of the text (a paste with no pointer).

### 3. One page, many editors, one selected card

1. **At most one card is selected on a page.** `onlySelectionOnThePage()` in
   `editor-document/src/editor/embed-select.ts`, part of `embedSelection()`: on `focus` of an editor's
   `contentDOM` it dispatches `note-embed-claim` on `document` with that element as `detail`; every
   editor listens, and one whose `detail` is not its own clears `selectedEmbedField`.
2. **On `document`, not bubbling.** An event from a cell's editor reaches its ancestors, and the page's
   editor is one — but the claim has to go both ways. `document` is where every editor, in every
   bundle and shadow root, can meet.
3. **Claim on focus, never clear on blur.** "Nothing has focus" is not "nothing is selected": the ⋯
   button, the resize grip and a confirmation dialog all take focus, and each is acting on the
   selected card. A click that lands on no editor leaves the ring where it is.
4. **Containment is not the test.** A cell's editor is inside the page editor's `contentDOM`, so "is
   focus still within me" is true for the page while the caret is in a cell — the bug, phrased as a check.
5. `showSelected` re-marks when **the field alone changes**: a claim carries no selection, doc or
   viewport change, so without it the state was right and the ring stayed on screen.

## Consequences

- A cell can hold a heading, a list, a code block, a quote and a container, and a cell is a drop and
  click target over its whole box.
- **A shared editor needs the host to say where it is.** `.cm-note-host .cm-content` is dressed for a
  pane — a centred measure, a top inset, `padding-bottom: 40vh` — and in a grid that last one was 380
  pixels under every cell. `flex: 1 1 auto` on the host fills a row with one empty cell. A document-
  scale heading makes one row three times its neighbours, so a cell clamps heading sizes and keeps the
  order. The table stylesheet overrides each of these; every one is right where it was written.
- `.note-markdown` states `width: 100%` beside its `margin-inline: auto`: an auto cross margin on a flex
  item turns off stretch, and a rendered document in a cell otherwise sized to its content — which a
  `contain`ed card does not contribute to.
- A column holding an embed cannot be dragged below 17rem. Visible and intended.
- The `<td>` handlers are per cell, unlike the grid's extensions; they need the row and column the
  extensions deliberately do not have. A prevented `pointerdown` suppresses the compatibility
  `mousedown`, which is why the resizer never reaches the handler — the exclusion is kept anyway,
  because that protection is incidental.
- The markdown projection carries a cell's markdown on one GFM line with pipes escaped; a block-level
  thing in a cell flattens there, which is GFM's property, not this decision's.
- `note-embed-claim` is shared vocabulary between bundles, like the `data-note-*` attributes. No
  registry means nothing to unregister: a destroyed view simply stops listening.
- Text selection still stops at an editor's edge — a cell and the page are different `LoroText`s.
- Not built: **remote cursors in a cell.** The host passes none. The original obstacle (one presence
  key per document) went with [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md); what is left is that nobody has wired it up.
- Not built: a cap on a cell's height. An embedded page in a cell is as tall as an embedded page.

## History

- 2026-08-26 — A table cell became the document editor over its own `LoroText`; tables may nest (was ADR 0072).
- 2026-08-26 — A card in a cell got a 17rem floor, and the `<td>` became a target over its whole box (was ADR 0076).
- 2026-08-26 — At most one selected card per page, claimed on focus through `note-embed-claim` (was ADR 0077).
- 2026-08-27 — A container dropped in a cell's dead space lands on the drawn insertion line, not at the end of the text ([0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)).
