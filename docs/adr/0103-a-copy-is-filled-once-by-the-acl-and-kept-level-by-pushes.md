# 0103 — A copy is filled once from what the reader may read, and every later change is pushed to it

- **Status:** accepted
- **Date:** 2026-08-30
- **Revised:** 2026-09-17
- **Absorbs:** 0124, 0125, 0134, 0136, 0137, 0139, 0140, 0148, 0158, 0169, 0195
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md), [0138](0138-container-operations-are-frames-on-the-socket.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)

## Context

The desktop app keeps a copy of what its account can read ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)), and since
[0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md) it answers reads from that copy. So the copy has to be **complete** — every row, every
listing, every document and file the setting promises — and **current**, without costing the server a
pass over the instance every time somebody opens a laptop.

The first design was a walk that asked, per container, the same URLs a client would. It did nothing at
first, then fetched every CRDT snapshot on every launch (99.3% of them empty documents on the
development instance), then relied on a nightly census to notice deletions, then paged the instance's
clock to start a copy — about 1,273 pages to deliver twenty pages of rows. Each step was measured and
replaced. What stands is below: one clock, a feed that says what changed and what was destroyed, a
first copy scoped by the ACL rather than by the clock, and a socket that pushes every row, file listing
and revoke the moment it happens.

The requirement that shaped it, in the words it was given: "there should never be a O(n) after the
initial sync".

## Decision

### 1. The copy copies this instance, and never grows it

**What the copy fetches is answered out of the platform's own database and object store.** Per
container: its row, its §5 text projection ([0036](0036-a-containers-text-is-its-plugins-answer.md)), its blob listing and bytes, its CRDT
snapshot; plus the plugin registry. **Never** `mirror`, `refresh` or a plugin's `search`: a MediaWiki
site or a RocketChat room is copied exactly as far as it has been mirrored and one message no further.
Copying an instance onto a laptop and growing the instance are different operations, and a setting
about disk space that quietly pulled somebody's wiki into Note would break the pull rule of
[0035](0035-what-the-agent-may-do-and-where-it-is-asked.md). The text projection is the one plugin call on the list and is defined not to fetch.
`packages/desktop/test/backfill.test.ts` fails if the walk ever asks a path matching
`mirror|refresh|fetchAll`. **A new endpoint worth copying, or worth not copying, is a change here.**

A snapshot is applied into `LocalDocuments` ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)), not kept as a response
(`warm(path, { keep: false })`). `GET /api/containers/:id/crdt` is `requireUserOrService` with
`requireActor(…, "view")`, because the walk carries the window's user bearer; it gives a user nothing
the sync socket does not already. A refused snapshot is said out loud once per pass — "the server will
not give this copy its documents; containers will open empty offline".

### 2. One clock

**One sequence, `note_change_seq`, feeds `crdt_update.seq`, `container.rev` and
`container_removal.rev`.** One number orders every change to a container or a document, so a reader
remembers one number and asks one question.

