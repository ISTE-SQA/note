# 0001 — Document editor core

- **Status:** accepted
- **Date:** 2026-08-12

## Context

`Note.md` §7.1 asks for an editor whose defining behaviour is not stock anywhere:

> the line under the cursor shows raw markdown, every other line renders. (Not WYSIWYG, not a split
> preview.)

Four other requirements constrain the choice at least as much:

1. **Copy/paste fidelity is first-class.** A selection containing embeds, tables and formatting must
   round-trip into another document, a mail, a chat message or a wiki page, via a canonical
   `application/x-note-fragment` payload alongside `text/html` and `text/plain`.
2. **Embeds are containers, not text.** `{ sourceContainerId, targetContainerId, mode, placement }`
   lives inside the source's CRDT document (§3.3) and is mirrored into `container_reference`.
3. **Tables are containers, not markdown** — each cell can hold arbitrary containers.
4. **The server is a full peer** (D2). It maintains `title`, the search index and the agent's text
   projection with no browser in the loop, so `toText()` has to run in Node, without a DOM.

And one that is easy to overlook: `packages/editor-document` is not just the document plugin's
insides. Mail compose, chat compose, wiki rendering and the agent's chat input and output all reuse
it, so whatever is chosen is chosen five more times.

The CRDT is settled (D2: Loro), so the real question is what sits on top of it, and what the bytes in
`crdt_update` actually mean.

## Options

### A. ProseMirror + `loro-prosemirror`

The mature option, and the binding exists and is maintained by the Loro authors. ProseMirror brings a
validated document schema, a well-understood transaction model, `DOMParser`/`DOMSerializer` for
clipboard work, decorations, node views and a decade of input-method and browser-quirk fixes.

What it costs is precisely the headline feature. A ProseMirror document contains _structure_, not
markup: there is no position in the document for the `**` around a bold run, because the asterisks
are not there. Showing raw markdown on the cursor's line therefore means one of

- serialising the active block back to markdown, editing that in a separate text buffer inside a node
  view, and re-parsing on the way out — two documents, two coordinate spaces, and every remote update
  arriving into the block a user is editing has to be translated across them; or
- inventing document nodes for the markup characters themselves, i.e. re-implementing markdown source
  inside a schema designed to abolish it.

Round-tripping is also lossy in the other direction: `prosemirror-markdown` covers a subset, and the
subset is not the same on the way in and the way out. For a product whose storage format is markdown
and whose export path is markdown, "lossy round-trip" is a recurring bug, not an edge case.

### B. A Loro-native editor written from scratch, blocks as CRDT nodes

Each block is its own node — a `LoroText` for its source, a `LoroMap` for embeds and tables — held in
a `LoroMovableList`. Block moves become real move operations, which is genuinely better than any
text-splice model, and the data model matches §3.3's description of embeds most literally.

It also means writing the editing surface: selection across block boundaries, multi-block paste,
IME composition, mobile, accessibility, screen-reader semantics, and a virtualisation story for long
documents. That is not a milestone, it is a project, and it would be re-debugged in every browser we
support.

### C. CodeMirror 6 over markdown source, with live-preview decorations

The document _is_ markdown text. A `LoroText` holds it; `@lezer/markdown` parses it incrementally;
CodeMirror decorations hide the markup and draw the rendered result everywhere the cursor is not.
This is exactly how Obsidian's Live Preview works, which is the strongest available evidence that the
behaviour §7.1 asks for is reachable this way and not merely conceivable.

