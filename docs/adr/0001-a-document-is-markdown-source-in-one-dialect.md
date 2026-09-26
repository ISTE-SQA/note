# 0001 — A document is markdown source in one dialect, and what it says is in the text

- **Status:** accepted
- **Date:** 2026-08-12
- **Revised:** 2026-09-15
- **Absorbs:** 0031, 0168
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)

## Context

`Note.md` §7.1 asks for an editor whose defining behaviour is not stock anywhere: the line under the
cursor shows raw markdown, every other line renders. Not WYSIWYG, not a split preview.

Four other requirements constrain the choice as much:

1. **Copy/paste fidelity is first-class.** A selection holding embeds, tables and formatting must
   round-trip into another document, a mail, a chat message or a wiki page.
2. **Embeds are containers, not text**, and are mirrored into `container_reference`.
3. **Tables are containers, not markdown** — a cell can hold arbitrary containers.
4. **The server is a full peer** (D2). It maintains `title`, the search index and the agent's text
   projection with no browser in the loop, so `toText()` has to run in Node, without a DOM.

`packages/editor-document` is not just the document plugin's insides. Mail compose, the RocketChat
and chat composers, wiki rendering and the agent's input and output reuse it, so whatever is chosen
is chosen five more times. The CRDT is settled (D2: Loro); the question is what sits on top of it and
what the bytes in `crdt_update` mean.

## Options

- **ProseMirror + `loro-prosemirror`.** Mature, but a ProseMirror document holds structure, not
  markup: there is no position for the `**` around a bold run. Raw markdown on the cursor's line
  means a second text buffer per block, or schema nodes for markup characters. `prosemirror-markdown`
  round-trips a subset, and not the same subset in each direction.
- **A Loro-native block editor** (a `LoroText` per block in a `LoroMovableList`). Real block moves,
  but it means writing selection across blocks, IME, mobile, accessibility and virtualisation
  ourselves. That is a project, not a milestone.

## Decision

**CodeMirror 6 over markdown source, one `LoroText` per document, parsed by `@lezer/markdown`.**

### 1. The CRDT payload is markdown source

`doc.getText("content")` **is** the document — not a projection of a richer model. Raw markdown on the
cursor line is the storage with the decorations switched off, and the server's half is trivial:
`packages/server/src/containers/content.ts` reads the text out of the CRDT with no DOM and no schema.

The binding is ours: `packages/editor-document/src/editor/crdt.ts` (sync and undo) and
`editor/presence.ts` (remote carets). `loro-codemirror` was the starting point and is no longer a
dependency — its undo dispatched inside a transaction and dropped the text, and its caret layer
carried identity the platform already has ([0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md)). Undo is Loro's, per peer, one
`UndoManager` per `LoroDoc` ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)); CodeMirror's own history is off whenever a CRDT is
behind the editor (`setup.ts`).

**`SyncBinding` skips only its own origin.** Each binding stamps `note-editor-<n>` on its commits and
skips events carrying that stamp, not every `local` event: two editors bound to one `LoroText` in one
window (an embedded document typed in, [0083](0083-an-embed-is-the-thing-itself.md)) are the same peer, and skipping `local` left
the second one stale. The one case the origin cannot separate is an undo, which Loro stamps `undo` for
every view; the view running it is named in `undoingIn` and stands back, and every other view draws it
as a remote edit.

### 2. One markdown dialect, defined once

`packages/editor-model` owns the single parser (`src/dialect.ts`). The editor's decorations, the
read-only renderer, the export projection and the server's title, search and text jobs all parse with
it. Two parsers means two dialects and a slow divergence between what the editor shows and what search
indexes.

It is a package of its own because it is pure TypeScript built by `tsc -b` and imported by the
**server**, while `editor-document` holds `.vue` files and CodeMirror and is only built by Vite. The
server must not import Vue to derive a title.

What the dialect is today (`noteMarkdownExtensions`):

- **GFM minus indented code and minus pipe tables.** Four spaces is how people indent a wrapped list
  item; it silently became a code box. A pipe table cannot hold a pipe, a newline or a container, so
  `| a | b |` is prose, and pipe syntax is an _import_ format only: `editor/table-import.ts` turns it
  into a real table container and an embed.
