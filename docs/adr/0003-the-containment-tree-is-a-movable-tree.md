# 0003 — The containment tree is a Loro movable tree per root, and every placement goes through it

- **Status:** accepted
- **Date:** 2026-08-11
- **Revised:** 2026-09-21
- **Absorbs:** 0040, 0206
- **Related:** [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)

## Context

`Note.md` D2 chose Loro partly for its **movable tree**, which maps directly onto the container
hierarchy, and §3.2 says the hierarchy is a tree document per root with `container.parent_id` and
`container.sort_key` as denormalisations of it — kept in SQL so the sidebar, search and every ACL walk
can read structure without loading a CRDT.

Milestone 1 deferred that and made the columns authoritative, noting that the gap was **offline
structural edits**. The desktop app is the offline work: a machine disconnected for a week that moved
a folder has an intent and no arbiter, and two that each moved the same folder produce not a lost move
but a _cycle_ — A under B on one side, B under A on the other, last-write-wins on a column, and a
subtree that no longer reaches the root.

## Decision

### 1. The tree document is the authority on placement

**The containment tree is a Loro movable tree, and `parent_id`/`sort_key` are written from it.**
Implementation in `server/src/containers/tree.ts` (`TreeService`) and
`container-model/src/tree-document.ts`.

- **One document per root** — a container with no parent, in practice one per account
  (`ensureUserRoot`). Grants inherit all the way down and nothing breaks the chain
  ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)), so everything in one document is governed by one set of grants and subscribing
  is one permission question, answered by the one guard. `TreeService.rootOf` is `container.root_id`,
  which `ContainerService.move` maintains; a root's own placement is held by nothing but SQL.
- **A node carries its container's id and a trash flag, and nothing else.** Titles, types and icons
  stay columns: they are read constantly without loading a document, and a second copy would be a
  second thing to keep true.
- **Sort keys are Loro's fractional indices**, mirrored into `sort_key`. `container-model`'s
  `between` / `betweenMany` / `appendAfter` survive for callers with no document and for the
  projection's working keys, which the document's keys then replace (§3).

### 2. Which direction writes, and when

- **The server's own changes** (REST create, move, remove, restore) write the document first and the
  columns from what it then says (`place`, `relocate`, `setDeleted`). `create` places the node before
  the row is inserted, so the row is written once, already agreeing. A move the document refuses —
  it would swallow the mover — never reaches the columns.
- **A peer's change** arrives as a CRDT update on the `sync` channel, whose frames name a document
  kind (`DocKind = "content" | "tree"`). `TreeService.reconcile` runs on settle and writes the columns
  from the document. **It checks a placement before it believes it** ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)): the parent
  must be a row in the same region, not in the trash, and take the child by the containment rule. A
  refused placement is reverted in the document to what the columns say, and a node naming a container
  that has a row in another region is detached. A node naming a container with **no row at all** is
  skipped, not deleted — that is an offline peer's create arriving before its row.
- **`rebuild`** is the third direction, columns to document: the first build of a root's document,
  and the repair when a document turns out to be missing something SQL knows (a `place` or `arrange`
  that meets an unknown parent rebuilds and retries). It is the only thing that writes a document from
  SQL, and it rewrites the region's sort keys in batches.
- **A tree document is caught up to the log before every write** (`crdt.catchUp` in `write`). The bus
  is best-effort, and an instance with a stale replica would place a container beside siblings it does
  not know about.

### 3. What a page derives is placed like anything else

Sections, fenced blocks and the containers filed under headings are worked out by `DocumentProjection`
on every content settle ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)). They are placed **in the tree document** too, through
`TreeService.arrange`, once the columns for the page are written.

1. **One write for the whole page**: levels parent-first — a section must be in the document before
   what is under it — each with its live children in text order, plus the ids the text no longer has,
   which are detached. A level already in that order is left alone, so an edit that changes no
   structure produces no update, no log row and no broadcast.
