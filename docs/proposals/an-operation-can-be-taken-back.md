# Proposal — an operation can be taken back

- **Status:** **Phases 1, 3 and 4 are built** (2026-09-21 —
  [ADR 0203](../adr/0084-a-block-belongs-to-its-page-and-undo-to-the-window.md) and
  [ADR 0204](../adr/0084-a-block-belongs-to-its-page-and-undo-to-the-window.md)).
  Phase 2 is not, and is the one the plan says to build only when a real conflict is seen.
- **Date:** 2026-09-21, revised the same day — **undo lives in the window, not on the server** (see
  _Where undo lives_). The first draft put a journal table behind it; that is now the fallback rather
  than the plan.
- **Follows:** [ADR 0202](../adr/0011-a-pages-text-decides-its-sections-and-its-parts.md) — the one
  place undo already works without anybody recording anything, and the reason it does not generalise
- **Follows:** [ADR 0123](../adr/0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md) — the trash, which is what makes a
  delete invertible at all
- **Follows:** [ADR 0084](../adr/0084-a-block-belongs-to-its-page-and-undo-to-the-window.md) — one undo stack per
  page, across every document on it
- **Follows:** [ADR 0035](../adr/0035-what-the-agent-may-do-and-where-it-is-asked.md) — risk classes, which are already a
  classification of operations by how hard they are to take back

## What was asked for

> proposal 5 would sound really nice / because this could then also capture stuff like removing stuff
> in the tree, conflict handling with incoming edits, e.g. / what would be the cost to do that?

and, on reading the first draft of this:

> I would prefer if undo/redo remains a mostly local and not server side thing

> the primary goal is that there is no server state that needs to be maintained for that, or even
> managed when clients dynamically connect and unconnect / this should really be a per peer feature

## The constraint, before anything else

**Undo is a per-peer feature and the server holds no state for it. None.**

Not a table, not a cache, not a row per session, not an entry in Redis, nothing keyed by connection.
A window opening, closing, losing its socket for forty seconds in a tunnel or coming back three days
later changes **nothing anywhere**, because there is nothing on the other side that knows its undo
stack exists. There is no registration to do, no expiry to tune, no reconnection handshake to carry a
stack across, and no sweep to write for the stacks of windows that never came back.

That is not a concession: it is the shape the text half already has. A Loro `UndoManager` is per peer
by construction — it records this peer's operations and leaves everybody else's alone — and a peer is
a window. Making the structural half anything else would have been the inconsistency.

Everything below is measured against this. The **one** thing in the plan that could be mistaken for a
breach is `expect` in Phase 2, and it is not one: a precondition carried on a request and evaluated
inside the write's own transaction stores nothing, remembers nothing between calls and has nothing to
clean up — it is `If-Match`, not a session. It is also optional; see there.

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
  surprising choice rather than the safe one. **Accepted, and less of a cost than it looks**: the
  thing this is for is a desktop app somebody leaves open for days (ADR 0039), where "the life of the
  window" is the life of the working week.
- **Nothing can be taken back that this window did not watch happen.** Which is the wanted
  behaviour, not a gap — see _Phase 4_.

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

## Phase 1 — the stack, and the tree can take it back (≈3 days) — **done**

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

## Phase 2 — the conditional write (≈1 day, optional)

`expect` on `PATCH` and `move`, as above, and the stack uses it.

**Check it against the constraint before building it.** It stores nothing and is keyed to no client —
a field on a request, read inside the transaction that does the write, forgotten the moment the reply
is sent — so it costs the server no state and no lifecycle. But it is also the only part of this plan
that touches the server at all, and Phase 1 is already correct without it: the window's replica is
kept current by the socket, so the race it closes is the few milliseconds between the check and the
call.

So build Phase 1, use it, and add this if a real conflict is ever seen. If it is never built, nothing
else here changes — which is the test of whether a piece of server work belongs in a per-peer feature
at all.

## Phase 3 — one order per page (≈3 days, and the fiddly one) — **done, in the half phase 4 needed**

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

**What was built (ADR 0204):** the seam, and only the seam. `PageScope` holds an `UndoStep` —
`run(action, scope): boolean` — which `UndoHub` implements and so does the step an incoming write
leaves behind. It cost a dozen lines, because the scope already treated a hub as "something that can
run in a direction and say no".

