# Proposal — an operation can be taken back

- **Status:** not started. This is a plan for a session to pick up; nothing here exists yet.
- **Date:** 2026-09-21, revised the same day — **undo lives in the window, not on the server** (see
  _Where undo lives_). The first draft put a journal table behind it; that is now the fallback rather
  than the plan.
- **Follows:** [ADR 0202](../adr/0202-a-page-collects-its-parts-when-the-text-lets-go.md) — the one
  place undo already works without anybody recording anything, and the reason it does not generalise
- **Follows:** [ADR 0123](../adr/0123-the-trash-is-a-week-long.md) — the trash, which is what makes a
  delete invertible at all
- **Follows:** [ADR 0084](../adr/0084-a-block-of-a-page-belongs-to-the-page.md) — one undo stack per
  page, across every document on it
- **Follows:** [ADR 0035](../adr/0035-what-the-agent-may-do.md) — risk classes, which are already a
  classification of operations by how hard they are to take back

## What was asked for

> proposal 5 would sound really nice / because this could then also capture stuff like removing stuff
> in the tree, conflict handling with incoming edits, e.g. / what would be the cost to do that?

and, on reading the first draft of this:

> I would prefer if undo/redo remains a mostly local and not server side thing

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
picture case needs no record at all — and why the tree does need one: nothing derives the tree from
anything.

## Where undo lives

**In the window that did the thing, in memory, exactly like the text half.**

The realisation that makes this cheap: **every inverse is a call the client is already allowed to
make, with data the client already had.** It rendered the row before it changed it, so it holds the
previous parent, the previous title, the previous config; the restore route exists; the move route
takes a parent and an index. There is nothing for a server to remember that the window does not
already know.

| what was done | how it is taken back            | route                          |
| ------------- | ------------------------------- | ------------------------------ |
| create        | delete it, then purge the entry | `DELETE`, then `POST /purge`   |
| rename/config | write the previous values back  | `PATCH /containers/:id`        |
| move          | move back, to the old index     | `POST /containers/:id/move`    |
| delete        | restore                         | `POST /containers/:id/restore` |
| restore       | delete                          | `DELETE /containers/:id`       |
| copy          | delete the copy, then purge     | `DELETE`, then `POST /purge`   |

_Create is delete **and** purge on purpose._ A container made and immediately un-made should not leave
a week-long trash entry naming something the person never meant to keep — which is the complaint ADR
0202 exists to answer, in a smaller form.

**What this gives up, stated plainly:**

- **Undo dies with the window.** A reload, a crash, a second device: the stack is gone. This is what
  every editor does, it is what the text half already does (a Loro `UndoManager` is per session and
  in memory), and making the structure half behave differently from the text half would be the
  surprising choice rather than the safe one.
- **No "undo what the assistant just did" for free.** The agent runs on the server and the window
  never made those calls. That is the one phase below that needs something else, and it can be built
  on the chat turn's own record rather than on a general journal.
- **No audit trail.** There was never going to be one here anyway: a journal for undo and a journal
  for "who did what" are different retentions, different permissions and different tables.

**What it gains beyond the saved code:** it works offline, because a compensating call queues in the
outbox exactly as the original did; and "undo on my phone took back what my laptop did" is
unreachable by construction, because the phone's stack is empty of my laptop's work.

## Conflict handling, without a journal

The one property the server-side draft had that a naive local stack does not: an inverse that is
**refused when the world has moved**. Undoing a move after a colleague moved it would otherwise
silently win, and their change would vanish under a keystroke meant to be safe.

Two layers, and do both in this order:

1. **Check the replica first.** Every entry carries what the operation _left behind_ — the parent and
   index a move produced, the title a rename set, the `deleted_at` a delete stamped. The window's
   container store is kept current by the sync socket, so comparing before calling costs nothing and
   catches everything a person will actually hit. A mismatch is not an error: the entry answers
   `false`, the stack walks down to the next one, and a toast says what changed.
2. **Then make it airtight, on the routes that already exist.** A small, optional `expect` on
   `PATCH /containers/:id` and `POST /containers/:id/move` — "apply this only if the title is still
   `X`", "only if the parent is still `Y`" — answered with a 409 naming what it found. That is
   **optimistic concurrency on the container API, not an undo feature**: it closes the millisecond
   between the check and the call, and it is worth having for the three other places in the product
   that read-then-write a container. Half a day, one schema field, no new table.

This is the honest limit of the local design and it should be written into the ADR: **structure
cannot be merged.** "Deleted" against "renamed" has no join, so the answer to a conflict is a refusal
with a sentence a person can read, never a guess.

## Phase 1 — the stack, and the tree can take it back (≈3 days)

One phase, because with no server work there is nothing to build before the surface.

**The stack** — new, `packages/client/src/state/undo.ts`:

```ts
interface Reversible {
  label: string; // "Delete 3 items", for the toast
  still(): boolean; // does the store still look like what I left?
  undo(): Promise<void>; // the compensating call(s)
  redo(): Promise<void>; // and back again
}
```