- **`rev` is set by a trigger** (`container_rev`, in the hand-written tail of `drizzle/0000_init.sql`,
  because drizzle-kit models neither a trigger nor a sequence's ownership). More than thirty places
  write `container`; one forgetting to bump would make a copy silently miss that row. The trigger also
  sets `updated_at`, so no writer can leave a fresh row looking settled (§3).
- **Not a timestamp.** Two transactions can commit in an order their clocks disagree about; a
  watermark that is a time skips whatever lands inside its resolution. `updated_at` is for people.

### 3. The change feed

`GET /api/containers/changes?since=<n>` (`containers/changes.ts`) answers with the **whole `Container`
DTO** of every row past the watermark — `permission` from `AclService.resolveMany`, out of the walk that
filtered it — the documents that moved, the ids `removed`, the next watermark and `complete`.

- **The watermark is the highest value actually scanned**; if any side is cut short by `limit`, it
  stops at the lowest frontier. `complete: false` means ask again. It pages at 500; a month offline
  costs one request per 500 changes.
- **Filtering happens after the scan and does not hold the watermark back**, or an account that can
  read nothing of a busy region would be stuck behind it for ever.
- **The watermark never passes a writer still in flight.** A sequence has gaps, and `rev = 100` can
  commit after 101; a reader storing 101 would never see 100, and for a removal that is permanent.
  `nextval` holds a lock on `note_change_seq` until its transaction ends, so `pg_locks` names every open
  transaction holding a number and `pg_stat_activity.xact_start` says when it began. The sequence is
  uncached and every row's time is `clock_timestamp()` taken with its number, so a committed row
  written before the oldest such start is below everything in flight: the ceiling is the highest such
  row, kept monotonic per process (`ChangeFeed.horizon`). A compacted document's snapshot is a side too,
  its `through_seq` standing for the updates it folded. A holder whose start cannot be seen (another
  database role without `pg_read_all_stats`, a prepared transaction) holds the feed at its last answer.
  The pool ends a session idle in a transaction for ten minutes, so a leak cannot hold it for ever.
  `CHANGE_SETTLE_SECONDS` (60; 2 in development, 0 in tests) is kept only as the lag every position
  keeps behind now, which bus-gap recovery and the service catch-up rely on. An answer that stops
  short of now is complete, not truncated.
- **`ChangeFeed.now()`** is the lowest settled ceiling over the three sides, from committed maxima and
  never the sequence's `last_value`. **A fully settled side answers `Infinity`**, floored by the highest
  number that exists: a quiet `crdt_update` once dragged every watermark 190,000 revisions back, and
  every reconnect re-sent the whole workspace.
- **`since=0` is not a first copy.** The scan is over the instance's clock; a reader holding nothing
  pages through everybody's churn to reach its own. That is §5's job.
- **The feed is never answered from the copy.** A held answer to "what changed since N" is a different
  question, and its URL is stable exactly when nothing is changing.

### 4. Destruction is written down

**`container_removal (rev, container_id, created_at)`** is written by a trigger on every hard delete
of a container, inside the deleting transaction, and returned as `removed`. A trigger because there
is more than one delete: a purge, the projection removing a section whose heading went or a code block
whose fence did, and the cascade that takes every link to a deleted container. When only the purge
wrote it, the others were never announced, and a page's deleted headings stayed in every sidebar. The copy is _told_ about a
deletion instead of deducing it. Soft deletes ([0123](0123-the-trash-is-a-week-long-and-then-the-row-is-gone.md)) are ordinary updates and ride the feed.
**The copy forgets every half together** — the row in the database, the answers in the response cache
and its documents (`forgetContainer`, `store/forget.ts`) — or it keeps a searchable row that opens nothing,
or a body nothing finds.

- **Kept for ever.** Most containers are written once and kept, a tombstone is ~64 bytes, and a
  retention window would bring back "a copy offline longer than N must take a census" — the thing
  removed. Anyone who prunes it must first give the feed a way to say "your watermark predates what I
  can tell you".
- **`removed` is not ACL-filtered**, and cannot be: there is no row left to check. Every account learns
  the opaque ids of containers destroyed anywhere — no title, type, parent or owner. A reader acts on
  the ids it holds. Scoping by owner would reopen the hole for anything that was shared.

### 5. A first copy is asked of the ACL

**`GET /api/containers/all` — everything this account can read, keyset-paged by id.** The seeds are
what the guard answers yes for — containers owned by the reader and containers granted to them at any
depth — and the set is those plus everything beneath them. **The same rule as `filterReadable`, run
the other way; if the two disagree, this one is wrong**, and the tests feed every id back through the
guard.

- Ids are uuid7, so id order is roughly creation order and a parent usually precedes its child. Nothing
  depends on it: the local model has no foreign key.
- **The watermark is read before the page, and the reader keeps its first page's.** Changes during the
  copy are re-delivered by the feed afterwards, as idempotent upserts, rather than skipped.
- Trashed containers are left out; a restore bumps `rev`, so it arrives on the feed.
- Each page is **filtered through `resolveMany`** as the ACL stands now, so a grant revoked mid-copy
  stops rows immediately rather than being defaulted to `view`. The cursor is taken from the page as
  read, so a short page is a page, not the end.
- Every page carries `total`, the unfiltered size of the readable set ([0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md) draws it).
- The page cap is 1,000 and callers ask for it: the set costs the same whatever the page.

### 6. A read costs what the reader can see

For anything that resolves or enumerates what an account may read (`readableIds`, `resolveMany`,
`filterReadable`):

- **Descend from the seeds, one query per level over an explicit array of ids.** A recursive CTE seeded
  with everything an account owns is estimated 250 times too large (712,789 against 2,677), and the
  planner then merge-joins over a full scan of `container` — a cost that grows with other people's
  data. With the frontier a real array each level is costed on what it is: index lookups up to a
  frontier of a few hundred.
- **No cost knob fixes it.** `random_page_cost` keeps the bad plan; disabling join types poisons the
  outer query (92 ms → 1,112 ms). The problem is cardinality.
- **Dedupe the seeds** — a document inside a folder you own is both a seed and a descendant. Without it
  paging a set of 27 by two returned 2.
- **Descend through trashed rows, return only live ones**, or deleting a folder drops its subtree.
- **Slice the page in the application** from the sorted set; `id = any(<whole set>) … limit n` hashes
  the set for every page.
- **`resolveMany` is a level-at-a-time ascent** that carries who is riding on each ancestor, and stops
  an origin at `admin`. `filterReadable` is the same walk keeping fewer answers.
- **The readable set is derived once per copy** and held per reader — five minutes, at most a million
  ids, least-recently-used, never evicting the running copy's own. A page without a cursor always
  derives afresh. `forgetCopySets` drops every held set on `aclChanged`. Measured on 1,065,376
  containers: the same account's page cost the same as at 65,376; a 100,000-container copy fell from
  20.71 s to 0.64 s. The query runs under `SET LOCAL jit = off` (147 ms of 245 ms was the JIT).

### 7. Containers are pushed, not asked for

**One frame out per connection, batches of rows back, and every later change in the same shape**
(`ws/containers.ts`):

- client → `sync/containersSince { since, blobs? }`;
- server → `sync/containers { rows, removed, documents, watermark, complete, total?, unreadable?, live? }`.

**Which source answers is the server's decision:** `since: 0` is the ACL-scoped scan (§5), anything
else the feed (§3). A receiver has one code path and never needs to know why a row arrived.

- **The top of the tree first.** A first copy sends every root and one page of each root's children
  (`pushTop`: 50 roots, 500 children each) as a prefix with `complete: false` and watermark `0`, then
  the scan. In id order a folder made after the mail was mirrored would otherwise land at row 9,966 of
  10,057. Best-effort; a few dozen rows are sent twice.
- **One page ahead and no further.** The next page is read while the current one is sent; two would
  hold a second scan's rows for a client that may be about to stop acknowledging.
- **Paced by acknowledgement** (`ws/pacing.ts`, shared with the file push). After each frame of 200
  rows the push sends a WebSocket ping and waits for the pong, which the peer returns only once it has
  read everything before it. **Do not go back to `bufferedAmount`**: it counts what Node has queued,
  and the kernel's send buffer swallows megabytes first. Measured on a 100 KB/s link, a 64 KiB ceiling
  never waited once and a live frame queued 35.4 s behind the copy; with the ping, 2.2 s. It is not a
  two-lane queue: live frames are sent synchronously, so only bytes already in flight can delay one.
- **Per reader, not per subscriber.** `permission` is the reader's, so the push groups by user — one
  ACL resolution per account — and two people are sent two rows.
- **Every instance.** The local change arrives through `ContainerService.onChange`; another instance's
  through the Redis bus as `SyncHub.onContainerChanged`, which is exactly the remote half because the
  bus never delivers to its publisher. An unknown change kind from a newer instance is ignored.
- **Catch-ups have a budget per account**: a token bucket, 20 at once and 30 a minute, shared across
  the account's sockets. Past it a catch-up is **delayed, not refused**; no client can answer a
  refusal except by asking again.
- A server too old for the frame answers `bad_frame` and keeps the socket open; the desktop then fills
  over HTTP (§12).

### 8. The row arrives before the nudge

The `containerChanged` nudge stays, because `onChanged` is a published plugin contract and its word —
created, moved, restored — is what a row does not carry. **The row is sent first and the nudge
behind it, never concurrently**, on both the local path (`http/app.ts`) and the bus path. Both frames go
down one socket and `applyPushed` is synchronous, so **when an `onChanged` listener runs, the change is
already in the window.** Sent side by side, the cheaper nudge won by 2–4 ms and a plugin re-read the
state being replaced (a RocketChat unread badge that stayed up). A failed push does not swallow the
nudge. `container-push.integration.test.ts` asserts `["row", "nudge"]`.

### 9. Files ride the same socket

A peer keeping a copy sends `blobs: true` and receives, interleaved with the rows:

```
server → sync/blobs       { items: [{ containerId, blobs: [...] }] }   — every listing, empty ones too
client → sync/blobFetch   { items: [{ blobId, containerId }] }         — up to 8 at a time
server → binary frame     { type: "blob", blobId, containerId, contentType, last }
server → sync/blobMissing { blobId, containerId }
```

- **Listings are pushed; bytes are asked for.** A blob is content-addressed and shared; only the
  receiver knows which it already holds.
- **Binary, 256 KiB frames, nothing written until `last`.** No resume and no partial file: the unit is
  a file, and above 64 MiB neither end keeps one.
- **Every welcome sweeps `container_blob`** for listed files with no bytes, since the wanted queue dies
  with the process.
- **Attaching or dereferencing a file bumps the container's `rev`**, so a listing change is a change
  the feed and the push report. The modification time moves with it.
- Everything goes through `filterReadable` and `openContent`, the same guard as
  `GET /api/blobs/:id/content`: a blob is reachable only through a container that references it.
- **The bytes are fetched only under "Everything"** (and when background work is allowed). A bounded
  "What you have opened" copy would evict what somebody looked at for files nobody has. A browser never
  sets `blobs`.

### 10. What a row does not say still reaches the copy

The server re-sends a row only when its `rev` moves, so a fact that changes without moving it is a
fact the copy keeps stale:

- **`setSafety` touches every container that references the blob**, in its transaction, and announces
  them. The copy also takes a `GET` or `PATCH /api/blobs/:id` answer into every listing naming it.
- **The copy records which listings it was given** (`container_blob_listed`); with no mark,
  `containerBlobs` falls through instead of answering `[]`. The table is added idempotently on open:
  a schema-version bump would discard pushed rows that nothing re-fetches.
- **A grant change touches the granted container only** (`replaceGrants` when the set changed,
  `removeGrantsFor`). A level is the strongest grant on the chain, so one row is enough to detect the
  move. When a pushed row's level differs from the held one, `store/permission-refresh.ts` re-reads the
  held subtree through `GET /api/containers/batch`. Touching the subtree would re-send a shared home
  directory to every reader.

### 11. A revoked container is pushed as unreadable

A withdrawn share or a move out of a shared folder destroys nothing: no tombstone, no `rev` moves for
the reader who lost it. Without this, a copy kept a revoked folder readable and searchable offline
indefinitely.

- **On `moved` and `aclChanged`**, `ContainerPush.announce` sends each connected reader whose
  `containers.get` now fails a live frame with the id in `unreadable`. The id goes to readers who may
  never have held it — who held it is no longer knowable — on the reasoning `removed` rests on. It is
  a wider disclosure than `removed` (a move is ordinary), bounded to an id with no row.
- **Every announce is marked `live`** and keeps `watermark: 0, complete: true` for installed apps that
  read them unconditionally. `pushedPosition` (`store/watermarks.ts`) takes no position from a live
  frame; only the `complete` that answers the connection's own `containersSince` marks levels listed.
- **The copy withdraws**: `PermissionRefresh.withdraw` reads the held subtree first, forgets the id,
  then asks the batched read about everything beneath it; what the answer leaves out is forgotten.
  **Only a successful answer forgets anything**, and a body without an `items` array is no answer.
- **Every welcome runs an access sweep** (`store/access-sweep.ts`) in every mode that keeps rows, at
  most every five minutes: the share reconcile (`Backfill.reconcileSharesNow`, which forgets a
  withdrawn share's subtree through `Projection.descendants` and walks nothing), then every held row
  this account does not own, verified in batches of `CONTENTS_LIMIT`. A sweep that could not reach the
  server does not count.
- **A browser forgets an unreadable id** exactly as it forgets a destroyed one, taking descendants and
  closing panes.

### 12. The desktop's two lines, and the walk

**The push keeps its own watermark, `push.watermark`**, and reads the walk's `backfill.watermark` only
as a floor (`pushSince`), and only while it has no mark of its own (2026-12-14). The push's catch-up
is how the windows hear what changed while the socket was down, and the walk tells them nothing. A walk
that ran over HTTP before the socket came back had moved the floor past those changes, so an open
mail folder kept a mail bold that had been read in the browser. The walk's line means "every container up to here is here _in full_" —
row, projection, listing, bytes. Sharing one line once let the push advance it past bodies it never
fetched, and offline search then missed containers on a copy that said it was complete. Each is
written per batch, after the rows, so a dropped connection costs a repeat rather than a gap.

**The walk (`store/backfill.ts`) fills what the push does not carry** — text projections, and bodies
for a server too old to push files — under "Everything", at each launch and then at most every six
hours. It pages `/api/containers/all` once per copy, reads the feed thereafter, and falls back to a
descent from roots and shares against a server with no `/all`. **Its reads go on the app's socket**
since 2026-11-19 ([0138](0138-container-operations-are-frames-on-the-socket.md)), under the socket's
one answer window, so a dozen batched reads in flight cannot put more than 256 KiB ahead of a live
frame; files' bytes are still fetched. It spends the budget the server states — in `x-ratelimit-*`,
or in the socket answer's `rate`, handed back as the same headers — (capped at 500 a second), down to a reserve of a tenth of the limit (at least
20), and obeys `429`; the first copy's own concurrency is in [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md). It carries the window's
bearer, so it shares the window's budget: **`API_READ_RATE_LIMIT` (30,000 a minute by default) is the
operator's knob**. `walkVersion` (now 4) invalidates watermarks written by a walk whose copies cannot
be trusted.

### The sweep is never dropped

A welcome inside the sweep's five-minute interval is swept when the interval ends — one timer, stopped
with the copy — rather than not at all, and the sweep runs in every offline mode, "Nothing" included
(security review 2026-12-14, M10). A withdrawal whose follow-up read is not answered is asked again, from 5 s doubling to
5 min, until it is answered or the copy closes (L34).

## Consequences

- **A quiet pass costs three requests** — the registry, the feed and the share list — against tens
  of thousands of requests and minutes of server CPU before. Every pass after the first is O(Δ); the
  first copy is the only O(n) left, and it is O(what the reader can read).
- A deletion to the trash is pushed at once, as a row with `deletedAt`; a purge reaches a copy as a
  tombstone in its next catch-up. A catch-up is at most a settle window behind.
- `container.rev` and its index are on every row; the trigger costs one `nextval` per container write.
- Uploading, attaching or marking a file safe changes the container's modification time. Changing a
  share changes the shared container's.
- Every connected reader learns the ids of containers moved or re-granted out of their reach.
- A reconnect costs one request per hundred foreign-owned rows, at most every five minutes.
- A catch-up the settle window cut short is finished once the window has passed
  (`followUpOnTheTail`, [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- **Not fixed: `containerText` offline** is the text the server last composed; composing it locally
  would mean a plugin's `toText`. Nothing in the shell reads it offline.
- **Not fixed: a level not held in full** can claim children after its last child went.
- Server halves reach every client on deploy; desktop halves only with an installer
  ([0101](0101-installers-and-updates-come-from-the-instance.md)). Every field added here is optional, and a client of an older server is unchanged.

## History

- 2026-08-30 — The "Everything" walk is built; it copies the instance and never pulls from upstream.
- 2026-09-01 — The snapshot route admits a user bearer; snapshots go into the peer only; the walk watermark is versioned.
- 2026-09-06 — One sequence and a trigger-set `rev`; the change feed; the copy forgets deletions (was ADR 0124).
- 2026-09-06 — Tombstones kept for ever, a paged feed and a settle window replace the nightly census; shares compared per pass (was ADR 0125).
- 2026-09-07 — The feed carries whole container rows with the reader's permission (was ADR 0134).
- 2026-09-07 — A first copy is `/api/containers/all`, scoped by the ACL (was ADR 0136).
- 2026-09-07 — Containers are pushed over the socket, paced by ping/pong; the push keeps its own watermark; settled sides answer `Infinity` (was ADR 0137).
- 2026-09-08 — The push crosses instances on the bus (was ADR 0137).
- 2026-09-08 — ACL reads descend by explicit frontier; the readable set is held once per copy (was ADR 0139).
- 2026-09-08 — Files ride the same socket; attaching bumps `rev` (was ADR 0140).
- 2026-09-08 — A first copy reads one page ahead of the one being sent (was ADR 0141).
- 2026-09-10 — The row is sent before the nudge (was ADR 0148).
- 2026-09-13 — Safety flags, empty listings, listing marks and level changes reach the copy (was ADR 0158).
- 2026-09-15 — A first copy sends the top of every tree first; the desktop-window half was withdrawn the same day (was ADR 0169).
- 2026-09-17 — Revokes are pushed as `unreadable`; live frames marked; access sweep at every welcome; catch-ups budgeted per account (was ADR 0195).
- 2026-10-02 — Tombstones are written by a trigger on every hard delete, not by `purgeSubtree` alone.
- 2026-11-19 — The walk reads on the app's socket (ADR 0138); the budget it spends comes in the answer's `rate`.
- 2026-12-14 — The feed's rows carry `sourceCreatedAt`/`sourceUpdatedAt` (they were `null`, overwriting the true dates on every catch-up); the settled ceiling is the highest settled revision below the oldest young one, never a number an in-flight transaction holds; documents are read from snapshots' `through_seq` as well as the update log, in clock order, so compaction no longer erases them from the feed.
- 2026-12-14 — Every wire `Container` carries an optional `rev`, and readers (the browser cache, the desktop copy) keep the higher of two. The settle window measures from the row's write time (`clock_timestamp()`, migration 0014), not its transaction's start; a revision held uncommitted longer than the window still escapes, and the real fix would be a per-row xid against the reader's snapshot. Blob changes are announced per transaction, after its commit. A trash or restore announces its collateral (links from outside the subtree, rows with their own grant; at most 500) and a re-homing restore emits `restored` after `moved`. The projection announces order-only changes as `updated`, for levels whose order changed. A destroyed container's cascaded notifications are announced as removed. A Redis bus gap closes user sockets with 4005 (reason: milliseconds lost) so each catches up; plugin services are not closed. `TreeService.rebuild` stays unannounced. On the desktop: walk pages are relayed to windows while the socket is down, the access sweep also runs after a walk pass when offline, and ids a batch re-read drops are relayed as `unreadable`.
- 2026-12-14 — The settled ceiling is drawn below the oldest writer still in flight (`pg_locks` on `note_change_seq`), not by age; a holder whose start cannot be seen holds the feed. The tail follow-up repeats (at most ten windows) until the connection reaches where the feed stood when it asked. On the desktop, a share gained or lost while the socket is down reaches the windows (`readChanged: "shares"`, and what it forgot as `unreadable`); the access sweep also runs when HTTP answers and the socket has been down a minute; offline search titles follow the rev-guarded container row, from a harvest and from a push.
- 2026-12-15 — A throttled sweep is deferred, every mode is swept, and a failed withdrawal read is retried (security review 2026-12-14).