- **The embed**, `!embed[<containerId>]{mode=embed}` — see 3.
- **The emoji shortcode** — see 5.
- **RocketChat's timestamp**, `<t:1758441600:R>` (`src/timestamp.ts`), in `@rocket.chat/message-parser`'s
  grammar so a composer here and a RocketChat client read the same text.
- **An option list after a picture**, `![alt](src){width=45}`, claimed only when it parses as an
  option list _and_ names a width, so `![a](b){citation needed}` stays a picture and two words.

**Every addition is a compatibility commitment to documents already stored.** Add syntax rarely.

### 3. Embeds are a markdown node, not a sibling Loro container

An embed is written in the source, parsed into an `Embed` node, and drawn by a widget decoration that
mounts the target. It moves with the text under a CRDT splice, survives undo as one operation and
copies by being copied. `container_reference` is **derived** from it server-side by `findEmbeds`
(`src/embeds.ts`), which is why `matchEmbed` rejects anything that is not a well-formed container id:
the syntax must not smuggle strings into `container_reference`.

Options are `mode` (`embed`, the default, or `link` — a reference badge, [0176](0176-a-reference-to-a-container-is-a-badge-however-written.md)), `width` and
`export` (the format this embed leaves as when the text is sent). Options are written only when
chosen, and unknown ones are dropped on read.

**A table is a container that a document embeds** — plugin `dev.note.table`, CRDT schema `table@1`, a
movable list of columns, one of rows, and a map of cells each holding blocks. A cell is itself the
document editor ([0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)). The editor needs exactly one non-text primitive.

### 4. How wide something is belongs in the text, as a percentage

Three defaults, in order of who knows best (`ContainerTypeImpl.embedSize`):

1. **`natural`** — the type knows its width. The card is `inline-size: fit-content` and gives up
   `contain: inline-size`, so declaring it promises a modest minimum width. Calendar event, table.
2. **`measure`** (the default) — capped at `--note-embed-measure`, a cap and not a size, so a small
   thing stays small. Drawings, embedded documents, the wiki's page.
3. **`page`** — the type is prose, draws no card, and takes the page's width. A citation. **A type
   that draws a card does not want this**: its border lands on the page's own measure and stops being
   a frame.

A type can override these per instance with `embedShape` ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)).

**A width written on one embed beats all three**: `{width=45}` on an embed or a picture, set by
dragging the card's trailing edge and cleared by double-clicking it. It lives in the text for the
reasons the embed does — it splices, undoes, copies and syncs with no second store. **It is a
percentage and there is no pixel form**: the same document is read in a pane, a split pane, a chat
message, a mail and a PDF page. The floor is 10% (`MIN_WIDTH`), so the handle can still be grabbed;
the ceiling is 100%. Outbound text is stripped of widths (`stripWidths` in `editor/outbound.ts`).

**A `table@1` column carries a percentage of the grid**, all columns or none, and the boundary between
two columns is a handle drawn like the outer one. Both are proportions, so narrowing the table keeps
the arrangement.

### 5. Emoji are RocketChat shortcodes in the source

The composer is this editor and RocketChat writes `:shortcode:` with JoyPixels' names, so the source
holds the shortcode and the character is drawn. Storing the character would need a converter each way
at the RocketChat boundary.

- The `Emoji` node parses only names in the table; `:foo:`, `12:30:45` and anything in code stay text.
  JoyPixels' alternates (most of GitHub's spellings) are read; completion writes the canonical name.
- `scripts/emoji-table.mjs` generates `packages/editor-model/src/emoji-data.ts` from `emoji-toolkit`,
  a dev dependency read only by that script.
- Live preview shows the shortcode only on the line being edited, like a heading's `##`.
- `:` plus two characters at the start of a word opens completion in the slash-command menu
  (`editor/emoji-complete.ts`), so `Note:` and `:D` do not.
- Every projection out gets the character — rendered view, PDF, mail HTML and plain text, clipboard,
  text projection, titles — **except a RocketChat message**, which is sent as markdown and keeps the
  shortcode. Nothing converts at the RocketChat boundary.

