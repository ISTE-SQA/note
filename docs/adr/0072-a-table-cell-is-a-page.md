# ADR 0072 — A table cell is a page

- **Status:** accepted
- **Date:** 2026-08-26
- **Supersedes:** the "cells are content, not a place to hang containers" line in `table/manifest.ts`,
  and the `<textarea>` in `TableCell.vue`
- **Follows:** [ADR 0011](0011-a-document-is-markdown-and-its-sections-are-containers.md) — the editor
  this borrows, and what "everything that can go into a document" means
- **Follows:** [ADR 0025](0025-an-unsent-message-is-a-container.md) — the composer did this first: the
  document editor, bound to something that is not a document container

## Context

A table cell held a list of blocks, there was one kind of block, and it was text. The model said so
out loud: _"A cell holds a list of blocks rather than a string. There is one kind of block and it is
text — a cell is ordinary written content, not a place to hang another container off"._ Earlier
versions could put an `embed` block in a cell; that was removed, and a cell that still had one showed
its text and ignored the rest.

The cost was everything a cell could not be. `PLAN.md` §13.2 item 19 put the ceiling exactly: _"a
caption above a diagram is still the ceiling"_. And the user's answer to it was the whole
specification for this ADR: **"basically everything that can go into a document should be able to go
there (this is like an embedded document so to say)"**.

The `<textarea>` was not a mistake, and its reasoning is worth keeping in view: the browser gives
back exactly the characters typed, so a pipe is a pipe and a newline is a newline with nothing
escaped anywhere — which is the whole reason a table here is not markdown. Everything below keeps
that property. What changes is what a person may type.

## Options

### A richer block list

Bring back `kind: "embed"` beside `kind: "text"`, and let a cell hold an alternating list of them.

Rejected, and it is the option the schema was already shaped for. It means a second editor: something
has to draw the list, put a caret between two blocks, decide what Enter does at the end of one, offer
a way to make the next. All of that exists, is a thousand lines, and is called the document editor.
It also fixes what a cell can hold to whatever the block list enumerates — a heading would be a third
kind, a code block a fourth.

### A document container per cell

A cell points at a `document` container, as an event's notes do (ADR 0024).

Rejected on arithmetic. A ten-by-ten table is a hundred containers, a hundred rows in the tree, a
hundred CRDT documents to load before the grid can be drawn. An event has _one_ notes page; a cell is
not that.

### The document editor, over the cell's own text

Chosen. The cell already holds a `LoroText`. `NoteEditor` already takes a document and binds
CodeMirror to `doc.getText(CONTENT)` through `loroCollab(doc, selector)` — a _selector_. So the
editor gains one optional prop, `textOf`, and a table cell hands it the text nested in its grid.

Everything follows from that and none of it was built here: live preview, headings, lists, task
lists, code blocks with highlighting, quotes, the slash menu, block grips, drops from the sidebar,
and **an embedded container**. A cell is a page in a box the width of a column.

The CRDT shape does not change at all: same `LoroText`, same per-character merge, same "two people in
two cells of the same row never touch the same container". `setCellText` stays for the import path,
and a cell's text is still exactly the characters typed.

### What a cell may contain

`contains: []` becomes `contains: ["*"]`, and `table` adds itself to its own `creatableIn`. A
container made inside a cell is filed under the **table**, the way a document's embeds are filed
under the document — so it is in the tree when the cell is not on screen, and a table dropped in a
mail draft takes its embeds with it.

## Decision

1. `NoteEditor` takes an optional `textOf: (doc) => LoroText`, defaulting to the document's `CONTENT`.
2. `TableCell` renders `NoteEditor` over `cellTextContainer(doc, rowId, columnId)`, with the host's
   embed renderer, slash commands and extensions — all built **once per grid**, not per cell.
3. Cell navigation is a `Prec.highest` keydown handler: Tab, Shift-Tab and the four arrows at the
   edges of the text, reported to the grid, which decides where they land and prevents the event only
   if something moved. The handler returns `event.defaultPrevented`, which is how "the grid took it"
   comes back.
4. `focusCell` and the search reveal find the cell's editor with `EditorView.findFromDOM` and dispatch
   a selection, where they used to set a `<textarea>`'s range.
5. `table.contains` is `["*"]`, and a table may be created in a table.

## Consequences

- A cell can hold a heading, a list, a code block, a quote — and a container. Proven in a browser: a
  `/table` inside a cell created a child of the table and drew the nested grid in place.
- **A shared editor needs the host to say where it is.** `.cm-note-host .cm-content` is dressed for a
  pane: a measure it centres itself in, a top inset, and `padding-bottom: 40vh` so the last line of a
  document can be scrolled to the middle of the screen. In a grid that last one is 380 pixels of
  nothing under every cell — an empty three-by-three table measured 423px per row before the plugin's
  stylesheet took the page furniture off. Every one of those declarations is right where it was
  written and wrong here.
- Two more of the same shape, both found by looking rather than by testing: `.cm-note-host` is
  `flex: 1 1 auto`, which fills a table row with one empty cell — but the same declaration on the
  editor _inside_ it takes its width to nothing, because that one is an item of a row. And a heading
  at the document's `1.75em` with most of a line above it makes one row three times its neighbours,
  so the cell clamps the scale without flattening the order.
- **Tab is a precedence question.** `editorSetup` ends with `keymap.of([...defaultKeymap,
indentWithTab])`, and among handlers of equal precedence CodeMirror runs the earlier extension
  first — so a cell's Tab indented the cell and the grid never heard about it.
- The markdown projection is unchanged in shape and now carries markdown: a cell's `# Quarter` goes
  into the GFM table as `# Quarter`, on one line, with pipes escaped. A block-level thing in a cell
  flattens there, which is a property of GFM rather than of this decision.
- The two e2e specs that addressed a cell as a `<textarea>` now address the editor.
- Not built: a cell has **no remote cursors**. The presence plugin publishes under one key per
  document, and a grid of cells would be a hundred publishers overwriting each other. Cells never had
  them.
