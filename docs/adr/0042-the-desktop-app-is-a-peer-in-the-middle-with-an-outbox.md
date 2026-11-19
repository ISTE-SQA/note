# 0042 — The desktop app is a peer in the middle: an offline edit is written down, and a call that cannot be made waits in an outbox

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-09-08
- **Absorbs:** 0043, 0046, 0143
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0107](0107-the-platform-has-a-declared-surface-and-two-backends.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0138](0138-container-operations-are-frames-on-the-socket.md), [0003](0003-the-containment-tree-is-a-movable-tree.md)

## Context

The local copy ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)) is the read path. Editing while disconnected is a different problem:
an edit is not a response, it is an operation on a CRDT document, and that document has to exist
somewhere that outlives the window. Forwarding the socket byte for byte is right for presence and
notifications and wrong for `sync`: an edit made offline goes nowhere and dies with the tab, a
`subscribe` with no server never gets its `subscribed`, and a reconnect has to replay something that
can be replayed twice or lost.

Some things a person does offline are not document edits at all: making, renaming, moving or trashing
a container, and pressing **Send** on a mail or a chat message. The draft is safe ([0025](0025-an-unsent-message-is-a-container.md));
the send is a call to a plugin's service, which is the one thing that reaches somebody else's server.
"That failed" is the wrong answer to somebody who wrote a reply and meant it.

The first build of all this claimed durability the code did not have. A seeded random walk over three
peers and every way of interrupting them found an edit held only in memory for up to five seconds,
work stranded on disk after a relaunch, structural edits nobody carried, and documents evictable by
the size limit — each somebody losing something with nothing failing anywhere.

## Decision

### 1. The main process terminates `/api/ws` and is a Loro peer of its own

Renderer, app, server: three peers in a chain (`packages/desktop/src/sync/gateway.ts`). Only with a
local copy; without one the socket is forwarded ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)).

- A `subscribe` is answered from the document this process holds — with or without a network — with
  the same `snapshot` frame and `subscribed` the server would send.
- **An update from a window is applied and persisted here first, then forwarded.** A crash between the
  two loses nothing.
- Upstream, the app keeps its own socket and subscriptions, and stays subscribed after a window stops
  looking: the peer that has to be current is this one.
- **Reconnecting is one version-vector exchange, not a replay queue.** Whether anything changed is
  `beyond()` (`sync/documents.ts`), never an export's length: an `update` export with no operations is
  still 22 bytes, and sending those made the server re-index every subscribed container.
- **Permission is `edit`, optimistically.** The ACL is the server's and there is nobody to ask; the
  server's refusal, when the update arrives, is what the shell surfaces.
- The app has **its own persistent `clientId`**, since the peer it names outlives every window.
- Non-`sync` frames are forwarded when there is a server and dropped when there is not — except
  `agent` frames, which are instructions somebody wrote: held for the server, at most 50, oldest
  dropped first. The gateway refuses a window's socket request frames ([0138](0138-container-operations-are-frames-on-the-socket.md)); a window's container
  calls go through the origin and the outbox, and the origin and the courier send them to the server on
  the gateway's own socket. A window's `containersSince` is not forwarded; the app asks for the copy
  itself ([0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).

### 2. An edit is written down when it happens, known to be unsent, and not evictable

- **Snapshot plus log, in both directions.** `LocalDocuments` keeps `crdt:<kind>:<id>` and appends
  every applied update to `crdt-log:<kind>:<id>:<seq>`; a snapshot folds the log in and deletes it —
  `CrdtService`'s design one layer down. Remote updates are logged too: otherwise a local operation
  depending on an unsnapshotted remote one would load as Loro _pending_, invisible to `oplogVersion`,
  on disk and reported as nothing to send. The log is not cleared while operations are pending.
- **`crdt-unsent:<kind>:<id>` in `meta`** marks a document changed here (a window's update, a
  structural write, a restore's bytes). On every welcome the gateway subscribes upstream to every
  marked document first. The mark is cleared only by a reconcile whose export against the server's
  version is empty.
- **Two doors that must not be confused:** `applyLocal` for bytes made here (marks), `apply` for bytes
  from the server (does not). A change made in this process goes through
  `LocalDocuments.edit(containerId, kind, mutate)`, which logs, marks, snapshots, tells the projection
  and hands the bytes to the gateway to send at once.
- **Documents are not evicted** by the size limit ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)); `forgetContainer` drops a
  container's documents when the container leaves, and turning the copy off still clears them.

### 3. Structure with no server

The four structural routes are tried against the network first — a reachable server always decides —
and answered locally only when there was nothing to try (`store/containers.ts`):

- **Create:** an id is generated ([0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md) lets a caller choose one), the node is placed in the
  tree document, a row is written into the copy, and the **call** — `POST /api/containers` with the id
  in it — is queued. A 409 on replay counts as done.
