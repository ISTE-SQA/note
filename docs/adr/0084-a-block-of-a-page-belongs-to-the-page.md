# ADR 0084 — A block of a page belongs to the page

- **Status:** accepted
- **Date:** 2026-08-27
- **Follows:** [ADR 0011](0011-document-sections-are-containers.md) — a container that is a range of
  its parent, which is the shape this generalises
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — which made a cell an editor, and started
  the run of reports this closes
- **Follows:** [ADR 0077](0077-one-page-many-editors.md), [ADR 0079](0079-a-text-drag-is-a-move-between-editors.md),
  [ADR 0082](0082-a-block-moves-within-one-page.md) — three coordination problems with the same cause
- **Follows:** [ADR 0083](0083-an-embedded-document-is-a-document.md) — the other side of the line
  drawn here: a document embedded in a page is _not_ part of it

## Context

Reported on 2026-08-27, after a run of table bugs:

> maybe it is a better approach to have the table be part of the same loro thing. they should still be
> draggable etc., and have documents inside them, and in the sidebar, like the header, they should
> still have separate entries I can embed elsewhere … because there were lots of issues with tables by
> now all from them being a completely separate embedded thing.

And, asked what shape to give it:

> in an ideal world, I would like to have the same treatment for sections, tables, and code blocks.
> embedding should not get worse.

The diagnosis is right and the cause named in it is not the one doing the damage. "A separate
embedded thing" is three separations, and they cost very differently:

1. **A separate `LoroDoc`** — its own CRDT, its own subscription, its own undo stack.
2. **A separate plugin bundle in a shadow root** — the table plugin's copy of every module is a
   different object from the document editor's.
3. **A separate container** — a row in the tree, an id, an ACL, embeddable elsewhere.

Counting the reports of the last few days against those:

|                                                                                       | cause                                        | a shared `LoroDoc` fixes it? |
| ------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------- |
| [0076](0076-a-cell-is-a-box.md) cell width, dead space below the text                 | a cell is a `<td>`                           | no                           |
| [0077](0077-one-page-many-editors.md) three selection rings at once                   | a `StateField` per view, a module per bundle | no                           |
| [0078](0078-a-drag-inside-a-card-belongs-to-the-card.md) a drag reads as the card's   | shadow-root retargeting                      | no                           |
| [0079](0079-a-text-drag-is-a-move-between-editors.md) a drag copies instead of moving | `draggedContent` is private to a view        | no                           |
| [0081](0081-a-block-lands-between-blocks.md) no insertion line                        | `dropCursor` is per view                     | no                           |
| [0082](0082-a-block-moves-within-one-page.md) which editor owns the dragged range     | a module per bundle                          | no                           |
| undo and redo are not shared                                                          | **an `UndoManager` is per document**         | **yes**                      |

One of seven. Every one of the others was solved by an ADR that rejects the obvious fix with the same
sentence — _"each plugin builds its own bundle, so the table plugin's copy of this module has its own
copy of that variable"_ — and reaches for an event on `document` instead. That is separation 2. A
table feels foreign because it is a foreign **program**, not because its bytes are filed elsewhere.

And the one genuine win is not free either: a shared document still leaves every cell editor building
an `UndoManager` of its own over it, each recording the others' operations. The fix for that is one
manager per document, which is needed whatever the bytes do.

### What is already here

`document.section` is a container with a row in the tree, an id, an ACL and backlinks, and **no CRDT
of its own** — it names a range of its parent's markdown, and `DocumentProjection.reconcileSections`
keeps the rows in step with the headings. "In the sidebar, like the header" is that, exactly.

The concept this ADR needs is already in the codebase, written down twice, in prose, as a comment on
a cosmetic flag. `ContainerTypeImpl.embedChrome`:

> A card … says "this is a different container", which is right for an embedded document or a file and
> wrong for anything that is _part of the page it is on_.

and `EmbeddedContainer.vue`:

