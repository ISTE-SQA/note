# 0084 — A block belongs to its page, and undo belongs to the window: one order per page

- **Status:** accepted
- **Date:** 2026-08-27
- **Revised:** 2026-09-21
- **Absorbs:** 0203, 0204, 0205
- **Related:** [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), [0083](0083-an-embed-is-the-thing-itself.md),
  [0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)

## Context

A table on a page felt foreign, and a run of bugs came from it: three selection rings at once, a drag
read as the card's, a text drag that copied, no insertion line, and **undo that did not reach from the
prose into a cell**. "A separate embedded thing" is three separations, and they cost differently:

1. **A separate `LoroDoc`** — its own CRDT, subscription and undo stack.
2. **A separate plugin bundle in a shadow root** — the table plugin's copy of every module is a
   different object from the document editor's.
3. **A separate container** — a row in the tree, an id, an ACL, embeddable elsewhere.

Only the undo report was caused by separation 1; every other one was separation 2, settled by an
event on `document` ([0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md)). And the undo fault went deeper than one stack
per document: every cell editor built an `UndoManager` of its own over the table's document, each
recording every local operation — so undo in one cell could take back an edit made in another.

The request was for "the same treatment for sections, tables, and code blocks", with the condition
that **embedding must not get worse**. `document.section` already had the shape — a row, an id, an
ACL and backlinks, and no CRDT of its own ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)) — and `embedChrome` and
`EmbeddedContainer.vue` already described the distinction in prose, as a reason to draw no border.

Separately, nothing done to the **tree** could be taken back: a delete, a move, a rename, a colour. A
server-side journal was drafted and ruled out by the person it was for: _"undo/redo remains a mostly
local and not server side thing … there is no server state that needs to be maintained for that …
this should really be a per peer feature"_. And an edit the assistant wrote into an open document
could not be taken back either, because the assistant writes as the server's peer — what was asked
for is narrower than "undo the assistant's turn": _"only if the thing is open (and then the regular
undo redo log should capture)"_.

## Options

- **A table's bytes inside the page's document, as a subtree.** Rejected: page B embedding page A's
  table would have to open all of A (sync and ACL are per document, which is why a section is
  read-only), a move between pages would become export-and-rebuild with a new identity, and `table@1`
  would need a protocol change. The uniform thing is one **treatment**, not one storage.
- **A page's undo stack replicated by broadcast**, the instrument [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md) and
  [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md) use. Rejected: **a broadcast carries the present; a stack is the past.** An editor
  mounted after ten edits has heard none of them, and its idea of whose turn it is differs from
  everybody else's. Every late-join repair is "ask somebody who was here", which is a registry.
- **A server-side operation journal** (a table, an undo route, preconditions in jsonb, a sweep).
  Rejected by the constraint in §5. An audit trail must never be smuggled in as one.
- **Lazy code-block rows**, made only when something points at one. Rejected: you embed by dragging
  out of the sidebar, so a block not in the sidebar until embedded cannot be embedded.

## Decision

### 1. A page, and the blocks of it

**A page is a container that is a place** — a `document`, a `mail-draft`, a `rocketchat-draft`, an
agent chat. **A block is a container that is part of one** — a `document.section`, a `document.code`
and a `table`. A block keeps its row, its id, its ACL and its own CRDT where it has one, and is
embedded elsewhere exactly as before. A table's bytes do not move and `table@1` is unchanged.

**An embed is part of the page it is on when its type can be and this instance is filed under that
page.** Two questions, and neither alone is enough:

- The type half is **`ContainerTypeImpl.partOfPage`** (`packages/plugin-api/src/plugin.ts`), default
  `false`; `table` sets it. The default is the safe direction: a drawing has an undo stack of its own,
  a citation points elsewhere, and a type that said nothing must not be swept into a page's undo.
