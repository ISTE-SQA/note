# 0012 — One drag, many drop targets: the target decides, and says so before the drop

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-09-06
- **Absorbs:** 0078, 0079, 0081, 0082, 0098, 0127
- **Related:** [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), [0016](0016-a-container-reserves-the-box-it-drew-and-chrome-climbs.md), [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)

## Context

Anything that names a container — a sidebar row, a tab, a block of a page — can be picked up, and
anything that takes one should accept it: another document, a tab strip, a pane, its border, the file
tree, a message being written. What a drop _does_ depends on where it lands, not where it started.

Since a table cell is an editor ([0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)), a page is a dozen CodeMirror views in several
shadow roots and several plugin bundles. Most of what makes drag and drop hard here follows from
that: CodeMirror moves text only within one view, `event.target` is retargeted at every shadow
boundary, a module-level registry is a different object in each bundle, and a cell's `<td>` is much
bigger than the editor in it.

## Options

- **A drag per source, with the missing pairs added**, or **a central drag manager** that both ends
  register with. Rejected: every new target would learn every payload, and the pairs are not
  arbitrary — they are all "somebody dropped a container here".
- **A registry of live drags** shared between editors, or reaching into CodeMirror's
  `inputState.draggedContent`. Rejected: a plugin bundles its own copy of every module, and
  `draggedContent` is private and names a range the receiver cannot dispatch to. Editors on one page
  coordinate by **DOM events on `document`**, which cross shadow roots and bundles, and whose worst
  lost-end outcome is a copy.
- **Stretching a cell's editor to fill the `<td>`.** Rejected: `.cm-note-host` growth is switched off
  in a table with a measurement behind it — a table that is a pane would fill a third of the window
  with one empty cell. The host lends its box to the editor instead (§5).

## Decision

### 1. One payload; targets decide

A drag carries one flavour, **`application/x-note-container`** (`CONTAINER_DRAG_TYPE`,
`containerDragSchema` in `packages/protocol/src/containers.ts`, so plugin code on either end agrees).
It names `containerId`, an **`origin`** (`tree`, `tab`, `block`), and, where they apply, `containerIds`
(rows marked in the sidebar and picked up together, grabbed row first), `tabId`, and for a block its
`documentId`, range and a `dragId`.

**`origin` is read only by the source** recognising its own drag coming back — never so that a target
can refuse a source. A target that acted on it would reintroduce the coupling this record removes.

### 2. What each target does

| Target                               | Outcome                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| a row of the file tree               | a `tree` drag is **filed** — moved, or linked where a move is refused; a tab or block leaves a **link** |
| a tab strip                          | opens it as a tab at the insertion point; a `tab` drag reorders                                         |
| the border strip of a pane           | splits and opens it there                                                                               |
| the middle of a document             | a **reference** in the text, or an **embed** between blocks with shift held; a moved block embeds       |
| the middle of a pane showing a place | **filed** there, by the row's rule                                                                      |
| the middle of anything else          | opens it as a tab in that pane                                                                          |
| a message being written              | a **reference**, always                                                                                 |

- **Filing is one rule** (`placeInside` / `place` in `client/src/state/placement.ts`), shared by
  `ContainerRow` and `EditorPane`: moved where the destination will hold it, linked where it will not,
  and linked across owners ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)). A tab or a block files a **name**, never the container.
  "A place" is any **structural** container — a directory, a wiki category, a calendar's month — not a
  type named here. A drop nothing will hold still opens a tab: the gesture lands somewhere.
- **Shift means "the other one."** A host says what a plain drop leaves (`dropModeOf`,
  `editor-document/src/editor/drop-mode.ts`): a page and a table cell leave a reference
  (`!embed[…]{mode=link}`, a badge — [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)) and a composer an embed; shift asks for the other. A
  **block** carried in from another editor (a card, a section) embeds either way unless shift asks for a
  reference, because it is being moved, not named; it is recognised during `dragover` by a second
  flavour, `BLOCK_DRAG_TYPE`. The pointer says which is on offer before the mouse comes up: `copy` for
  an embed or a link-filing, `link` for a reference, `move` for a move.
  An embed that would put a page inside itself is quietly downgraded to a reference, with a toast.
- **A message is a record of what was said.** The agent's composer, a mail draft and a RocketChat
  message take a container only as a reference (`plugins/chat/src/lib/chat-drop.ts`); shift changes
  nothing there. An embed would change after sending, and a move would take something out of a tree.
- **The pane decides its edges first**, in the capture phase, and lets the middle through only to a
  view that declares `acceptsEmbeds` (a document, the chat, a canvas). The split band is 8% of the pane
  over such a view and 25% otherwise. A reserved box ([0016](0016-a-container-reserves-the-box-it-drew-and-chrome-climbs.md)) is not border, so dropping on a
  composer attaches rather than splits. What the view underneath leaves untaken (`defaultPrevented`
  unset on the bubble) is the pane's middle again, and opens a tab.
- **A split never opens backwards.** The left edge of a pane already showing what is dragged falls
  through to the middle rather than putting it beside itself.

### 3. Inside a document: where it lands, drawn first

- **A block lands between blocks.** A container (not a reference) shows a rule between two blocks
  (`block-drop.ts`, the same `cm-note-block-drop-before`/`-after` classes `block-drag.ts` uses), chosen
  by `insertionLineAt` — above the line under the pointer in its top half, below it otherwise — and
  lands at the start of that line, read from the state field at drop rather than recomputed. An empty
  line is one gap, and a drop there fills it without adding a blank line. The text caret is hidden
  while the rule is up (`cm-note-block-dropping`). **It never splits a line of text.**
