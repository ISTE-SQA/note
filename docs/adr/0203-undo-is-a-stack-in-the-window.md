# 0203 — Undo is a stack in the window, and the server holds no state for it

- **Status:** superseded by [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) — one undo stack per page,
  and the per-peer Loro manager this is deliberately shaped like
- **Follows:** [ADR 0123](0123-the-trash-is-a-week-long.md) — the trash, which is what makes a delete
  invertible at all
- **Follows:** [ADR 0202](0202-a-page-collects-its-parts-when-the-text-lets-go.md) — the one place a
  structure is derived from text, where the derivation is already the undo
- **Plan:** [an operation can be taken back](../proposals/an-operation-can-be-taken-back.md) — phases
  2 to 4 of it are not built

## Context

Nothing done to the **tree** could be taken back. A delete, a move, a rename, a colour: the trash was
the only recovery for one of the five, and it is a panel you navigate to rather than a keystroke.
Text has had undo since ADR 0084 — a Loro `UndoManager` per document and one ordered stack per page —
so the two halves of the same product behaved differently in the same window.

The first plan for this was a server-side journal: an `operation` table written inside each mutation's
transaction, an undo route, preconditions in jsonb, a retention sweep. It was ruled out by the person
it was written for, in two sentences that turn out to be the design:

> I would prefer if undo/redo remains a mostly local and not server side thing

> the primary goal is that there is no server state that needs to be maintained for that, or even
> managed when clients dynamically connect and unconnect / this should really be a per peer feature

## Decision

### 1. The constraint

**Undo is a per-peer feature and the server holds no state for it.** Not a table, not a cache, not a
row per session, nothing keyed by a connection. A window opening, closing, losing its socket for forty
seconds in a tunnel or coming back three days later changes nothing anywhere, because nothing on the
other side knows the stack exists: there is no registration, no expiry to tune, no reconnection
handshake carrying a stack across, and no sweep for the stacks of windows that never came back.

That is the shape the text half already has. A Loro `UndoManager` records **this peer's** operations
and leaves everybody else's alone — which is why two people can type in one paragraph — and a peer is
a window. The structural half being anything else would have been the inconsistency.

### 2. It costs nothing to agree, which is why it is the design and not a concession

**Every inverse is a call this window may already make, with data it already had.** It drew the row
before it changed it, so it holds the previous parent and position, the previous title, the previous
icon; the restore route exists; the move route takes a parent and an index. There is nothing for a
server to remember that the window does not already know.

| what was done | how it is taken back           |
| ------------- | ------------------------------ |
| create        | delete it (see §5)             |
| rename        | write the previous title back  |
| icon, colour  | write the previous values back |
| move          | move back, to the old index    |
| delete        | restore                        |
| restore       | delete                         |
| copy, link    | delete what was made           |

`state/undo.ts` is the stack: a bounded list of `Reversible` entries — a label, a guard, an undo and a
redo — with no idea what a container is. `state/containers.ts` builds the entries, because it is
already the one place the shell changes anything and already holds what the row looked like before.

### 3. One gesture is one entry

`asOneGesture(label, run)` collects everything recorded inside it and pushes a single entry, undone
**backwards**. Deleting eleven marked rows is eleven calls and one Ctrl-Z, and the order matters the
moment a selection holds a folder and something inside it: the child has to come back before the
parent can be asked about it.

### 4. Conflict handling is a question asked of this window's own replica

An entry carries what the gesture **left behind** — the parent it moved to, the title it set — and is
asked before it runs whether the world still looks like that. The container store is kept current by
the sync socket, so a colleague moving the row in between is seen here without asking anybody, and
the entry steps aside with a sentence rather than overwriting their change with an old one.

**The question is asked per direction**, which is not a detail. An undo expects to find the world as
the gesture left it; the redo that follows expects to find it as the _undo_ left it. One answer for
both means every redo is refused by the undo it is undoing — measured in a browser during this work,
where Ctrl-Z put the old name back and Ctrl-Shift-Z then did nothing at all.

**A stale entry is walked past, not stopped at.** The same loop `PageScope.step` already runs for
text: a single unreachable gesture must not block every earlier one for the life of the window.

A server-side precondition (`expect` on `PATCH` and `move`) would close the milliseconds between the
check and the call. It is **not built**, and the plan states the test it has to pass first: it stores
nothing and is keyed to no client, so it costs the server no state — but Phase 1 is correct without
it, and if it is never built nothing else changes.

### 5. Undoing a create sends it to the trash; it does not purge it

The tidier answer would leave nothing behind — nobody meant to keep a folder they took back a second
later. It is still the wrong answer, because **this window cannot know the container is empty**:
content lives in a CRDT it may never have opened, and "I typed a paragraph into it and then pressed
Ctrl-Z in the sidebar" must not be how somebody loses it. A week in the trash is recoverable and a
purge is not. ADR 0202 purges instead, and may, because there it is the _platform_ collecting
something it made and can see the whole of.

A redo of a create makes a **new id**. Safe here and nowhere else: the container was made a moment ago
and taken back, so nothing had the chance to point at it.

### 6. Where the keystroke is, and where it is not

`Mod+Z` and `Mod+Shift+Z` are registered like every other shell shortcut — and the guard is the whole
safety of that. The keybinding layer runs on the **capture phase** and stops propagation on a match,
so an unguarded `Mod+Z` would take Ctrl-Z away from every editor in the product. It is bound only
while the sidebar has a **focused row**, which is the test `Delete` already uses and which reads out
loud: while a document's editor, a chat composer or a rename box holds the caret there is no focused
row, the guard says no, and the key travels on. `canUndo` is the second half — an empty stack does not
swallow a chord either.

**A delete and a drag leave nothing to aim a keystroke at**, so those raise a toast carrying **Undo**.
A rename does not: the row is still under the pointer and the keystroke reaches it.

**The focus is handed on rather than dropped**, which is what makes the keystroke reachable at all.
A delete moves it to the row that takes the deleted one's place — the sibling above, failing that the
one below, failing that the container it was in — because pressing undo straight after deleting
something is the commonest reflex there is and a guard that asks for a focused row has to be given
one. And a step puts the focus back on **what it was about**: undoing a rename moves the row, since a
level is sorted by title, and moving a DOM node blurs what was focused inside it — so without that,
the second press of a sequence somebody is still in the middle of is no longer the tree's.

## Consequences

- **Undo dies with the window**, and that is the decision rather than a gap. It is what the text half
  already does, and the thing this is for is a desktop app somebody leaves open for days, where the
  life of the window is the life of the working week. `e2e/undo.spec.ts` pins it so that it stays a
  decision.
- **No undo across devices, and none by anybody but the person who did it.** Free: a window can only
  reverse what it did.
- **No audit trail**, and it must never be smuggled in as one. Different retention, different
  permissions, different readers.
- **The agent's writes are not in the stack yet.** A Loro manager is per peer and the agent is another
  peer; the structural stack holds calls this window made, and it made none of these. Phase 4 of the
  plan is the narrow answer asked for — an assistant's write into a container this window has **open**
  is recorded as this window's own step — and it is not built.
- **An undo pressed inside the round trip of the gesture it undoes can be refused.** The tree's rows
  are written optimistically and confirmed by the socket, so for a moment the replica a guard reads
  can be behind what the person is looking at. The refusal is the safe direction and it says so, but
  it is the one rough edge worth knowing about; `e2e/undo.spec.ts` waits for the server rather than
  pretending otherwise.
- **Nothing the server does changes.** Delete `state/undo.ts` and the product still works; it can only
  ever cost somebody an undo.
