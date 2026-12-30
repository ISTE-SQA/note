# 0041 — The local copy holds only what the server answered, sealed at rest, and never holds the main process

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-09-23
- **Absorbs:** 0044, 0061, 0147, 0182, 0183, 0188, 0189, 0215
- **Related:** [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)

## Context

The desktop app keeps part of the instance on the machine, in an amount the user chooses: nothing,
the recent part up to a size, or everything. The purpose is not a trash can — a deletion on the server
is a deletion here — it is to keep working while a server is unreachable, to search what is here, and
to be able to seed a new server if the old one is not coming back ([0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)).

The tempting design is a second implementation of the platform: a local ACL, a local container
service, locally computed permissions. Two copies of the rules is two things to keep in step, and the
one that is wrong is the one the user is looking at.

The copy lives in the Electron main process, which is one event loop doing four jobs: the loopback
origin every window request goes through ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), the IPC the shell waits on, the sync
socket, and the copy itself. Reports of 5 GB resident, idle CPU and disk, fifteen-second launches and a
window that "lags horrendously" during a first copy all came from the copy's cost growing with the
size of the instance, or occupying that one thread.

## Decision

### 1. What the copy is

**The copy holds projections of answers the server gave, and never derived authority.** No local
ACL, no local container service, no locally computed permission. A row exists here because the server
sent it; permission is read off the row.

- Every successful `GET /api/…` through the origin is kept; one that fails **because the network did**
  is answered from the copy with `x-note-offline: 1` and `x-note-fetched-at`, so the shell can say what
  it is showing.
- **Never kept:** anything but a `GET`; `/api/auth/*` (a session is the one thing a copy must not
  outlive); anything at all when the setting is "nothing".
- **Kept even online:** a content-hashed plugin asset, and a blob's bytes, whose names cannot describe
  two different files ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)).
- A body over 64 MB (`storableBytes` in `origin.ts`) is streamed and not kept.
- The setting is `OfflinePolicy` in `store/store.ts`: `nothing`, `recent` (default 2 GB, evicted
  least-recently-used on a timer, since eviction is a sort over the whole table) or `all`. Plugin
  assets ([0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)) and CRDT documents are never evicted — a document may hold the only copy of
  an offline edit. Turning the copy off (`LocalStore.clear()`) takes everything, and empties `meta`:
  every watermark in it is a statement about contents that are now gone.
- **What the server stops answering for is forgotten in all three places at once** — the database row,
  the cached answers and the documents (`forgetContainer`, `store/forget.ts`, [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)).
- **No OS keyring means no copy.** The key is random, held in the session file under `safeStorage`;
  without one the app runs online-only and says so. An unencrypted copy would be a silent downgrade.
- **A copy belongs to an account**, under `local/accounts/<user id>/` ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)).

### 2. Two stores, one key

Each account's directory holds:

- **`store.sqlite` — the response cache**, through `node:sqlite`, because every other binding is a
  native module and the Windows build runs on Linux and cannot rebuild one. So it is sealed **per
  value** (`store/crypto.ts`, AES-256-GCM): bodies and content types sealed; key, size and timestamps
  in the clear, so eviction needs no key. It also holds the peer's CRDT snapshots and logs
  (`crdt:` / `crdt-log:`, [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)). What is left in it is keyed by URL: blob bytes, plugin
  assets, and answers whose URL is the whole question. Container reads are not — they are queries
  over rows ([0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- **`index.pgdata` — the database**: PGlite (Postgres in WebAssembly, so no ABI and no rebuild) on a
  filesystem that seals every block (§3). It holds `container`, `search_document` and the rest of the
  projection. Search runs the server's own SQL from `@note/search-sql` — the same
  `websearch_to_tsquery`, `ts_headline`, subtree CTE, trigram fallback and ranking ([0066](0066-a-search-matches-the-word-being-typed-and-ranks-the-name-first.md)),
  with the ACL filter injected by the server alone. `container`, `type`, `from` and `to` are all
  honoured offline; the palette says **"searching this machine"**, because what is here is less than
  what is on the server.
- **`outbox.sqlite`** — the only thing here that is not a copy of something the server has, with its
  own connection and durability ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)).

**Response-cache writes are grouped by turn of the event loop**: the first write of a turn opens a
transaction and `setImmediate` commits it, so a burst is one commit and a lone write is committed
before anything can observe it. The `Sealer` makes its `KeyObject` once and draws nonces a page at a
time. One connection per file: a second, opened during a turn's transaction, gets `database is locked`.

### 3. The sealed disk