> An embed is two quite different things wearing the same syntax. A table created by `/table` is
> _part of this page_ … An embed made by `/embed` points at something that exists somewhere else and
> has a life of its own.

Both know the distinction. Neither can be asked about it, because the only thing either records is
whether to draw a border. So every feature that needs the answer — undo, block drag, the selection
ring — re-derives it, differently, and the disagreements are the bug reports above.

## Options

### Where a table's bytes live

**In the page's document, as a subtree.** The literal proposal, and the one `document.section` makes
look easy. Rejected, on the second half of the request.

It buys one undo stack for free, one subscription, and a page and its tables that converge together
rather than through a window where the embed exists and the grid has not arrived. It costs three
things, and the first is the one that was ruled out by name:

- **Embedding gets worse.** Page B showing page A's table has to open page A's _whole_ document,
  because CRDT sync is a document at a time and `sync.subscribe` resolves the ACL on the container it
  is handed. Permission on the table becomes permission on the page. That is already true of a
  section — `SectionView` opens the parent's document — and it is the reason a section is read-only;
  spreading it to tables trades a working thing for a matching one.
- **Moving a table between pages stops being a move.** Today it is a re-parent in the tree and a
  splice of the `!embed[…]` line. Loro has no cross-document transplant, so it would become
  export-and-rebuild: a new identity, no history, and anyone editing that table concurrently orphaned.
- The `table@1` projection and `table.setCells` both address a container's own snapshot, and would
  need "this container's bytes are at `<path>` inside `<document>`" — a protocol change earning
  nothing on its own.

**Where they are.** Chosen. A section's content is a range of its page because a section _is_ a range
of its page; a table's content is a structured grid because a table _is_ a structured grid. The
uniform thing the request asks for is not one storage — it is one **treatment**, and treatment is
separation 2 and 3.

This also answers "just markdown tables is not sufficient": nothing here touches `table@1`. The
argument in `model.ts` — that a GFM table makes the separator part of the content, so a cell cannot
hold a pipe, a newline, or anything that is not text — stands, and the grid keeps the shape it has.

### How a page knows what belongs to it

**A flag on the type.** Insufficient alone. It is right that a `document` embedded in a page is never
part of it (ADR 0083 — it is a page, with its own everything) and that a `table` can be. It is wrong
about _which_ table: the same table embedded on a second page is a reference there, with a life of
its own, and must not join that page's undo stack.

**A property of the instance — where it is filed.** Insufficient alone, and wrong in the direction
that matters: a document created inside a page by `/document` is filed under that page, and the
report is explicit that it must keep its own stack.

**Both, and they are asking different questions.** Chosen.

> An embed is part of the page it is on when its **type** can be part of a page, and this **instance**
> is filed under it.

The type half is a new declaration, `partOfPage`. The instance half is the containment tree, which
the client already has in `containersById` and which the projection already maintains — it is the same
`containedByDocument` test that decides whether an embed re-homes a container under a heading.

The default is `false`, and that direction is deliberate. A drawing has an undo stack of its own; a
citation points at a bibliography entry that lives somewhere else. A type that has said nothing should
not be swept into the page's undo by being embedded in one.

`embedChrome` then stops being the place the distinction is smuggled. It keeps its own name and its
own values, because it is genuinely independent — a citation is `none` and is not part of the page —
but its **default** becomes `partOfPage ? "none" : "card"`, which is the rule both comments above were
describing, and `table` drops the explicit `"none"` it no longer needs.

### Where the shared undo stack lives

An undo stack spanning a page and its tables spans two plugin bundles, so it cannot be a module.

**A registry on the shell.** ADR 0077 rejected this for the selection ring, as too much machinery for
one bit that the editors could settle between themselves. The objection does not carry here — an undo
stack is stateful, ordered, and has a lifetime — but a better one does: it would put a cross-plugin
contract in the platform for something that is still, in the end, editors agreeing among themselves.