`loro-codemirror` supplies the three pieces that would otherwise be the hard parts: `LoroSyncPlugin`
(the `LoroText` ↔ editor binding), `LoroEphemeralPlugin` (remote cursors and selections over an
`EphemeralStore`, which is what our unused `presence` channel was always for), and `LoroUndoPlugin`
(undo that respects other peers' edits instead of reverting them).

The cost is that formatting is characters, so two people can concurrently produce `****word****`;
that block-level drag-to-reorder is a splice rather than a move; and that anything not expressible in
markdown needs a syntax we define ourselves.

## Decision

**C: CodeMirror 6 over markdown source, one `LoroText` per document, with `@lezer/markdown` and
`loro-codemirror`.**

Four consequences of that are decisions in their own right, and are taken here:

**The CRDT payload is markdown source.** `doc.getText("content")` is the document. Not a projection of
it, not a serialisation of a richer model — the thing itself. This is what makes the headline feature
close to free: raw markdown on the cursor line is not a de-rendering, it is the storage with the
decorations switched off. It is also what makes the server's half trivial, because `toText()` is
`doc.getText("content").toString()` and needs neither a DOM nor a schema.

**One markdown dialect, defined once.** A new package, `packages/editor-model`, owns a single set of
`@lezer/markdown` extensions — GFM, plus our own nodes — and the editor's decorations, the standalone
renderer, the exportable projection and the server all parse with it. Two parsers means two dialects
and a slow divergence between what the editor shows and what search indexes; the Lezer parser is pure
JavaScript and runs in Node, so there is no reason to have a second one.

It is a package of its own rather than a subpath of `editor-document` because the two have different
audiences and different build shapes: the model is pure TypeScript compiled by `tsc -b` and imported
by the _server_, while `editor-document` contains `.vue` files and CodeMirror and is only ever
compiled by Vite. That is the same split `container-model` already makes against the shell, and the
plan's single `packages/editor-document` would have had the server importing Vue to derive a title.

**Embeds are a markdown node, not a sibling Loro container.** An embed is written
`!embed[<containerId>]{mode=embed}` in the source, parsed by a dialect extension into a real syntax
node, and rendered by a widget decoration that mounts the target container. This deviates from a
literal reading of §3.3 ("stored _inside_ the source's CRDT doc"), and satisfies its two stated
reasons — undo and copy/paste — better than a parallel map would: an embed inside the text moves with
the text under a CRDT splice, survives undo as one operation, and copies by being copied. The
`container_reference` mirror is derived by parsing the source server-side, which the server can now do
because it shares the dialect.

**A table is a container that a document embeds.** §7.1 wants cells that hold arbitrary containers,
which is not a table in any markdown sense and not a node in any editor's schema. It is a container
type — `dev.note.table`, whose own CRDT document maps cells to container ids — and a document
contains one the same way it contains any other container: an embed. The editor needs exactly one
non-text primitive, and the table plugin can then be embedded in mail, chat and wiki pages for free.

## Consequences

**Easy.** Live preview, because it is the format's own decorations. `toText()`, export and search
indexing, because the source is already text. Copy/paste, because a fragment is a substring plus the
embedded containers' ids, and `text/plain` is that substring unmodified. Reuse by mail, chat and wiki,
because they need the same editor with a smaller dialect. Long documents, because CodeMirror only
renders the viewport. Remote cursors, because positions are offsets in a `LoroText` and
`loro-codemirror` already maps them.

**Hard.** Concurrent formatting can corrupt markup: two peers bolding the same word produce
`****word****`. There will be no prompt about it — D2 forbids conflict UI — and it is self-evident and
self-repairable on screen, which is the trade we are making by storing source. Block reordering is a
delete-plus-insert, so a concurrent edit to a block being moved can be lost; if that becomes a real
complaint, the answer is a move-aware structure for block order, which is a new ADR and not a rewrite.
Anything beyond markdown needs dialect syntax, and every such addition is a compatibility commitment
to documents already stored.

**What reversing it would take.** The storage format is the commitment; the editor is not. Swapping
CodeMirror for something else while keeping markdown source is a package-local change. Moving to a
structured document model is a migration of every `crdt_update` row, and is worth doing only for a
reason that survives the observation that markdown files are the format users can also read, diff and
take with them.

**Bundling.** Plugins keep sharing the shell's Vue _and_ its `loro-crdt` through
`globalThis.__noteRuntime` (ADR 0004) — `loro-codemirror` constructs `Cursor` and `EphemeralStore`
objects, so a second WASM instance would be as broken as a second Vue. CodeMirror has no such
singleton requirement and is bundled per plugin. If that duplication becomes measurable once mail and
chat ship, `@note/editor-document` joins the runtime global too; nothing in the plugin contract has to
change for that.
