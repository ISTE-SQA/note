# 0011 — A document's sections are containers, derived from its headings

- **Status:** accepted
- **Date:** 2026-08-13

## Context

A document is currently one container holding one run of markdown (ADR 0001), with a handful of real
containers embedded in it — a table, a file, another document. Everything structural about the page
itself is invisible to the platform: the tree shows one row for a fifty-page document, a heading is
not a thing that can be pointed at, and "move this section into that document" is a copy-paste of
text with no identity on either end.

The requirement is that a document stop being a leaf: its **sections** should be containers too, so
that the same gestures that work on a row in the sidebar work on a heading in a page — drag it
somewhere else, embed it, link to it, open it in a tab. The structure follows the **heading levels**,
which is the outline the writer has already declared, and sections are never created by hand.

Two constraints narrowed this hard:

- **ADR 0001 is load-bearing.** The markdown source _is_ the document. The editor decorates the
  source, `loro-codemirror` binds a `LoroText` to it, the clipboard round-trips it, and the server
  derives title, search text and the embed graph by parsing it with no browser. Every one of those
  assumes one text per document.
- **A section is not a thing the user makes.** It appears because a heading was typed and disappears
  when that heading is deleted. Anything that requires the user to create, name, place or delete one
  is describing a different feature.

## Options

1. **Sections own their content.** A document becomes a tree of containers, each with a CRDT of its
   own, and the editor edits across container boundaries. This is the most literal reading of "a
   structure of nested containers", and it overturns ADR 0001 rather than extending it: the live
   preview, the collaborative binding, the clipboard fragment, the text projection and the table
   import all address positions in one document, and a heading typed mid-paragraph would have to
   split a CRDT while two people are editing on either side of the split. The failure mode is not a
   bug, it is a merge algorithm deciding which half a concurrent edit belongs to — and §3.2 says
   there is never a conflict UI to fall back on.

2. **Sections are containers whose content stays in the document.** A real row per section — its own
   id, place in the tree, ACL, search entry and backlinks — projected from the owning document's
   markdown and reconciled by the server on the same settle that already derives the title and the
   embed graph. A section container names a _range_ of a document rather than holding bytes.

3. **Sections are an outline, not containers.** A tree widget over the headings, with no ids. Cheap,
   and it fails the requirement outright: there is nothing to embed, nothing to link to, nothing to
   drop on the file tree, and nothing for a backlink to point at.

## Decision

**Option 2.** A section is a container of the core type `document.section`, derived from the heading
structure of the document it belongs to, and holding no content of its own.

- **Structure follows heading levels.** An `##` under an `#` is a child of it; a second `#` is its
  sibling. Depth is the heading depth, not the nesting the writer typed.
- **The exception at the top.** A heading that is the _first non-whitespace content of the document_
  and the _only one at its level or above_ produces no section. That heading is the document's
  title — the same one `DocumentProjection` already adopts as the row's name — and wrapping the whole
  page in a single child that duplicates its parent's name is furniture, not structure.
- **Never user-creatable.** `creatableIn: []` and therefore never offered by a "New…" menu, never
  pasted into, never made by the agent. It is created and destroyed by the projection alone.
- **Identity is reconciled, not stored in the source.** Writing an id into the markdown
  (`## Heading {#uuid}`) was the alternative and is rejected below.
- **Content is a range.** Opening, embedding or exporting a section renders the slice of its
  document's markdown from its heading to the next heading at its level or above.

### Why the id is not written into the markdown

It is the obvious way to make identity exact, and it costs more than it is worth here:

- Every document written before today has no ids, so they would have to be **written on open** — a
  mutation on a read, needing write permission a reader does not have, and racing between two
  browsers that open the same document at once. This is exactly the problem markdown-table import
  already hit; §M3 solved it by converting only when the document is focused _and_ writable, which
  leaves a reader looking at a document whose sections do not exist yet.
- A copy-paste of a section would carry its id, so two containers would claim the same range in two
  documents until something re-keyed them.
- It puts a uuid in the user's text, which they can see, edit and break.

Reconciliation matches by **position first, then heading text**: renaming a heading keeps its section
(the position matched), and moving a heading keeps its section (the text matched). A heading renamed
_and_ moved in the same settle is a new section, and the old one is deleted along with any embed
pointing at it. That is a real loss and an accepted one — it is one keystroke burst, it is rare, and
the alternative costs a write on every open.

## Consequences

**Easy.** Everything the platform already does per container now works per section for free: a row in
the tree, a place in search, a backlink, an ACL, a tab, an embed, a link, and a drop target. The
outline of a document becomes navigable without a second widget that means the same thing. `toText()`
and the export projection are slices of a projection that already exists.

**Hard.** The section rows lag the text by a settle, so a heading typed now appears in the tree a
moment later — the same debounce the title already has, and visible for the same reason. A section is
also the first container whose content is not addressed by its own id, so anything that assumes
"container ⇒ CRDT document" needs a branch: the projection, the export path and the agent's
`read_container` all have to resolve a section to its document plus a range.

**Deleted sections take their embeds with them.** An embed of a section whose heading was renamed and
moved at once resolves to nothing and renders the "no longer available" placeholder. Links behave the
same way, and neither can be repaired automatically because the thing they pointed at genuinely
stopped existing.

**To reverse it** — to give sections content of their own after all — the row set stays and the
derivation is replaced by a real CRDT per section plus a migration that splits each document at its
headings. The ids survive, so embeds and links do not break. That is the main reason identity is a
row rather than an offset.
