# 0003 — SQL-authoritative containment tree, for now

- **Status:** superseded by [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md) (2026-08-19)
- **Date:** 2026-08-11

## Context

`Note.md` D2 and §3.2 say the container hierarchy is a **Loro movable-tree document per root**, with
`container.parent_id` and `container.sort_key` as denormalisations of it — kept in SQL so the sidebar,
search and every ACL walk can read the structure without loading a CRDT document.

Milestone 1 needed the hierarchy working end to end: create, rename, move, delete, restore, with two
browsers staying in step. Implementing the tree document as the authoritative store at the same time
would have meant, in one milestone: the movable-tree schema, a mirror job that keeps the SQL columns
in step with it, reconciliation for when they drift, and a second sync channel for tree documents —
before the first directory could be renamed.

## Options

1. **Tree CRDT authoritative from the start.** Faithful to D2. Buys offline moves. Costs a mirror and
   a drift-reconciliation path that has to be right before anything else in the milestone works.
2. **SQL authoritative, tree CRDT deferred.** Structure changes go through `ContainerService`, which
   is already the only writer. Ordering is a fractional index, so concurrent inserts do not collide.
   Concurrent moves resolve last-write-wins with a cycle check inside the transaction.
3. **Drop the tree CRDT from the spec.** Cheapest, and wrong: offline moves are a real requirement of
   D7, and retrofitting a CRDT under a live tree later is far worse than building it in.

## Decision

Option 2. The schema is already shaped for option 1 — `parent_id`, `root_id` and `sort_key` exist as
denormalisations, and `crdt_doc_kind` has a `tree` value with storage and loading already written —
so closing the gap is adding the document and a mirror, not a migration.

## Consequences

- Observable behaviour today matches the spec: the platform is the only writer, so there is no window
  in which two peers disagree about the tree. Nothing user-facing depends on the difference.
- What is genuinely missing is **offline structural edits**: a client that moves a container while
  disconnected has nothing to merge on reconnect. Content edits are unaffected — those are real Loro
  documents already.
- Concurrent moves of the _same_ container from two online clients resolve last-write-wins rather than
  by tree-CRDT semantics. For a move, those two outcomes differ only in pathological cases, and
  neither produces a cycle, because the cycle check runs inside the move transaction.
- **This must be closed before the offline work in Milestone 9.** Until then, treat `parent_id` and
  `sort_key` as the source of truth and do not write a partial tree document — one authority at a time.
