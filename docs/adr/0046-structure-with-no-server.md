# 0046 — Structure with no server

- **Status:** superseded by [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-19
- **Follows:** [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md),
  [ADR 0042](0042-the-peer-in-the-middle.md), [ADR 0043](0043-an-unsendable-message-waits.md),
  [ADR 0045](0045-a-copy-you-can-live-on.md)

## Context

By ADR 0042 the desktop app could read offline and edit a document offline. What it could not do was
**make one**. A person on a train could write in a note and could not create a note, could not rename
a folder, could not drag anything anywhere. That is a strange shape for a feature called offline, and
it is the hole this closes.

Two pieces built for other reasons turn out to be exactly what it needs:

- [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md) made the containment tree a CRDT, so
  where a container sits is something two disconnected machines can disagree about and converge on.
  The tree document rides the same socket as every other, so the peer already carries it.
- [ADR 0045](0045-a-copy-you-can-live-on.md) let a caller choose a container's id, for the restore.
  That is exactly what a container made offline needs: it must have an id the moment it exists,
  because the tree document and every embed pointing at it are written with one.

## Decision

**The four routes the sidebar uses are answered locally when they cannot be made.** Each is attempted
against the network first — a reachable server must always be the one that decides — and answered
here only when there was nothing to try.

- **Create.** An id is generated, the node is placed in the tree document, a container is written into
  the copy under the path the server's answer would have had, and the **call** is queued: `POST
/api/containers` with the id already in it. Not an intent — a call. When it is finally made, the row
  appears where the tree document already says it is.
- **Rename.** Queued as `PATCH`, and the copy updated. Nothing structural, so the tree document has
  nothing to say about it.
- **Move and delete.** Written to the **tree document and not queued**. The document is what decides
  where a container sits and whether it is in the trash, and the server's mirror writes the columns
  from it on reconnect. Queueing them as well would be the same change made twice, by two mechanisms
  that can disagree.

The queue is [ADR 0043](0043-an-unsendable-message-waits.md)'s outbox, generalised from "a send" to "a
call". A 409 on a queued create is treated as done: with a client-chosen id, "already exists" is what
an interrupted replay looks like.

### Which tree document, with no ACL to ask

Offline this machine cannot resolve an ACL root, so it asks the documents themselves: the one holding
a node for the parent is the one to write in. That answers exactly when the peer has the document,
which is exactly when there is something to write — and when it has none, the container is still made
and lands wherever the server puts it, under the parent it names.

## Consequences

**What works offline now:** making, renaming, moving, trashing, and everything ADR 0042 already gave.
The sidebar behaves.

**What it costs.**

- The answer to a create is a container DTO **built here**, and the shell cannot tell — which is the
  point, because the alternative is every view learning about a second kind of container. Two of its
  fields are the app's best guess: `permission` is `admin` (the optimistic answer a local copy needs,
  as in ADR 0042) and `ownerId` comes from the parent.
- **A create that the server later refuses** — a type not creatable there, a permission lost while
  away — becomes a failed item in the outbox, with the container still in the tree document and in the
  copy. That is visible and recoverable rather than silent, and it is the same shape as a refused
  send.
- The proxy now reads the body of four more routes. Still narrow, still only after the request could
  not be made.