- **A reference is a word**, and lands at the caret, where it was aimed.
- **Never ask the precise `posAtCoords` about a drop.** It answers `null` on any line with no
  characters — an empty composer, an empty cell, a blank paragraph, most of the places people drop
  into. `dropPointAt(view, event)` (exported from `@note/editor-document`) is the one call; caret and
  insert both come from it, so what is promised and what happens cannot disagree.
- **The caret is ours**: `drop-caret.ts` replaces CodeMirror's `dropCursor` in `editorSetup`, keeps the
  `.cm-dropCursor` class, can be driven from outside (`showDropCaret`/`hideDropCaret`) for margins
  CodeMirror discards `dragover` in, and does not clear on a `dragleave` between two elements inside
  the content.

### 4. Whose drag it is

- **`composedPath()`, not `event.target`.** A drag started inside an embed used to arrive as a drag of
  the card around it — a word dragged between two cells carried the table's id. `blockFrom` requires
  the innermost `.cm-editor` on the path to be this view's **and** the drag to start on a grip:
  `.cm-note-block-handle`, or an embed caption marked `data-note-embed-grip`.
- **Over an embed, whoever prevents the default answers.** `block-drag.ts` takes `dragover`/`drop` in
  the capture phase over its own text (so CodeMirror does not also paste `text/plain`), but stands back
  over `.cm-note-embed-block` and decides in the bubble phase: if something inside took it, the page
  lets go. Margin handlers test `defaultPrevented` first for the same reason — an embed is not inside
  its host's `contentDOM` as far as `contains()` is concerned, so without the test one drop inserts
  twice.

### 5. Move or embed

- **Text dragged between any two Note editors moves.** `text-drag.ts`, in every editor's setup, marks
  the drag with `application/x-note-text-drag` (a _type_, because only `types` are readable during
  `dragover`); the editor that inserts announces `note-text-taken` on `document`, and the one holding
  the range — mapped through changes while in the air — deletes it. Control or Alt at the drop copies.
- **A block moves within one page, and embeds anywhere else.** The receiver announces
  `note-block-taken` with the source document, range and its own element; the source deletes the
  **whole lines** only if `sharesAPage` holds and the range matches the `dragId` it armed at
  `dragstart`. `sharesAPage` compares the **outermost shadow root** — the surface a tab put on screen —
  so page, cell, and a document in a cell are one page, and two panes are two. The `dragId` matters:
  every cell reports the _table's_ id, and matching on id and range alone once emptied the same lines
  from every cell in the table.
- **A block dropped into another document never moves.** Moving text between documents is what cut
  and paste is for; a drag that deleted a section from one page while adding it to another is too
  much consequence for a gesture people make by accident. `block-drag.ts` reorders within its own
  document; everything else is an embed.
- **A host with a box bigger than its editor lends it.** `offerTextDrag`/`takeTextDrag`/`endTextDrag`
  and `offerBlockDrop`/`takeBlockDrop`/`endBlockDrop`; the table's `<td>` calls all six, so the whole
  cell draws the caret or the rule and the drop lands where it was drawn. Below the last line the
  imprecise lookup answers "end of document", which is what that space means. An editor's own margin
  is claimed the same way (`marginText`, `marginDrop`).

## Consequences

- A new draggable thing implements one `dragstart`; a new target reads one flavour. Pairs nobody
  wrote — a tab onto the file tree, a heading into another document — exist because they are the same
  two halves as everything else.
- The payload is part of the plugin contract in `@note/protocol` and cannot change without a version.
- **A move between two documents is two undo steps in two histories**; undo in the receiver takes it
  out, undo in the source puts it back. Within one page the shared undo scope orders them
  ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).
- `note-text-taken`, `note-block-taken` and `note-embed-claim` ([0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)) are shared vocabulary
  between bundles, alongside the `data-note-*` attributes. They work because each carries a claim about
  the present. All of them exist only because a table is a separate bundle; moving it into the document
  editor's bundle would turn them back into module state.
- A drag inside an embed is invisible to the page around it: an embed whose own view does nothing with
  a drag offers the page's reorder only over its wrapper and caption.
- Nothing is added to the plugin API for filing; a plugin drawing a listing does not know its pane is
  a drop target.
- Not built:
  - A **task item** moves only within its own list (`task-drag.ts`). Dropped into a cell its text lands
    there while the item stays — a copy on a gesture that looks like a move — and choosing is its own
    decision.
  - A drag out of a **read-only** document is a copy.
  - Dropping onto a **row of a listing** to file into a subfolder without opening it; the pane is one
    target, for the place it is showing.

## History

- 2026-08-13 — one payload, targets decide; a block dropped in another document was to move its text
  (was ADR 0012).
- 2026-08-13 — amended the same day: a drag never moves content between documents; `origin` read only
  by the source (was ADR 0012).
- 2026-08-26 — a drag inside a card belongs to the card: `composedPath()`, grips, bubble-phase
  arbitration over embeds (was ADR 0078).
- 2026-08-26 — text dragged between editors moves; hosts lend their box to the editor (was ADR 0079).
- 2026-08-27 — a block lands between blocks and draws the rule first (was ADR 0081).
- 2026-08-27 — a block moves within one page; cells take block drops over their whole box (was ADR 0082).
- 2026-08-28 (undated in the records) — "one page" became "one outermost shadow root", after a card
  dragged between two cells of one table stayed in both.
- 2026-11-24 — A plain drop into a page or a table cell leaves a reference and shift embeds (it was the
  other way round); composers keep embedding, and a moved block keeps embedding.
- 2026-08-29 — drops use `dropPointAt` and Note's own drop caret (was ADR 0098).
- 2026-09-06 — the middle of a pane showing a place files what is dropped (was ADR 0127).