**Compound steps are still not built**, and ADR 0202 is why they can wait: nearly every gesture that
is both text and structure on a page is already one undo, because the structure is derived from the
text and the text step is the whole of it. Build them when a gesture turns up that ADR 0202 does not
cover, and get the order right then: structure back before the text that names it on undo, text first
on redo.

## Phase 4 — what the assistant did to something you are looking at (≈2 days) — **done**

**There is no "undo the assistant's turn" feature, and there should not be.** What was asked for is
narrower and better: _"only if the thing is open — and then the regular undo/redo log should capture
it"_. An edit you watched arrive in a document you had open is part of the sequence of things that
happened to that document in front of you, and Ctrl-Z is what walks back through that sequence.

**It does not work that way today, in either half**, and the reason is worth understanding before
changing it:

- **Text.** A Loro `UndoManager` is _per peer_ — it records the local peer's operations and
  deliberately leaves everybody else's alone, which is the whole reason two people can type in one
  paragraph. The assistant writes through the server as another peer, so its edits are somebody
  else's as far as the stack is concerned.
- **Structure.** The stack holds calls _this window made_, and the window made none of these.

So this phase is one rule, applied twice: **an assistant's write, into a container this window has
open, is recorded as this window's own step.** For text, capture the diff the incoming update
produced and push a `Reversible` that reverses it; for structure, turn the change frame into the same
thing. The constraint is the entire design, and it must be stated in the ADR: **only the assistant's
writes, and only while the container is open.** Widen it to a colleague's edits and Ctrl-Z starts
taking back other people's typing, which is the one thing per-peer undo exists to prevent.

Do it last. It is the only part that needs a rule about _whose_ edit an edit is, and the first three
phases are worth having whatever is decided here.

**What was built (ADR 0204), and the two things the plan above got wrong:**

- **The text half only.** The structural half is not there and should not be: "only while it is open"
  has nothing to attach to in a tree that is always on screen, and what would be left of the rule is
  "undo the assistant's turn" — which is the feature that was explicitly not asked for.
- **The rule needed one thing from the server after all**, and it is a label rather than state: an
  update the server wrote carries `server:<instance>:assistant:<userId>` when the assistant wrote it.
  The plan assumed the client could tell; it cannot. Loro raises an imported change with an empty
  origin and `import` takes no argument that would fill one in, so the bytes know which _peer_
  committed an operation and nothing about whose behalf it was on. Without the label the choice would
  have been "every server write is undoable" — which would put a mail mirror's write and a colleague's
  assistant on your Ctrl-Z — or nothing at all.

The step itself is what the plan described: capture the diff the incoming update produced and push a
reversible that reverses it, anchored on Loro cursors and refused when what it would remove is no
longer there.

## When to come back for a server-side journal

Write it down so the door is not lost. Two things would call for one, and neither has been asked for:

- undo that survives a reload or crosses devices — explicitly **not** wanted: the target is a desktop
  app that stays open, and a stack that outlived the window would be a different feature wearing the
  same keystroke;
- undo by somebody other than the person who did it — an administrator putting back what a colleague
  deleted, which is a permissions feature and not this one.

An audit trail is **not** on that list and should never be smuggled in as an undo table: different
retention, different permissions, different readers. If a journal is ever wanted anyway, the first
draft of this file is in the git history and the schema in it still stands.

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
- **The server never learns that undo exists.** If a change ever seems to need a row, a session or a
  cache on the server to make undo work, it is the wrong change — go back to _The constraint_ and
  find the version that does not.

## How to know it worked

End-to-end, in `e2e/undo.spec.ts`:

- the assistant writes into a document you have open, Ctrl-Z, its line goes — **and is gone from the
  server's copy too**, because the undo is an edit and not a redraw (built; `e2e/undo.spec.ts`);
- delete a folder of three things from the tree, Ctrl-Z, all four rows are back where they were;
- move a page into another folder, undo from the toast, it is back at its old position among its
  siblings and not merely under its old parent;
- rename, undo, redo;
- create a document, undo, and the tree **and the trash** are both as they were;
- undo something a second browser moved in between: the toast says what changed, and nothing moves;
- reload, and Ctrl-Z does nothing — which is the documented behaviour and worth pinning so nobody
  "fixes" it into a server journal by accident.