`store/sealed-fs.ts` extends PGlite's `BaseFilesystem` and stores the datadir as ordinary files whose
contents are AES-256-GCM, one block per 8 KiB Postgres page:

```
header   64 bytes   magic | file id (16 random bytes) | sealed size | padding
block i             at 64 + i * 8228:  written 4 | nonce 12 | length 4 | ciphertext ≤ 8192 | tag 16
```

Resident memory is flat in the size of the copy (about 370 MB at 20 000 and at 100 000 containers);
a changed row is ~4 ms and a search single-digit milliseconds. Load-bearing details:

- **A fresh random nonce per block write**, stored with the block. Deriving it from file and index
  reuses it on every rewrite, which in GCM leaks plaintext XORs and the authentication subkey.
- **The file id and block index are the additional data**, so a block copied over another fails to
  open. The id, not the path, because Postgres recycles WAL segments by renaming them.
- **The length is stored with the block**, so a short last block still opens after the file grows.
- **A slot without the written marker reads as zeros** — `ftruncate` and Postgres make holes.
- **Modes are reported as `0700` / `0600`, whatever the disk says**, and `chmod` is ignored.
  Emscripten enforces permissions from the reported mode, and Windows (libuv) reports `0o666` with no
  execute bit, which made every existing datadir refuse `global/pg_control` with a PANIC.
- **Still in the clear:** the shape — file count, names, sizes, timestamps — as the directory is the
  database's addressing.

The silent failure modes are cryptographic, so each has a test that cannot pass by accident:
`sealed-fs.test.ts` writes the same block twice and requires different bytes, and runs a real Postgres
on the filesystem then greps every byte for the text that went in. Corruption is loud:
`data_checksums = on`, seeded by block number.

Settings: `shared_buffers = 32MB`, `work_mem = 4MB`, `maintenance_work_mem = 32MB`,
`max_connections = 8`. **PGlite has no checkpointer**, so `DatabaseEngine` checkpoints 30 s after a
write; otherwise the WAL grows for the life of the process and is replayed in full after an unclean
exit. Every projection upsert is conditional on `is distinct from`, so unchanged rows write nothing.

**A database that will not open is set aside, not deleted**, as `index.pgdata.unopened` (one
generation, removed when a database next opens), with the last forty lines of Postgres's stderr and the
datadir's shape in the warning. "Will not open" has meant a fault of ours, and the push writes rows
nowhere else. A schema change (`schemaVersion`) is still deleted, then rebuilt from the response cache
in slices that yield every 20 ms. **So a table or column that starts empty meaning "not known yet" is
not a schema change**: it goes in `additions` (`database-engine.ts`), run idempotently on every open —
`container_blob_listed`, the source dates. The push writes rows into the database and never into the
cache, so a bump would come back without them and never be sent them again.

**A new PostgreSQL major version moves the rows** (`store/engine-move.ts`). A datadir opens only with
the major version that wrote it, there is no `pg_upgrade` in WebAssembly, and the rows are never sent
again. So the app carries the previous engine beside the current one (`pglite-pg18`, an npm alias,
loaded only when a copy needs it), reads the old datadir with it and copies every table in pieces into
`index.pgdata.next`, builds the indexes, and swaps the two directories by renaming. The old one goes
once the new one has opened. An app killed at any point still has a whole copy and starts over; a move
that fails, for lack of disk say, leaves the copy in use through the old engine until the next launch.
It happens once per copy, on the first launch, and reads from the copy wait for it: 33 s and 1.3 GB of
memory at the peak for 20,000 containers of 250 words each (measured on the development box), most of
it the full-text index. An older app cannot open a moved copy: it sets it aside and starts empty.

### 4. The database has a thread

**`LocalDatabase` runs the engine (`DatabaseEngine`) on a `worker_threads` thread**
(`store/database.ts`, `database-worker.ts`); the app always asks for it (`thread: true` in `core.ts`),
the unit suites run it inline. Every call is a message; the key crosses as a `KeyObject`; errors keep
their Postgres fields (`database-wire.ts`). A thread and not a `utilityProcess`: it needs no Electron
API, so the Android app's Node runs it too, and the rest of the copy — synchronous, on hot paths —
stays on the main thread. Inline, the engine still yields a turn (`setImmediate`) before every
statement, because a PGlite query resolves an already-settled promise and would otherwise starve I/O.

- **Windows' `session-end` closes the copy** synchronously and blocks on `Atomics.wait` for up to 3 s
  until the thread says it has closed; Electron emits no `will-quit` there. On Linux and macOS,
  `powerMonitor`'s `shutdown` starts a real quit.