- **Rename:** queued as `PATCH`, copy updated.
- **Move and delete:** written to the tree document ([0003](0003-the-containment-tree-is-a-movable-tree.md)) and **not queued**; the server's
  mirror writes the columns from it on reconnect. Queueing as well would be one change made twice by
  two mechanisms that can disagree.
- The tree document to write in is the one holding the parent's node. The locally built DTO has
  `permission: "admin"` and `ownerId` read from the parent's row.

Which routes are `outbox` is declared per route in `store/offline.ts` ([0107](0107-the-platform-has-a-declared-surface-and-two-backends.md)); the saved
workspace patch (`viewGroupUpdate`) is one, and a file's safe/unsafe flag (`blobUpdate`) another: the
row is changed in the copy, every listing naming the bytes with it, and the `PATCH` is queued. The two
destructive trash routes are never `outbox`.

### 4. An unsendable call waits, and goes exactly once

- **Which plugin actions may wait is the plugin's declaration**, `backend.deferrable` in its manifest.
  The rule: doing it an hour later is the same act and nobody is waiting on its result — nothing that
  reads, nothing whose result the caller branches on, nothing carrying a credential.
  `server/test/manifests.test.ts` pins the list: `mail.send`, `mail.sendInvitation`,
  `rocketchat.send`, `rocketchat.react`, `rocketchat.edit`. Creating a room is not on it: the caller
  navigates to the id it returns.
- The queue is reached **only after a forward was attempted and failed** for network reasons; the
  answer is **202** with `x-note-offline`, and the shell says "waiting to send". The proxy reads the
  body of a plugin RPC only then.
- `store/outbox.ts` is its own sealed `node:sqlite` database: a queue of calls, not intents. The
  **courier** (`sync/courier.ts`) drains it in the main process on a timer and at start-up, with no
  window open. **Order is kept per container** and the drain stops at the first item that cannot
  leave. No network is a wait, however long; a 5xx is tried again; a 4xx stops and is shown, draft
  untouched.
- **Exactly once:** each item carries an `Idempotency-Key` made when it was queued and reused on every
  attempt, and the platform memoises `POST /api/plugins/:id/rpc` answers per (user, key). It is a memo,
  not a lock — an outbox is serial, so two concurrent calls with one key do not arise.

## Consequences

- Reading, editing, creating, renaming, moving and trashing work offline; a week of offline work is
  offered to the server by a process that never saw the window that made it, and a reconnect with
  nothing to say sends nothing.
- The app speaks the sync protocol rather than carrying it, so a protocol change is a change in three
  places. The shared schemas in `@note/protocol` keep that honest, and the test double parses with them.
- Two small writes per applied update; a copy in "recent" mode holds every document it has seen.
- The desktop peer never publishes presence, so a user is invisible to the cursor list while the
  window is closed.
- A create the server later refuses becomes a failed outbox item, with the container still in the
  tree document and the copy — visible and recoverable.
- A queued mail carries the `Date` it went out, not when it was written; the settings section says so.
- The history a reconnect merges against must stay on the server: no shallow snapshots ([0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).
- `test/convergence.test.ts` names each fault above as a case; `test/convergence-random.test.ts` is the
  seeded walk, and its invariant — an accepted token is missing from no peer at the end — is this
  record's claim.

## History

- 2026-08-19 — The main process terminates the socket and is a Loro peer (was ADR 0042).
- 2026-08-19 — Plugin sends queue in an outbox, drained by a courier, exactly once by `Idempotency-Key` (was ADR 0043).
- 2026-08-19 — Create, rename, move and delete answered locally; the outbox generalised to calls (was ADR 0046).
- 2026-08-31 — `rocketchat.react` and `rocketchat.edit` became deferrable; reactions had been excluded.
- 2026-09-08 — Durability made true: snapshot plus log, unsent marks, `edit()` carrier, no eviction of documents, no empty exports (was ADR 0143).
- 2026-09-08 — A window's `containersSince` held and answered from the copy (0143's amendment); since dropped, the app asks for itself (see [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- 2026-09-29 — An offline update applies its configuration here too; undelivered writes are laid over the server's rows in the copy and in forwarded frames; the courier drains on every welcome.
- 2026-10-09 — The outbox carries files: an upload's `PUT` is answered from the copy and queued with a stored body, and a call naming a waiting file goes after it ([0227](0227-a-file-is-taken-by-the-machine-it-was-chosen-on.md)).
- 2026-10-10 — "Mark safe" works offline: `blobUpdate` became `outbox`, changed in the copy and queued, instead of "This needs the server".
- 2026-11-19 — The origin and the courier send container operations to the server on the gateway's socket rather than as `fetch` (ADR 0138).