**A stack replicated by broadcast.** The obvious move, being the instrument ADR 0077, ADR 0079 and
ADR 0082 all reached for: every hub announces its pushes on `document`, every hub in the scope hears
them in the same order and appends to its own copy, and `Ctrl-Z` reads the local copy to find whose
turn it is. Rejected once it was written down, and the reason generalises.

**A broadcast carries the present; a stack is the past.** Those three ADRs replicate a _claim_ — which
card is selected, who took that block — and a claim is true or false right now, so a listener that
arrives late learns it with the next announcement. An order of steps is not like that. An editor
mounted after ten edits — a cell scrolled into view, a table embedded a minute ago — has heard none of
them, its replica is short, and its idea of whose turn it is differs from everybody else's. The
symptom would be an undo that takes back the wrong thing, in the one feature where that is least
forgivable. Every repair for a late joiner ends in "ask somebody who was here", which is a registry
with more moving parts and a race.

**One registry, keyed where every bundle can see it.** Chosen: a `WeakMap` from document to manager
and one from page element to stack, both held on `globalThis`. Two bundles then find the same objects
and call them directly — no replication, so nothing to diverge and no late join to repair.

It is worth being precise about what this is not, because ADR 0077 rejected something that sounds like
it. That was a _shell registry_: an API on the platform, for plugins to call, which every editor would
have to enlist in and drop out of. This publishes nothing and names nothing — the keys are the
document and the element themselves, both already shared, and a participant that is garbage is
collected. It is the deduplication of a per-document singleton that was only ever duplicated by an
accident of bundling.

**Scope membership is the DOM.** `sharesAPage` already climbs out of shadow roots by their hosts;
what it lacked was somewhere to stop. The shell marks an embed host `data-note-page` when the embed is
_not_ part of the page — which it now knows how to ask — and the climb stops at the first such marker.
Two editors are in one scope when they climb to the same element. That makes the undo boundary and
the page boundary the same line by construction, rather than two rules that can disagree.

### Code blocks, and how many rows a tree can stand

**Lazily**, said the first draft of this ADR: a heading is an outline node and a page with eight
headings wants eight rows, while a page with twenty snippets does not want twenty. So a fence would
earn a row only when something asked for one — a link, an embed, a name.

Overruled, and the answer was the plain one:

> the code blocks should also appear in the sidebar, and therefore be easily embeddable in other stuff

Which is right on its own terms. Lazy identity has a chicken-and-egg problem this ADR would have
shipped: the way you embed something is to drag it out of the sidebar, so a block that is not in the
sidebar until it is embedded cannot be embedded by the gesture people use. "Name it on the fence
first" is a worse product than twenty rows.

So **every fence gets a row**, reconciled on every settle like a section. The cost is real and is
paid where it can be seen: a page of twenty snippets is twenty rows, most of them called `ts`. The
cure is in the writer's hands and is one word — everything after the language on the fence is the
block's **name**, so ` ```ts deploy script ` is a row called "deploy script".

### What identifies a fence between settles

A section is matched by its heading and then by its position. A code block has no heading, so position
would be all there is — and position alone is not an identity: inserting a fence at the top of a page
would hand every id below it to the wrong block, silently, breaking every embed and link pointing at
them. That is the failure this type cannot ship with, because being pointed at is the whole reason for
having it.

So three passes, most telling first:

1. **By name**, when the fence gave one, so a named block that moved keeps its id.
2. **By digest** of the block's own text, so an unnamed block that moved keeps its id.
3. **By position** among what is left, so a block that was _edited_ keeps its id.

A digest rather than the text: a row carrying a copy of its block would be a second store of the
document's own content, to be kept in step with it for ever. Sixteen hex characters distinguishes the
fences of a page, and a collision costs an identity swap between two blocks that are — by construction
— the same text.

A block edited **and** moved in one settle matches none of the three and becomes a new row. That is
the same accepted loss ADR 0011 records for a heading renamed and moved at once, and it is smaller
here, because the digest catches the move on its own and the position pass catches the edit on its own.

