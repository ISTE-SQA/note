# Proposal — an operation can be taken back

- **Status:** not started. This is a plan for a session to pick up; nothing here exists yet.
- **Date:** 2026-09-21
- **Follows:** [ADR 0202](../adr/0202-a-page-collects-its-parts-when-the-text-lets-go.md) — the one
  place undo already works without a journal, and the reason it does not generalise
- **Follows:** [ADR 0123](../adr/0123-the-trash-is-a-week-long.md) — the trash, which is what makes a
  delete invertible at all
- **Follows:** [ADR 0084](../adr/0084-a-block-of-a-page-belongs-to-the-page.md) — one undo stack per
  page, across every document on it
- **Follows:** [ADR 0035](../adr/0035-what-the-agent-may-do.md) — risk classes, which are already a
  classification of operations by how hard they are to take back

## What was asked for

> proposal 5 would sound really nice / because this could then also capture stuff like removing stuff
> in the tree, conflict handling with incoming edits, e.g. / what would be the cost to do that?

Proposal 5 was: _the platform records reversible operations and the editor's undo asks the platform to
reverse one, instead of each feature inventing a private undo._

## What exists, and what does not

**Text undo is solved and is not this.** `packages/editor-document/src/editor/undo-scope.ts` holds a
Loro `UndoManager` per document (`UndoHub`) and an ordered stack per page across every document on it
(`PageScope`). It is per-peer selective undo, rebased against edits arriving from other people while
you type — which is exactly "conflict handling with incoming edits", for text, today. Leave it alone.

Two properties of it are worth stealing rather than rebuilding:

- **The stack holds who can reverse a step, not the step.** `PageScope` holds hubs; each hub decides
  what an undo _means_ in its own document.
- **A step that can no longer be reversed answers `false`, and the stack moves down to the next one.**
  `PageScope.step` already does this, and the comment there is the design: a hole in the middle of a
  stack must not stop Ctrl-Z, it must be walked past.

**Structure undo does not exist.** A delete, a move, a rename, a config write, a create — none can be
taken back. The trash is the only recovery for one of the five, and it is a panel you navigate to
rather than a keystroke.

**ADR 0202 is the exception that shows the shape.** Where a structure is _derived_ from text, the
derivation is the undo: putting the embed back re-creates the reference, and the reference coming back
is what brings the container back. Nothing is replayed, so nothing can fail to replay. That is why the
picture case needs no journal — and why the tree does: nothing derives the tree from anything.

## The shape of the thing

1. **An operation records its own inverse, at the time it happens.** Not a diff to be interpreted
   later: the call that reverses it, in a form the server can execute.
2. **An inverse is valid only while the world still matches its precondition.** Structure cannot be
   merged — "deleted" against "renamed" has no join — so this is optimistic concurrency, and a refusal
   with a sentence a person can read is a feature of the design and not a failure of it.
3. **Text stays Loro's.** The journal covers structure and metadata. Where a gesture is both, the two
   halves are one entry (see _the hard parts_).
4. **The stack is the window's; the journal is the server's.** Every mutating response carries the id
   of the operation it made, and a window remembers the ids _it_ caused. Undo is then "my last
   operation in this window", which is what people mean by it, and "undo on my phone took back what my
   laptop did" cannot happen without a session table to get wrong.

## Phase 1 — the journal, with no user interface (≈4 days)

Do this first even though nothing is visible at the end of it. Every surface afterwards is a thin
thing over it, and the whole design risk is here.

**Schema** — `packages/server/src/db/schema.ts`, plus a **new migration file** (`0008_*.sql`). Not folded
into `0000_init.sql`: 1.0.0 has shipped, and the migrator compares the journal's `when` against the
last applied row rather than a hash, so an edited baseline is a migration the database believes
it has already run (CLAUDE.md §5).

```
operation
  id            uuid pk, uuidv7 (so id order is time order)
  group_id      uuid not null      -- one gesture; a delete of a folder is one entry
  actor_user_id uuid not null -> "user" on delete cascade
  performed_at  timestamptz not null default now()
  kind          text not null      -- container.create | .update | .move | .remove | .restore | .copy
  subject_id    uuid               -- deliberately NOT a foreign key: the row may be purged
  inverse       jsonb not null     -- {op, args} the server can execute
  precondition  jsonb not null     -- what must still hold for the inverse to be honest
  undone_at     timestamptz        -- null while it stands; set when reversed
index (actor_user_id, performed_at desc)
```

**Writing it** — `ContainerService`'s six mutating methods (`create`, `update`, `move`, `copy`,
`remove`, `restore`), **inside the same transaction as the mutation**. A journal entry that can exist
without its operation, or an operation without its entry, is worse than no journal.

**Preconditions, per kind.** Not `updated_at`: the projection writes that for a derived title, so an
`updated_at` precondition refuses undo after somebody else's keystroke. Ask the semantic question:

| kind      | inverse                          | precondition                                               |
| --------- | -------------------------------- | ---------------------------------------------------------- |
| `create`  | remove (hard, if still empty)    | the container exists and has no children not in this group |
| `update`  | update, with the previous values | the fields this set still hold the values it set           |
| `move`    | move back                        | `parent_id` and `sort_key` are still where it left them    |
| `remove`  | restore                          | still trashed, with the `deleted_at` this delete stamped   |
| `restore` | remove                           | still live, and still where the restore put it             |

**Route** — `POST /api/operations/:id/undo`, `actor: "user"`, refusing anything whose
`actor_user_id` is not the caller. It answers `{ undone: true }` or a 409 whose message names what
changed: _"Somebody moved this since; it is in Projects now."_ A redo is the undo of the undo, which
is one more journal entry and no new concept.

**Retention** — the same shape as the other three sweeps (`TrashService.collect`,
`BlobService.collectOrphans`, the storage fold): a keyed job off an unreferenced interval. Never
longer than the trash's window, because an inverse that restores a purged row is a lie.

**Tests** — `packages/server/test/operations.integration.test.ts`: one per kind for the happy path,
one per kind for the precondition refusing, one for "another user may not undo mine", one for a group
of 500 children undone as one entry, one for an entry whose subject was purged answering cleanly.

## Phase 2 — the tree can take it back (≈3 days)

The surface a person meets. `packages/client/src/state/containers.ts` remembers the operation ids this
window caused; Ctrl-Z in the sidebar reverses the last one that is still reversible, walking down past
the ones that are not. A toast after a delete or a move carries **Undo**, which is the same call.

The refusal is half the work: when the platform says no, the toast says what changed and offers to
show it. A silent failure here is worse than no undo, because the person has already stopped looking.

## Phase 3 — one order per page (≈3 days, and the fiddly one)

Extract the seam in `undo-scope.ts`: `PageScope` stops holding `UndoHub[]` and holds a small interface
(`run(action, scope): boolean`) that `UndoHub` implements and a new `PlatformStep` also implements by
calling the undo route.

Then **compound steps**, which is the part with no clean answer yet: a gesture that is both text and
structure — the slash menu making a table and writing its embed — must take one Ctrl-Z, not two. A
`CompoundStep` holding an ordered pair runs both halves and answers `false` if either is gone. Get the
order right: structure back before the text that names it on undo, text first on redo.

Note what Phase 3 does **not** have to cover, thanks to ADR 0202: a picture pasted into a page, a file
dropped into it, a table made on it. Those are collected and restored by the reference, so the text
step alone is already the whole undo. Phase 3 is for the gestures where that is not true.

## Phase 4 — a turn is an operation (≈2 days)

The agent already tracks what it made in a conversation (`ctx.own` in
`packages/server/src/agent/operations/`). One `group_id` per turn makes "undo what the assistant just
did" a single call, which is the most valuable single thing on this list and the cheapest once Phase 1
exists.

## The four hard parts

1. **Compound steps** (Phase 3). The only one with no worked answer here.
2. **Operations with no inverse.** Purge, secrets, ACL, share, a mirror's write, a config write that
   costs a mail account its session. The journal must _know_ these are not reversible rather than
   record an inverse that half-works. The agent's `write` / `confirm` / `never` classification is the
   ready-made vocabulary; a `never` operation writes no journal entry and the UI offers no undo.
3. **Offline.** An operation made offline and synced later has a precondition from another era. For
   v1: an operation that arrives through the sync path journals with `undone_at` unset and is simply
   never offered as undoable in that window, because the window has no id for it. Say so in the ADR
   rather than discovering it.
4. **Two sessions, one user.** Solved by construction — the stack is the window's — but only as long
   as nothing is tempted to add "undo my last operation anywhere". Do not.

## Invariants to hold on to

- **Never resurrect a person's trash entry.** `deleted_by` is not null there; an undo of an operation
  this journal recorded is the only thing that may clear it.
- **Never undo across actors.** The journal is keyed by user, and an entry is reversible by the person
  who caused it and nobody else, whatever their permission on the container.
- **A refusal names what changed.** A 409 with a bare code makes this feature feel broken.
- **The journal is never the source of truth.** Delete the whole table and the product still works; it
  can only cost people an undo.

## How to know it worked

End-to-end, in `e2e/undo.spec.ts`:

- delete a folder of three things from the tree, Ctrl-Z, all four rows are back where they were;
- move a page into another folder, undo from the toast, it is back at its old position among its
  siblings and not merely under its old parent;
- rename, undo, redo;
- undo something a second browser moved in between: the toast says what changed, and nothing moves;
- ask the agent to make three containers, undo the turn, the tree is as it was.