- **An open reads little.** The `shown_created_at`/`shown_updated_at` fill runs once, remembered in
  `meta`. The next open warms the blocks the last one read (`store/warm.ts`, eight files at a time,
  while PGlite compiles) — kept for being cheap, not for a measured win.
- **The open logs where its time went**: `unclean`, `readyMs`, `additionsMs`, files and blocks read,
  what the warm-up did; the launch logs each step with `sinceLaunchMs`.

### 5. The peer's documents are bounded, and a Loro handle is not a value

`LocalDocuments` (`sync/documents.ts`) keeps at most **`residentDocuments = 256`** live `LoroDoc`s,
least-recently-used by re-insertion into its `Map`. Eviction writes the snapshot and **frees** the
document; everything rebuilds from the store. A document whose snapshot could not be written stays
resident, one over the cap, rather than be indexed as empty.

**Every Loro handle is freed.** `getText`, `oplogVersion`, `VersionVector.decode`, tree nodes and
`.data` are WebAssembly objects that free nothing until a finalizer runs — maybe never — and a text
handle pins its whole document. So text is read through `LocalDocuments.text()` (the `free` helper),
`ContainerTree` releases every node it walks (`release` in `@note/container-model`) and has `free()`,
and `open()` is **a borrow**, good until the next call into `LocalDocuments`.

### What "Nothing" keeps

**"Nothing" keeps no answers for working offline**, but the rows and the search index the push fills
stay in the sealed database, because since [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md) the window is answered from them while
connected. They are swept for withdrawn shares like every other mode, and the settings say what stays
(security review 2026-12-14, M10).

## Consequences

- Memory tracks the working set, not the instance; the copy is bounded by the user's disk.
- **Nothing of record may live in the database or the response cache.** `fsync` is off and a crash
  loses the last turn's writes; that is a refetch for a cache and would be a loss for anything else.
- PGlite adds ~17 MB of WASM and data to the asar, twice while the previous engine is carried, and is
  single-connection. The previous one can go when no copy it wrote is left to open.
- The thread is one more isolate (~10–20 MB). A crash of it rejects every call, is logged, and is not
  restarted — the same state as a database that would not open.
- A full sweep of every document's text is slower (~0.12 ms a container) — the projection and the
  backup pay it, nobody waits on it.
- A handle held across a call into `LocalDocuments` throws `null pointer passed to rust`; a test
  requires it. The `ContainerTree` fix applies on the server too.
- Up to one extra datadir can sit beside the live one after a failed open.
- Not built: one first copy, not two. On an empty copy the push and the walk both page the whole
  readable set and write every row; the walk should take its rows from the push and fetch only what the
  push does not carry ([0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md)).
- Not built: vacuum — tables keep every dead row version. Recycled `pg_wal` segments (up to ~1 GB)
  stay on disk, since `max_wal_size` needs a checkpointer PGlite lacks.
- Main-process changes reach people only with a new installer ([0101](0101-installers-and-updates-come-from-the-instance.md)).

## History

- 2026-08-19 — A durable cache of responses, per-value sealed in `node:sqlite`; no local rules (was ADR 0041).
- 2026-08-19 — Offline search as an in-memory FTS5 index with no subtree filter (was ADR 0044).
- 2026-08-24 — The copy gains a PGlite database for search and structure, in memory, checkpointed as one sealed dump; the server's search SQL is shared (was ADR 0061).
- 2026-09-07 — Container reads leave the response cache and become queries ([0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- 2026-09-10 — Response-cache writes grouped per turn; one `KeyObject`; pooled nonces (was ADR 0147).
- 2026-09-16 — The database moves onto a block-sealing filesystem; no timed dump (was ADR 0182).
- 2026-09-16 — Document cache bounded at 256 and every Loro handle freed (was ADR 0183).
- 2026-09-16 — Yield per statement, conditional upserts, checkpoint after writes; a `utilityProcess` planned (was ADR 0188).
- 2026-09-16 — Fixed file modes; an unopenable database set aside, not deleted (was ADR 0189).
- 2026-09-23 — The engine moves to a `worker_threads` thread instead of a `utilityProcess`; clean close at Windows session end; one-time date fill; warm-up (was ADR 0215).
- 2026-12-15 — "Nothing" keeps the rows and search index, and is swept like the other modes (security review 2026-12-14, M10).
- 2026-12-30 — PostgreSQL 19 (PGlite 0.6); a copy written by 18 is moved on its first launch, with the old engine reading it.
