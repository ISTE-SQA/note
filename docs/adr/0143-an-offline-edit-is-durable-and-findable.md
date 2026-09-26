# 0143 — An offline edit is durable, and findable afterwards

- **Status:** superseded by [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-08
- **Follows:** [ADR 0041](0041-the-local-copy.md), [ADR 0042](0042-the-peer-in-the-middle.md),
  [ADR 0046](0046-structure-with-no-server.md)
- **Supersedes in part:** ADR 0042's durability claim, which was true of the design and not of the
  code

## Context

ADR 0042 says an edit is safe the moment it reaches the main process, and `gateway.ts` says so at the
line that applies one: _"applied here **first**, and persisted, before anything is sent anywhere.
That order is the durability claim: a crash between this and the send loses nothing."_

It was not persisted. `LocalDocuments` wrote a **snapshot** per document, debounced by five seconds
or twenty-five updates, so between the two an edit existed only in memory. And the sentence after the
claim was also untrue: the send is what gets retried on reconnect **only for a document something is
still subscribed to**, and upstream subscriptions live in the gateway's memory. A process that starts
fresh is watching nothing.

A seeded random walk over three peers and every way of interrupting them — the network going, a
socket dying without a word, the process being killed with work in it, a relaunch over the same
store — turned that into four faults, each of which is somebody losing something with nothing failing
anywhere:

1. **A crash lost up to five seconds of offline typing.** The window that made it is gone with the
   process, so nothing anywhere holds it.
2. **A relaunch stranded whatever was on disk.** Type on a train, close the laptop, land, open the
   app: unless somebody reopens _that document_, nothing offers it to the server, ever. Worse for a
   tree document, which no window ever subscribes to — a move or a trashing made offline (ADR 0046
   writes both there and queues neither) had no path back across a restart at all.
3. **A structural edit was not written down and had no carrier.** `OfflineContainers` mutated the
   tree document through `open()` and committed on it, which `LocalDocuments` never heard about: not
   logged, not counted as unsaved, and therefore skipped by `flush()` on a clean quit as well. The
   only thing that had ever put a tree document on the wire was the reconcile after a _subscribe_,
   and the only thing that subscribes is a reconnection — so a move made while the socket was open
   (which is what happens whenever an HTTP write could not be made for a reason other than the
   network being gone) sat in the copy converging with nobody.
4. **The size limit could evict a document.** Everything in the copy is keyed by a path and dropped
   least-recently-used, on the argument that an answer can be fetched again. A document holding an
   edit the server has never seen cannot.

And one that is not data loss but is the same mistake: **`export({ mode: "update", from })` never
returns zero bytes.** An update carrying no operations is twenty-two bytes of framing, so
`payload.length > 0` — which is how this peer asked "did anything change?" and "is the server missing
anything?" — was `true` for every export there has ever been. Every reconnect therefore sent one junk
update per subscription, each of which the platform writes to `crdt_update`, fans out to everybody
else watching, and settles: re-deriving that container's text projection and re-indexing it. A laptop
whose network flaps re-indexed its whole working set on the instance, repeatedly, for nothing. The
browser's own peer has had `beyond()` for this since it was written.

## Decision

**Three things, and they are the three halves of one sentence: an edit is written down when it
happens, is known to be unsent until the server says otherwise, and is not evictable.**

### A snapshot and a short log, which is what the server already does

`LocalDocuments` keeps `crdt:<kind>:<id>` as before and appends every applied update to
`crdt-log:<kind>:<id>:<seq>` as it goes. Loading is the snapshot followed by the log in order; a
snapshot folds the log in and deletes it. That is `CrdtService`'s design one layer down and for the
same reason: a snapshot per keystroke exports the whole document per keystroke, and the bytes being
logged are already in hand, so appending them costs nothing to produce.

The log holds **both** directions, which is not obvious and is load-bearing. Logging only local
updates would leave a local operation whose causal dependency was in an unsnapshotted remote one, and
Loro holds such an operation as _pending_ — where it is invisible to `oplogVersion` and therefore to
every version-vector comparison in the file. It would be on disk, absent from the document, and
reported as nothing to send. Logging everything means snapshot-plus-log reconstructs exactly what was
in memory, so no operation is ever pending because of us. The cost is roughly twice the write bytes
of what arrives, transiently, and linear in traffic either way.

A snapshot genuinely **drops** operations that are pending for a reason of their own (an out-of-order
arrival, which an ordered socket makes theoretical), so the log is not cleared while any are
outstanding — and whether they still are is read back from the snapshot rather than assumed, so the
log cannot be kept for ever either.

### A durable mark for work the server has not acknowledged

A document changed **here** — a window's update, a structural write, a snapshot restore's bytes — is
marked in `meta` under `crdt-unsent:<kind>:<id>`. The gateway reads that set on every welcome and
subscribes upstream to every document in it, before re-establishing the subscriptions the current
process happens to hold. The mark is cleared by the one event that proves it is not needed: a
reconcile whose export against the server's version vector is empty.

That is deliberately conservative in both directions. A document that has been sent stays marked
until a later reconcile confirms it, which costs one extra subscribe; and it is never cleared while
anything is pending, because a version vector cannot see those.

### A structural edit goes through the peer, and the peer has a carrier

`LocalDocuments.edit(containerId, kind, mutate)` is the door for a change made in this process. It
records the update, marks the document, schedules the snapshot, tells the projection, and hands the
bytes to a listener — which the gateway registers, subscribing upstream and sending the frame exactly
as it does for a window's update. `OfflineContainers`' three mutating paths use it.

### A document is not evicted

`LocalStore.enforce` skips `crdt:` and `crdt-log:` for the reason it already skips a plugin bundle:
they are not answers, and dropping the least recently used one is not a cost the person can absorb.
Turning the copy off entirely still takes them — `clear()` is not that loop — because that is
somebody explicitly asking.

The other end of the same rope: `forgetContainer` now drops a container's documents too. They are
stored under `crdt:<kind>:<id>` rather than under a URL, so no prefix in that function had ever
reached them, and with eviction no longer able to either, "left behind" would have meant for ever.

## Consequences

**What is now true.** An edit is on disk before it is forwarded, so the sentence in `gateway.ts` is
one the code keeps. A week of offline work is offered to the server by a process that has never seen
the window that made it. A move made on a train survives quitting the app, and a move made while the
socket is open goes out at once rather than waiting for a reconnection that may never come. A
reconnect with nothing to say sends nothing.

**What it costs.**

- **Two sqlite writes per applied update instead of none**, plus a delete at the next snapshot. Both
  are small, both are linear in what arrived, and neither is on a path a person waits on.
- **A copy in "recent" mode holds every document it has ever seen**, against a limit measured in
  gigabytes and a Loro snapshot measured in kilobytes. The `forgetContainer` change is what keeps
  that from being unbounded: what leaves the instance leaves here.
- **`apply` and `applyLocal` are two doors that must not be confused.** Remote bytes through
  `applyLocal` would mark a document nobody needs to send; local bytes through `apply` are the fault
  this ADR exists for. The names are the whole of the guard, and `convergence.test.ts` is what
  notices.

**How it is checked.** `test/convergence.test.ts` names each fault above as a case; the seeded walks
in `test/convergence-random.test.ts` are what found two of them, and each fix was verified by putting
the bug back and watching the walk go red. The walk's invariant is the one this ADR is about: a token
is _accepted_ once this process's document holds it, and no accepted token may be missing from any
peer at the end, however the run chose to interrupt things in between.

## Amended, 2026-09-08 — the container read path, offline

Running `test:offline` after all this found the same shape of fault one layer up, and this ADR is the
right place for it because it is the same sentence: **offline is not a mode, and a window must not be
able to tell.** ADR 0141 moved the shell's container reads onto a store of its own, filled by the
push — which comes from the server. In a browser that is the whole truth. In this app it was exactly
wrong, and in three ways:

- **A window asks once per connection, and the frame was dropped.** This process welcomes a window
  _itself_, immediately, so that its socket is useful with no server — and at that moment the socket
  to the server is still being dialled. `containersSince` went to `toUpstream`, which drops what it
  cannot send, and the shell waits for frames rather than asking twice. Every cold start was a race,
  and losing it meant a sidebar of four rows for the life of that window. It is now held per window
  and sent at the next welcome.
- **Two askers on one socket, at different watermarks.** This process asks from where its copy
  stands; a window's store is in memory and starts at nothing. The answers come back on the shared
  socket with nothing to say which question they answer, and each is relayed to every window — so a
  window at `since: 0` handed the app's feed answer reads its `complete: true` as "you hold
  everything this account can read", with a dozen rows in hand. One frame is sent now, from the
  **lowest** `since` anything here is waiting at: a lower watermark is answered with a superset, so
  one answer is a true answer to every question asked.
- **With no server there was no answer at all.** The rows are on this machine's disk — it is what
  `LocalOrigin` has answered container reads from since ADR 0135 — and nothing handed them to the
  window. A window reloaded on a train drew an empty tree beside a complete copy. The gateway now
  answers `containersSince` from the copy, in the same frames, carrying the copy's own watermark.

That answer is **provisional and does not close the question**: what this machine holds is not what
the account can read, so the request stays on the list for the server and is asked again at the next
welcome. Skipping that is a specific bug rather than an inefficiency — a container created on the
server while this app was between sockets is in neither the copy nor the delta the app would have
asked for, and the window would never have seen it.

Two smaller things fell out, both of them about a locally-built row not being a wire row:

- **`OfflineContainers` read its parent out of the response cache**, which is where `GET
/api/containers/:id` used to land. The shell does not fetch that any more, so for any container
  this machine did not itself create the cache is empty — and a container made offline took `""` for
  its `ownerId`. It reads the rows as well now.
- **One bad row cost two hundred.** A frame is validated whole, so a single row the protocol's schema
  refuses takes its whole batch down silently in the window. The rows this machine sends are checked
  one at a time against `containerSchema`, so such a fault costs the row it is about and says so in
  the log.