- The instance half is the tree: the container's parent must be the container whose view it is drawn
  in. The same table embedded on a second page is a reference there. A document made inside a page by
  `/document` is filed there and is still a page ([0083](0083-an-embed-is-the-thing-itself.md)).

`isAPage` in `packages/client/src/state/plugins.ts` puts the halves together; a miss on either lookup
means **page**, because the other direction would splice two histories together on a guess.
`ContainerHost.vue` marks the mount point of every page — a tab, an embedded document —
`data-note-page`, and leaves the mark off a block. `embedChrome` defaults to
`partOfPage ? "none" : "card"` and stays settable, because a citation is drawn without a card and is
not part of the page.

### 2. Every fence is a `document.code` row

`document.code` is a **core** type, derived by `DocumentProjection` beside the sections and drawn by a
core view (`components/section/CodeView.vue`), so uninstalling a plugin cannot make platform-made rows
unreadable. It is `referencable`, not `copyable` (a copy would name a range of somebody else's text),
holds nothing, and is **excluded from the search index** (`search/service.ts`), because its words are
its document's. It renders and does not edit where it is embedded; the fence's characters belong to
the page.

**Every fence gets a row**, reconciled on every settle. Everything after the language is the block's
name: ` ```ts deploy script ` is a row called "deploy script" (`editor-model/src/code.ts`). Rows are
paired with fences in three passes, most telling first:

1. **By name**, when the fence gave one, so a named block that moved keeps its id.
2. **By digest** of the block's text (sha-256, 16 hex characters, kept in the row's config), so an
   unnamed block that moved keeps its id. A digest, not the text: a copy would be a second store of
   the document's content.
3. **By position** among what is left, so an edited block keeps its id.

Position alone would hand every id below an inserted fence to the wrong block and break every link to
them. A block edited **and** moved in one settle becomes a new row — the loss [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md) accepts
for a heading renamed and moved at once.

### 3. One `UndoManager` per document, found through `globalThis`

**One manager per `LoroDoc`, shared by every editor bound to it** — `UndoHub` in
`packages/editor-document/src/editor/undo-scope.ts`. Its `onPush` cursors come from whichever editor
is doing the editing; an undo runs in the focused editor, failing that the last to type.

The registries live on `globalThis.__noteUndoRegistry__` so that two plugin bundles find the same
objects and call them directly. **This is not a platform contract**: nothing is published, the keys
are the document and the element themselves, and it is the deduplication of a per-document singleton
that was only duplicated by an accident of bundling. The fields are filled one at a time (`??=` per
field), because a window can hold a module from before an upgrade and one from after (the shell and
plugin assets are cached, [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)).

Two things the manager must never record, both by origin prefix in `excludeOriginPrefixes`:

- **`note-setup`** — a write that sets the document up rather than changes it. An editor over a cell
  must create the cell's text before it can mount; unmarked, mounting a three-by-three table put
  twenty-nine invisible steps on the page's stack. Writers outside the package repeat the literal.
- **`note-foreign`** — the commit that takes back somebody else's write (§6), which would otherwise
  clear its own redo.

**Typing joins typing, and nothing else joins anything.** Loro merges by the clock alone, so
`UndoHub.committing` sets the merge interval to zero for anything that is not typing following
typing. A paste folded into the removal after it undid as a blank line and the picture never came
back.

### 4. One order of steps per page

**Undo and redo are page-scoped**: one order across the page's document and every block document
inside it. `PageScope` holds `UndoStep`s — `run(action, scope): boolean` — not operations: each
document's manager still decides what an undo means, and the scope decides only whose turn it is.

- **Scope membership is the DOM.** `pageRootOf` climbs out of shadow roots by their hosts and stops
  at the first `data-note-page`; two editors are on one page when they reach the same element. So the
  undo boundary and the page boundary are one line by construction.
- **The container is the key; the element is only a fast path.** `scopeFor` looks the element up,
  and on a miss takes the scope of the container it draws (`data-note-container`). A scope keyed by
  the element died with the view — opening the assistant beside a document re-mounts it, and
  everything typed before became unreachable while the manager still held it. **Two views of a page
  share one order**, which is what the shared manager already implied.
- **Sixteen containers are remembered**, least recently used first out; a `Map` keyed by string does
  not collect itself, and a window stays open for a working week. A page with no container (a
  composer bound to a draft, an editor in a test) keeps a scope per element.
- **A stale step is walked past, not stopped at.** A step that answers `false` is dropped and the one
  below is tried, so a page whose earlier steps are gone keeps undoing.

### 5. Structural undo is a stack in the window, and the server holds no state for it

**Undo is a per-peer feature.** Not a table, not a cache, nothing keyed by a connection: a window
opening, closing, losing its socket or coming back days later changes nothing anywhere, because
nothing on the other side knows the stack exists. That is the shape the text half already has — a
Loro manager records this peer's operations — and a peer is a window.

**Every inverse is a call this window may already make, with data it already had**:

| what was done | how it is taken back           |
| ------------- | ------------------------------ |
| create        | delete it — to the trash       |
| rename        | write the previous title back  |
| icon, colour  | write the previous values back |
| move          | move back, to the old index    |
| delete        | restore                        |
| restore       | delete                         |
| copy, link    | delete what was made           |

`packages/client/src/state/undo.ts` is the stack — `Reversible` entries (label, subject, `changed`,
undo, redo), 50 deep, with no idea what a container is; `state/containers.ts` builds the entries,
since it already holds what the row looked like before. An undo running does not record itself.

- **One gesture is one entry.** `asOneGesture(label, run)` collects what is recorded inside it and
  pushes one entry undone **backwards** — a child must come back before its parent can be asked
  about.
- **Conflicts are a question asked of this window's replica**, which the sync socket keeps current.
  An entry that finds the world changed steps aside with a sentence rather than overwriting a
  colleague's change. **The question is asked per direction**: one answer for both means every redo
  is refused by the undo it undoes.
- **Undoing a create trashes it; it does not purge.** This window cannot know the container is
  empty — its content lives in a CRDT it may never have opened, and a week in the trash
  ([0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)) is recoverable where a purge is not. A redo of a create makes a **new id**, safe
  only because nothing had the chance to point at it.
- **`Mod+Z` / `Mod+Shift+Z` (`Mod+Y`) are bound only while a sidebar row has focus and the stack is
  not empty** (`lib/shell-bindings.ts`). The keybinding layer runs in capture and stops propagation
  on a match, so an unguarded `Mod+Z` would take Ctrl-Z from every editor.
- **A delete and a drag raise a toast carrying Undo**, because they leave nothing to aim a keystroke
  at. A rename does not.
- **Focus is handed on, not dropped.** A delete moves it to the row that takes the deleted one's
  place (sibling above, below, then the parent); a step puts focus back on its `subject`, since
  undoing a rename re-sorts and blurs the row.

### 6. The assistant's write into a document you have open is yours to take back

**A write the assistant made for _you_, into a container this window has open, is a step on that
page's order** — like the sentence typed before it. Every clause is load-bearing: **the assistant's**,
not the server's in general (a mail mirror, a wiki sync, a projection are not offered); **for you**,
since another person's assistant in a shared document is their work; **open**, because the step is
captured by the editor that draws the change.

- **The server only labels the frame.** `serverWriteOrigin` (`@note/protocol`) gives
  `server:<instanceId>:assistant:<userId>` for an assistant's write (`publishServerUpdate` in
  `ws/sync.ts`). Nothing is stored and nothing is keyed to a connection, so §5's constraint holds.
  It has to be the frame: Loro raises an import with an empty origin and `import` takes none.
- **The client holds the answer for the import.** `lib/document.ts` wraps the import in
  `asIncoming("assistant", …)` only when the named user is the current one.
- **The step is anchored and checked.** `IncomingStep` (`editor/incoming-undo.ts`) keeps each
  replacement on a Loro `Cursor`, and before running **checks that what it is about to remove is
  still there, character for character**, then edits as this peer under `note-foreign`. So the undo
  is an ordinary edit, shipped to everybody; a second window's copy of the step finds the text gone,
  answers `false` and is walked past. Structure and text cannot be merged into "take back half of it".
- **Not the structural half.** "Open" has no meaning for the tree, which is always on screen, so what
  would be left is "undo the assistant's turn", which is not the goal.

## Consequences

- `Ctrl-Z` in a page reaches, in one order, what was typed in the prose, in a cell, in a table nested
  in a cell, and what the assistant wrote into any of them. A document embedded anywhere keeps its
  own order. Text and tree are **two** orders: the tree's keystroke works only with a row focused.
- **Undo dies with the window**, and that is the decision. A reload forgets both halves; an
  assistant's edit from before one is simply somebody else's writing. `e2e/undo.spec.ts` pins it.
- **No undo across devices or actors, and no audit trail.** A window can only reverse what it did.
- **A document open on two pages keeps one history**, because a manager belongs to the document: a
  table embedded on two pages has two orders over one manager, and undoing from the second can take
  back a step made on the first. A corner of a corner, and only this peer's operations either way.
- **A closed and reopened page finds its old steps unreachable**, silently: they name editors that
  are gone, answer `false` and are walked past.
- **A scope's stack is unbounded and holds one entry per commit**, not per merged Loro item (`onPush`
  fires per commit). The surplus answer `false` and one press drains them; guessing which pushes Loro
  merged would risk dropping a reachable one.
- **An undo pressed within the round trip of its gesture can be refused**: rows are written
  optimistically, so the replica a guard reads may lag. The refusal is the safe direction and says so.
- **If the assistant label is dropped from the frame the feature silently stops**, and nothing else
  breaks. Keep that shape. The mock provider's `append <id> <text>` (`agent/mock.ts`) drives it in a
  browser test.
- **Delete `state/undo.ts` and the product still works**; it can only cost somebody an undo.
- **Sections and code blocks stay read-only where embedded**: two editors over overlapping ranges of
  one `LoroText` are two carets over one document. A grid is a disjoint subtree, which is why a table
  is editable in place.
- A cell is still a `<td>` and CodeMirror's drop handling is still per view, so the box and
  insertion-line rules in [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md) and [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md) keep their own weight. The DOM-event
  vocabularies (`note-text-taken`, `note-embed-claim`, `note-block-taken`) work because each carries a
  claim about the present; a history would not have. Search draws a block as its page
  ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)).
- **Not built:** compound steps (one gesture that is both text and structure, such as the slash menu
  making a table and writing its embed) — mostly unneeded because the structure is derived from the
  text ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)); build them when a gesture turns up that derivation does not cover, restoring
  structure before text on undo and text first on redo.
- **Not built:** a server-side precondition (`expect` on `PATCH` and `move`) to close the gap
  between the guard and the call. It would store nothing; build it only if a real conflict is seen
  ([plan](../proposals/an-operation-can-be-taken-back.md)).
- **Not built:** moving the table into the document editor's bundle, which would delete the shadow
  boundary most of [0012](0012-one-drag-many-drop-targets-and-the-target-decides.md) and [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md) work around.

## History

- 2026-08-27 — Pages and blocks, `partOfPage`, `document.code` rows, one `UndoManager` per document
  and one order per page keyed by the page element (was ADR 0084).
- 2026-09-21 — Structural undo as a per-window stack with no server state (was ADR 0203).
- 2026-09-21 — The assistant's write into an open document became a step; `PageScope` holds
  `UndoStep`s (was ADR 0204).
- 2026-09-21 — The page's order keyed by container, sixteen remembered, shared by two views
  (was ADR 0205).
- 2026-09-21 (undated in the records) — Only typing merges with typing; every other edit is its own
  step (`UndoHub.committing`).