## Consequences

- **Easy:** live preview, `toText()`, export and indexing, copy/paste (a fragment is a substring plus
  the embedded ids, `application/x-note-fragment` beside `text/html` and `text/plain`), reuse by
  every composer, long documents (CodeMirror renders the viewport), remote carets (offsets in a
  `LoroText`, carried as Loro `Cursor`s).
- **Hard:** formatting is characters, so two peers bolding one word produce `****word****`. No prompt
  (D2 forbids conflict UI); it is visible and self-repairable. Block reordering is delete-plus-insert,
  so a concurrent edit to a moved block can be lost; the answer, if it becomes a complaint, is a
  move-aware block order, not a rewrite.
- **Reversing it:** the storage format is the commitment, the editor is not. Swapping CodeMirror for
  something else over markdown is package-local; a structured model is a migration of every
  `crdt_update` row.
- **Bundling:** plugins share the shell's Vue and `loro-crdt` through `globalThis.__noteRuntime`
  ([0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)) — a second Loro WASM breaks `Cursor`s as a second Vue breaks VNodes. CodeMirror
  has no singleton and is bundled per plugin; `@note/editor-document` would join the runtime only if
  that duplication becomes measurable.
- **Resizing must not remount.** `EmbedWidget.eq` ignores the width and `embed-resize.ts` applies it
  to the DOM. A widget that is not `eq` is destroyed, and with it the mounted container and its CRDT
  subscription — sixty times a second during a drag.
- **The handle is the outline of the thing**: it has no hairline of its own and lights the border
  already there, positioned against the box the container marked as drawn (`traceExtent`), falling
  back to the card's box. What a container marked is clipped to the card first: a table wider than
  its card has cells far beyond the visible edge, and chrome placed against those floats in the page.
- **Whether the chrome is up is one custom property**, `--cm-note-embed-menu-shown`. The handle and ⋯
  button are siblings of the card (it is a shadow host), so anything keyed on the card's `:hover` hides
  itself as the pointer reaches it. Every wrapper declares a default, or it inherits into nested embeds.
- Hosts that mount an event themselves (the RocketChat invitation card, the mail reader) read
  `data-note-embed-size` off their mount point and shrink to fit.
- **Column shares are honoured under automatic table layout**, so a column cannot go narrower than its
  longest word. `table-layout: fixed` cannot be used: it takes the table's width from percentage
  columns that have none yet, and the grid collapses to its minimum (429px for text needing 753).
- **A share must be a plain percentage.** `calc((100% - var(--note-table-grip)) * 0.6)` is valid CSS
  that Chromium's table layout silently ignores; the grip gutter has a length of its own instead.
- A document's search text contains `🚀`, not `rocket`. HTML pasted from elsewhere keeps Unicode
  emoji, so a document can hold both forms; both render the same.
- The RocketChat reaction picker's table is checked against `emoji-data.ts` in its tests. Bumping
  `emoji-toolkit` means rerunning the script and committing the regenerated file.

## History

- 2026-08-12 — CodeMirror over markdown source in one `LoroText`, one dialect in `editor-model`,
  embeds as a node, tables as containers; indented code and GFM tables removed from the dialect.
- 2026-08-17 — widths: `embedSize` natural/measure/page and a per-embed percentage in the text,
  column shares in `table@1` (was ADR 0031).
- 2026-08-20 (undated in the records) — the sync and undo binding became the repository's own.
- 2026-08-27 — `SyncBinding` skips only its own origin, so one text can have several editors (from ADR 0083).
- 2026-09-06 — `loro-codemirror` dropped; remote carets drawn from platform presence (from ADR 0126).
- 2026-09-15 — emoji stored as RocketChat shortcodes (was ADR 0168).
- 2026-09-17 (undated in the records) — `--note-embed-measure` became five eighths of `--note-measure`
  instead of 32rem, and the wiki's page moved from `page` to `measure`.
- 2026-09-21 (undated in the records) — RocketChat's `<t:…>` timestamp added to the dialect.
- 2026-09-22 (undated in the records) — inside an editor the embed measure is the whole column
  (`.cm-note-host`); rendered chat keeps the five-eighths ratio.