2. **Nothing to say is the ordinary case.** A page with no headings, no fences and no children makes
   no structural write; otherwise every burst of typing would put its root on the sync bus.
3. **The document's keys win.** `arrange` answers with the key the document gave each child and the
   projection writes those into `sort_key`; left for `reconcile`, every child would disagree and be
   announced as a move.
4. **This is the one write that goes columns first.** Which row stands for which heading is decided by
   reading the rows, and new ids do not exist until they are inserted. A tree settle landing between
   the two writes reverts the filing in the columns; the `arrange` that follows says the intended thing
   regardless and the settle it causes copies it back.

**The trap this closes:** the projection once wrote placements in SQL alone. The next settle of the
root — any create or move anywhere in it — found a picture whose row said "under the second heading"
and whose node said "under the page", believed the node, and moved it back; the next keystroke filed
it again. `reconcile` cannot tell a stale node from a correct one, so it must stay conservative; the
only fix is that no placement exists that the document has not been told about.

### 4. The trash is a flag in both stores

A trashed node stays in the document and carries `deletedAt`, so delete-versus-restore across two
peers is last-write-wins on one map key. Loro's own `delete` is reserved for a container that leaves
the document — a hard delete. **The document flags the subject of a delete; the columns flag the whole
subtree.** So reconcile reads the absence of a flag under a trashed parent, or on a link whose target
is trashed, as no information — reading it as "restore" once lifted a trashed folder's children back
out and the purge rescued them to the account root.

### A peer's placement must be rooted and acyclic

Two refusals joined the containment check in `reconcile` after the security review 2026-12-14 (M3), where one crafted
update wrote a cycle into `parent_id`: a placement is written only when its chain climbs to the document's
root, and only when it would not close a cycle against the columns as they stand at that step; a placement
refused for a cycle is tried once more after the rest, so a legitimate swap lands. A peer's delete is a flag
and the server stamps its time. [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md) §3 holds the full rule and the bounds on every walk.

## Consequences

- Offline create, move, reorder, trash and restore merge without a conflict UI. Concurrent moves
  converge by tree-CRDT semantics, and **a cycle is impossible**: Loro refuses one locally and resolves
  one that arrives concurrently. Property tests in `container-model/test/tree-document.test.ts`; the
  end-to-end mirror and the refused-placement attack in `server/test/tree.integration.test.ts`.
- A peer's tree holds a page's headings, fences and what is filed under them — what an offline copy
  and a second instance see. Placing a level is a Loro move per child and reading one an index lookup,
  so the cost is the size of the page, not of the tree.
- A structural write touches the CRDT log as well as the row: one append, and structure changes far
  less often than text. `CrdtService.mutate` holds the document's lock, so two structural changes never
  interleave within one document.
- Nothing moves between two people's trees ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)), so `relocate` across two documents
  (detach, re-place, rebuild the far side) is mechanism no caller reaches today.
- A person moving a derived container in the sidebar while the page settles is overruled by the text.
- **The fallback.** `ContainerService` and `DocumentProjection` can be built without a tree service,
  and then write the columns alone; that path is for unit suites and tools. The application always
  attaches one. Mixing the two on one installation does not work — the sort keys are from different
  families.

## History

- 2026-08-11 — Columns authoritative, tree CRDT deferred to the offline milestone (was ADR 0003).
- 2026-08-19 — The containment tree became a Loro movable tree per ACL root, columns written from it; sort keys rewritten by a one-off `tree:backfill` (was ADR 0040).
- 2026-08-24 (undated in the records) — `tree:backfill` removed; `rebuild` remains as first build and repair.
- 2026-09-02 — `reconcile` checks a peer's placement and reverts what it refuses ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)).
- 2026-09-05 — With inheritance unbreakable, one document per root, i.e. per account ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)).
- 2026-09-21 — The projection's derived placements go through `TreeService.arrange` (was ADR 0206).
- 2026-12-15 — Placements must be rooted and must not close a cycle; a peer's delete is stamped by the server (security review 2026-12-14, M3).