## Decision

1. **A page is a container that is a place**: a `document`, a `mail-draft`, a `rocketchat-draft`, an
   agent chat. A **block** is a container that is part of one: a `document.section`, a `document.code`
   and a `table`. Nothing else changes about either — a block keeps its row, its id, its ACL, its own
   CRDT where it has one, and is embedded elsewhere exactly as it is today.
2. `ContainerTypeImpl` gains **`partOfPage?: boolean`**, default `false`, and `table` sets it.
   `embedChrome` defaults to `partOfPage ? "none" : "card"` and stays overridable.
3. An embed is part of the page it is on when `partOfPage` is true for its type **and** the instance
   is filed under that page. The shell marks every other embed host `data-note-page`.
4. There is **one `UndoManager` per `LoroDoc`**, shared by every editor bound to it, rather than one
   per editor. Its `onPush` cursors come from whichever editor is doing the editing.
5. Undo and redo are **page-scoped**: one order of steps across the page's document and every block
   document inside it, bounded by `data-note-page`. The stack holds _documents_, not operations — each
   document's own manager still decides what an undo means, and the scope only decides whose turn it
   is.
6. A table's bytes do not move, and `table@1` is unchanged.
7. **`document.code`** is a core type, derived by `DocumentProjection` beside the sections and drawn
   by a core view, for the reason ADR 0052 leaves standing for `document.section`: the platform
   creates these rows with no browser, so uninstalling a plugin must not make them unreadable. It is
   `referencable` and not `copyable` — a copy would be a row naming a range of somebody else's text —
   holds nothing, and is excluded from the search index, because its words are its document's.

## Consequences

- The reported bug is fixed: `Ctrl-Z` in a page takes back the last thing typed in it, whether that
  was in the prose, in a cell, or in a table nested in a cell. A document embedded anywhere keeps its
  own stack, which is what was asked for.
- **A latent bug goes with it.** Every cell editor built an `UndoManager` over the _table's_ document,
  and each recorded every local operation on it — so undo in one cell could take back an edit made in
  another, and two managers could both believe a step was theirs to undo. Nobody had reported it; it
  was one keystroke away.
- The three DOM-event vocabularies (`note-text-taken`, `note-embed-claim`, `note-block-taken`) do not
  become four, and finding out why was the useful part of writing this: they work because each carries
  a claim about the present, and the fourth would have carried a history. But all three still exist
  only because two editors on one page are in different bundles. **Moving the table into the document editor's own bundle** would
  delete the shadow boundary that ADR 0078 is entirely about, turn 0077, 0079 and 0082 back into
  module state, and leave 0076 and 0081 where they are, since those are about a cell being a box on
  screen. That is the change worth making next, and this ADR is what defines its target: a block.
- **A document open on two pages keeps one history**, because a manager belongs to a document and
  there is only one of it. So a table embedded on two pages and edited from both has two orders of
  steps over one history, and undoing from the second page can take back a step made on the first.
  It is a corner of a corner, it undoes only this peer's own operations either way, and the
  alternative — a manager per page per document — is the duplication this ADR exists to remove.
- **A code block is read-only where it is embedded**, as a section is, and for the reason given at the
  bottom of this list. The fence's characters belong to the page above it.
- Two things this does not fix, named so they are not re-litigated. A cell is still a `<td>`, so the
  width and dead-space rules of ADR 0076 still carry their own weight. And `dropCursor` is still per
  view, so ADR 0081's insertion line stays the editor's own drawing.
- **Sections stay read-only**, and now for a reason with a name rather than an apology: two editors
  bound to overlapping ranges of one `LoroText` are two carets over one document. A grid does not have
  that problem because it is a disjoint subtree, which is why a table is editable in place and a
  section is not — and it is the strongest argument for eventually giving a section its own editor
  over a _filtered_ view rather than a slice.
