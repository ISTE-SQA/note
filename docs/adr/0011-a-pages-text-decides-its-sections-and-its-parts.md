# 0011 — A page's text decides its sections and its parts: where they are filed, how they are drawn, and when they go

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-09-21
- **Absorbs:** 0020, 0200, 0201, 0202
- **Related:** [0001](0001-a-document-is-markdown-source-in-one-dialect.md), [0003](0003-the-containment-tree-is-a-movable-tree.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), [0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md), [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)

## Context

A document is one container holding one run of markdown ([0001](0001-a-document-is-markdown-source-in-one-dialect.md)), and the markdown source
_is_ the document: the editor, `loro-codemirror`, the clipboard, and the server's title, search and
embed-graph projections all assume one text per document. Left at that, everything structural about a
page was invisible to the platform — one tree row for a fifty-page document, no heading to point at,
and "move this section into that document" meant copy-paste with no identity on either end.

The requirement is that the same gestures that work on a sidebar row work on a heading — drag it,
embed it, link to it, open it in a tab — with the structure following the **heading levels** the
writer already declared, and no section ever made by hand. Once headings were containers, the things
written under them had to be in them too, or the tree disagreed with the page. And once pasting a
screenshot made a file container filed on the page, two more questions followed: why is something
that is part of the page drawn as a card announcing a different thing, and why does it stay in the
sidebar after the text has let go of it.

## Options

- **Sections own their content**, a CRDT each. Rejected: it overturns [0001](0001-a-document-is-markdown-source-in-one-dialect.md) rather than
  extending it, and a heading typed mid-paragraph would split a CRDT while two people edit either side
  — a merge algorithm deciding which half an edit belongs to, with no conflict UI to fall back on.
- **An outline with no ids.** Rejected: nothing to embed, link, drop or backlink.
- **Section ids written into the markdown** (`## Heading {#uuid}`). Rejected: every existing document
  would need ids written on open — a mutation on a read, needing write permission a reader lacks, and
  racing between two browsers; a copy-paste would carry the id into a second document; and it puts a
  uuid in the user's text to see and break.
- **The editor collects what it stops holding** (client-side, over a `collect` route). Built and
  retired the same day: only an open editor noticed, so the agent, another device or an offline copy
  never collected; the undo window was an object's lifetime; and it covered pictures only.

## Decision

### 1. A heading is a derived container that holds no content

A section is a core `document.section` container, derived by `DocumentProjection`
(`server/src/containers/projection.ts`) on every content settle, alongside the title and the embed
graph. It names a **range** of its document's markdown — from its heading to the next heading at its
level or above — and holds no bytes.

- **Structure follows heading levels** (`documentSections` in `editor-model/src/sections.ts`). An `##`
  under an `#` is its child; a jump from `#` to `###` does not invent the level between. Only
  top-level headings count: a `#` inside a quote or list item belongs to that block.
- **The title is not a section.** A heading that is the first non-whitespace content of the document
  and the only one at its level or above is the document's title, and yields no section.
- **Never user-creatable.** `creatableIn: []`, `derived: true` in the registry; the projection is the
  only writer. Referencable, not copyable.
- **Identity is reconciled, not stored in the source.** Rows are matched **by heading text first,
  then by position** among what is left: a moved heading keeps its section, a renamed one keeps it too.
  A heading renamed _and_ moved in one settle is a new section; the old row is gone, and embeds and
  links to it show the "no longer available" placeholder. An accepted loss — one keystroke burst,
  rare, against a write on every open. The row stores the section's index `path` in the outline, not an
  offset, because offsets are wrong the moment anybody types above them.
- **A heading that is gone deletes its section outright**, not to the trash — nobody put it anywhere,
  so nobody can want it back. Anything under it that is not a section is **rescued**: reparented to
  where the section was. Losing a table because a line of prose changed would be the worst kind of data
  loss. `parent_id` has no foreign key, so the subtree is walked explicitly.
- **A section renders and does not edit.** A shell core view (`client/src/components/section/
SectionView.vue`) re-parses the source and shows the slice; two editors over overlapping ranges of
  one `LoroText` would be two carets fighting over one document. The heading links to the document.
- **A section is not in search.** Its words are its document's; `document.section` and
  `document.code` are excluded from the index (`server/src/search/service.ts`, [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)).