A bounded stack (50 entries is plenty; this is a keystroke, not a history) with `undone`/`redone`
arrays and the same walk-past-a-hole loop `PageScope.step` already has. Nothing in it is aware of
containers, so a plugin surface can push its own entry later.

**Pushing entries** — the mutating helpers in `packages/client/src/state/containers.ts`, which are
already the one place the shell changes anything, and already hold the previous row. One gesture is
one entry: `selection.ts` deletes a multi-selection through one call site, so the entry it pushes
restores all of them.

**The surface** — Ctrl-Z / Ctrl-Shift-Z in the sidebar, and an **Undo** action on the toast that
follows a delete or a move. The refusal is half the work: when the check fails the toast says what
changed and offers to show it, because a silent failure is worse than no undo — the person has
already stopped looking.

**Tests** — `packages/client/test/undo.test.ts` for the stack itself (order, redo clearing, an entry
that answers `false` being walked past, the bound) and the e2e list at the end of this file for the
rest.

## Phase 2 — the conditional write (≈1 day)

`expect` on `PATCH` and `move`, as above, and the stack uses it. Separable and separately valuable;
do it when the first conflict report arrives if not before.

## Phase 3 — one order per page (≈3 days, and the fiddly one)

Extract the seam in `undo-scope.ts`: `PageScope` stops holding `UndoHub[]` and holds a small interface
(`run(action, scope): boolean`) that `UndoHub` implements and a new step over `Reversible` also
implements. Then Ctrl-Z in a document walks back through text and structure in one order rather than
two.

Then **compound steps**, which is the part with no clean answer yet: a gesture that is both text and
structure — the slash menu making a table and writing its embed — must take one Ctrl-Z, not two. A
`CompoundStep` holding an ordered pair runs both halves and answers `false` if either is gone. Get the
order right: structure back before the text that names it on undo, text first on redo.

Note what Phase 3 does **not** have to cover, thanks to ADR 0202: a picture pasted into a page, a file
dropped into it, a table made on it. Those are collected and restored by the reference, so the text
step alone is already the whole undo. Phase 3 is for the gestures where that is not true.

## Phase 4 — undoing a turn of the assistant's (≈2 days)

The one thing the window cannot do by itself, because it never made the calls. The agent already
tracks what it made in a conversation (`ctx.own` in `packages/server/src/agent/operations/`), and a
turn already has a row of its own: hang the list of containers it created, moved or deleted off
**that**, and offer "undo this turn" in the chat where the turn is. A record scoped to a turn, with
the turn's retention and the turn's permissions — not a general journal, and not a precedent for one.

## When to come back for a server-side journal

Write it down so the door is not lost. Three things would call for one, and none of them has been
asked for:

- undo that survives a reload or crosses devices;
- undo by somebody other than the person who did it (an administrator putting back what a colleague
  deleted);
- an audit trail — which is a different feature with a different retention, and should not be smuggled
  in as an undo table.

If two of the three ever arrive together, the first draft of this file is in the git history and the
schema in it still stands.

## The hard parts

1. **Compound steps** (Phase 3). The only one with no worked answer here.
2. **Operations with no inverse.** Purge, secrets, ACL, share, a mirror's write, a config write that
   costs a mail account its session. The stack must _know_ these are not reversible rather than push
   an entry that half-works. The agent's `write` / `confirm` / `never` classification is the
   ready-made vocabulary; a `never` operation pushes nothing and the UI offers no undo.
3. **A second window of my own.** Two windows, one account: each has its own stack and each only
   recorded its own calls, so neither can take back the other's — the same property Loro's per-peer
   undo already has for text. Keep it. Do not add "undo my last operation anywhere".
4. **Offline.** Works, and is the one place the local design is _better_: the compensating call queues
   in the outbox like any other. What it must not do is compare against a replica it knows is stale —
   while offline, `still()` should answer from the local copy and say so in the toast.

## Invariants to hold on to

- **Never resurrect a person's trash entry.** `deleted_by` is not null there. Only an undo of a delete
  this window made may clear one, and it knows which those are because it made them.
- **Never undo across actors.** Free here: a window can only reverse what it did.
- **A refusal names what changed.** A silent no makes this feature feel broken.
- **Nothing is the source of truth but the server.** The stack is a convenience that can be thrown
  away at any moment, and losing it can only ever cost somebody an undo.

## How to know it worked

End-to-end, in `e2e/undo.spec.ts`:

- delete a folder of three things from the tree, Ctrl-Z, all four rows are back where they were;
- move a page into another folder, undo from the toast, it is back at its old position among its
  siblings and not merely under its old parent;
- rename, undo, redo;
- create a document, undo, and the tree **and the trash** are both as they were;
- undo something a second browser moved in between: the toast says what changed, and nothing moves;
- reload, and Ctrl-Z does nothing — which is the documented behaviour and worth pinning so nobody
  "fixes" it into a server journal by accident.