- Fenced code blocks are derived the same way, as `document.code` ([0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).

### 2. An embedded container is filed under the section it is written under

On the same settle, the projection places the containers the page holds.

- **Only a rendered embed places anything.** `mode=link` is a badge that mounts nothing; it says where
  a container is mentioned, not where it lives.
- **Only what is already inside this document may be re-homed** (`containedByDocument`: its children
  and its sections' children). An embed is a reference: a table kept in a folder and shown here belongs
  to the folder, however many pages embed it. Being embedded decides _where inside_ the page a
  container sits, never _whether_ it belongs.
- **The first embed wins**, as in `container_reference`: one row cannot be in two places.
- **One order per level, and it is the text's.** Sections, fenced blocks and embedded containers are
  ordered together by source position and the level's keys rewritten across the merged list — keying
  sections alone once let a table and a heading share `a0` and sort by id.
- A child the text does not mention — a mail attachment, a container created from the sidebar — sorts
  after everything the text places. A mail message is a document too (`document@1`), so its embedded
  parts go under its headings and its attachments are these strays.
- The placements are written through the tree document, not the columns alone ([0003](0003-the-containment-tree-is-a-movable-tree.md)).

### 3. A page collects its parts when its text lets go of them

`reconcileReferences` reports which `container_reference` edges a settle dropped and which it added,
and `collectParts` acts on them — before the sections are reconciled, so a part coming back is a live
row by the time it is filed under its heading. It runs wherever the edit lands, so it works for any
editor, the agent, another device, or an offline copy arriving late.

A dropped edge sends its target to the trash when it is a **part** of this page:

- **its edge was dropped** — being a part is something the text _did_; a container that never had a
  reference row never has one dropped, so a document created under a page from the sidebar is safe;
- **it is filed inside the page**, through the page's own sections and code blocks and nothing else
  (`filedInside`) — a picture under a heading counts, one in a mail the page quotes does not;
- **nothing else names it** — a second page embedding it is a reader, and the page it is filed under
  does not get to delete what another page draws; checked after the transaction, so the page's own
  rows already say what its text says;
- **it is collectable** — not `derived`, not `deletion: "immediate"`, no secrets ([0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)).

**It is a delete with no subject**: `ContainerService.remove(..., { subject: false })`, so `deleted_by`
stays null, the row is in nobody's trash listing, and the retention sweep takes it on the usual clock.
An added edge restores the target only if it is in the trash **with `deleted_by` null** and filed
inside this page — a row a person trashed is their delete, and an embed of it reappearing is not their
undo. **Undo needs nothing**: Ctrl-Z puts the `!embed[…]` back, the settle puts the edge back, the
edge brings the row back with the id the embed names.

### 4. A part is drawn as part of the page

1. **A type gets the last word about one embedded instance** through
   `ContainerTypeImpl.embedShape({ container, contained })` (`plugin-api/src/plugin.ts`), a partial of
   `chrome`, `size` and `keepsAspect` over the type's `embedChrome` (default
   `partOfPage ? "none" : "card"`, [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)) and `embedSize` (default `measure`; the three sizes
   and the per-embed `{width=}` are [0001](0001-a-document-is-markdown-source-in-one-dialect.md)'s). It is asked in `UiApi.embed`
   (`embedShapeFor` in `client/src/state/plugins.ts`), the one place that has both the row and the page.
2. **`contained` is the host's answer, from the DOM.** The host is the nearest container above the
   embed (or the `within` a host passes when it draws another container's text inline). Both it and
   the container's parent climb through **derived** containers only (`pageOf`), and the answer is
   whether they meet on the same page — so a picture two headings deep is contained, and still is when
   the section is opened on its own. Any other ancestor, or an unknown type, stops the climb and draws
   a card, which is the safe direction.
3. **The file type answers `{ chrome: "none", size: "natural", keepsAspect: true }` for a contained
   image** (`plugins/file/src/index.ts`) and nothing otherwise — not a PDF, not an empty file, not the
   same picture embedded on a page where it does not live, which is quoting and wants the card.
4. **A kept-aspect embed resizes from side, bottom and corner.** All three write a width as a
   percentage of the column into the source (`{width=…}`, [0001](0001-a-document-is-markdown-source-in-one-dialect.md)); the height follows. The
   bottom and corner handles are drawn for every block embed and shown only where the host published
   `data-note-embed-aspect` (`editor-document/src/editor/embed-resize.ts`).
5. **`--note-embed-inline-size` carries a chosen width across the shadow boundary**, set by `showWidth`
   and by `EmbedHost`, so the width is honoured wherever the document is read, quoted or exported.
6. Otherwise it is still a block embed: grip, ⋯ menu and selection ring, landing on the picture
   because the card is `fit-content`.

## Consequences

- Everything the platform does per container works per section: a tree row, a backlink, an ACL, a tab,
  an embed, a link, a drop target — and it covers the content under the heading, not the prose alone.
- Section rows lag the text by a settle, the same debounce as the derived title. A burst of typing can
  emit `moved` events for containers the typist never touched: rewriting `## A` above `## B` re-homes
  what is under them. The text overrules a sidebar move of one of these.
- A section is the first container whose content is not addressed by its own id; anything that
  assumes "container ⇒ CRDT document" needs a branch that resolves document + range.
- **The undo window for a part is the trash's retention window**, a number somebody can read, and a
  crash loses nothing because nothing is held between the edit and the collection. A part leaves the
  sidebar one settle after the text lets go.
- Moving something into a page does not make it a part; moving a part out stops it being one.
- `keepsAspect` is a promise: a type that says yes must fill the width it is given, or the handle on its
  edge does nothing. A host that does not ask `embedShape` draws the card as before.
- This is not an operation journal: undo of a structural edit (a delete, a move, a rename in the tree)
  is still not something the platform has — see
  [an operation can be taken back](../proposals/an-operation-can-be-taken-back.md).
- **To reverse sections** — give them content after all — the rows stay and the derivation becomes a
  CRDT per section plus a migration splitting each document at its headings. The ids survive, which is
  the main reason identity is a row rather than an offset.

## History

- 2026-08-13 — A document's headings became derived `document.section` containers (was ADR 0011).
- 2026-08-14 — An embedded container is filed under the section it is written under, ordered with the sections by source position (was ADR 0020).
- 2026-09-21 — `embedShape`: a picture pasted into a page is drawn as a picture, resizable from three handles (was ADR 0200).
- 2026-09-21 — The editor collected a picture its text dropped, via `POST /api/containers/:id/collect` (was ADR 0201); retired the same day.
- 2026-09-21 — Collection moved to the projection, on the reference edge, for every collectable part; the collect route, `ContainerApi.collect/restore/purge` and `collectPictures` deleted (was ADR 0202).
- 2026-09-21 — The projection's placements are written through the tree document ([0003](0003-the-containment-tree-is-a-movable-tree.md)).
