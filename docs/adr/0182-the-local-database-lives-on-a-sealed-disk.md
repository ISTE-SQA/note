# 0182 — The local database lives on a sealed disk

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0041](0041-the-local-copy.md), [ADR 0044](0044-offline-search-is-over-what-you-have.md),
  [ADR 0061](0061-the-local-index.md), [ADR 0135](0135-a-copy-route-nothing-fills.md),
  [ADR 0137](0137-the-push-keeps-its-own-line.md), [ADR 0163](0163-storage-is-counted-by-triggers.md)

## Context

The desktop app was reported as taking "absurd amounts of memory, in particular after startup (up to
5G)", with "rather absurd disk usage as well as CPU usage" while idle with no window open. The
renderer was ruled out from the developer tools before the report was made, and that turned out to be
right: everything below is the main process.

[ADR 0061](0061-the-local-index.md) put the copy's projection in PGlite — Postgres compiled to
WebAssembly — and held **the whole database in memory**, checkpointed to disk every thirty seconds as
one gzipped, sealed file. That shape was chosen because the store seals _values_ (ADR 0041), and a
database is not a value: sealing per row makes a full-text index unwritable, which is the trap
[ADR 0044](0044-offline-search-is-over-what-you-have.md) had already fallen into. A single sealed file
was the only shape that fit, and 0061's own comment named the alternative and declined it — a
filesystem that seals blocks as it writes them is "the most security-sensitive code that would exist
in this repository and its failure mode is silent".

Measured on this machine, with the repo's own schema and pglite 0.5.7:

| copy size          | datadir | resident                              | one changed row, then a checkpoint                          |
| ------------------ | ------- | ------------------------------------- | ----------------------------------------------------------- |
| empty              | —       | ~650 MB (477 MB of WASM heap)         | —                                                           |
| 2 000 containers   | 42 MB   | ~550 MB                               | —                                                           |
| 20 000 containers  | 118 MB  | 660–780 MB, **1.25 GB while dumping** | **941 ms, 13.2 MB written, +140 MB RSS that never returns** |
| 100 000 containers | 415 MB  | all of it, in the heap                | ~5 s, ~45 MB, every thirty seconds                          |

Three separate costs, and every one of them grows with the size of the copy rather than with what the
person is looking at:

- **Memory tracks the instance.** The datadir lives in the WebAssembly heap. Somebody with thousands
  of old mails and chat messages pays for all of them at every launch, forever, whether or not
  anything reads them.
- **A checkpoint rewrites everything.** One row arriving over the socket dirties the database, and
  thirty seconds later the entire datadir is dumped, gzipped, sealed and written. That is the idle CPU
  and the idle disk in the report — and on a busy instance it is dirty most of the time.
- **There is a wall at two gigabytes.** PGlite's heap maxes at 32768 pages. A copy that grows past it
  does not degrade; it stops opening.

The startup spike has its own cause: the dump is read, unsealed, copied into a `Uint8Array`, wrapped
in a `Blob` and gunzipped into the heap — four full copies of the database before the first query.

PGlite's own `NodeFS` fixes all of it (356 MB flat at 100 000 containers, 0.5 s to open, 4 ms for a
changed row) and writes the titles and body text of every container to disk **in plain text**, which
is the one thing that was never on offer: D3 says the server can read your data, it does not say a
stolen laptop can.

## Decision

**A filesystem of ours, under PGlite, that seals every block it writes.** `packages/desktop/src/store/
sealed-fs.ts` extends PGlite's documented `BaseFilesystem` extension point and stores a Postgres
datadir as ordinary files whose contents are AES-256-GCM. The database is a directory,
`index.pgdata`, beside the response cache; there is no checkpoint and no timer.

```
header   64 bytes   magic | file id (16 random bytes) | sealed size | padding
block i             at 64 + i * 8228:  written 4 | nonce 12 | length 4 | ciphertext ≤ 8192 | tag 16
```

Postgres reads and writes 8 KiB pages at page-aligned offsets, so one block is one page: a page read
is one `pread` and one GCM open, about four microseconds against a disk read measured in tens.
Measured end to end through `LocalDatabase`, which is the claim that matters — resident memory is now
**flat in the size of the copy**:

| copy size          | on disk | resident, on a launch that opens it | a changed row | a search |
| ------------------ | ------: | ----------------------------------: | ------------: | -------: |
| 20 000 containers  |  124 MB |                              366 MB |          4 ms |     8 ms |
| 100 000 containers |  455 MB |                              371 MB |          4 ms |     9 ms |

Five times the database, five megabytes more memory. The old shape spent 415 MB of heap on the second
row of that table before answering a single query, and 940 ms of CPU every thirty seconds to keep it.

Four details are load-bearing, and each is defending against something specific:

- **A fresh random nonce per block write, stored with the block.** The tempting alternative — derive
  the nonce from the file and the block index, so a random read can recompute it without storing
  anything — reuses it on every rewrite of that block. GCM punishes that by leaking the XOR of the two
  plaintexts _and_ the authentication subkey, which makes forgery possible.
- **The file id and the block index are the additional data.** Both are covered by the tag, so a block
  copied over another block fails to open rather than returning a valid page of the wrong data. The
  id rather than the path, because Postgres renames files it means to keep — a WAL segment is
  recycled by renaming it.
- **The length is stored with the block.** The last block of a file is short, and it must still open
  after the file has grown past it, which it cannot if its length is recomputed from a size that has
  since changed.
- **A slot that does not carry the written marker has never been written**, and reads as zeros. Files
  here have holes: `ftruncate` extends one, and Postgres writes a page beyond the end of a segment.

**What is still in the clear** is the shape: how many files, their names, their sizes, their
timestamps. That is the same line ADR 0041 draws for the response cache, where a path is in the clear
too, and it is drawn here because the directory _is_ the database's addressing.

**Existing copies are moved, not discarded.** `index.pglite` cannot simply be dropped: since
[ADR 0137](0137-the-push-keeps-its-own-line.md) the push writes rows straight into this database and
nothing re-fetches them, so throwing it away silently loses everything the socket delivered. The first
launch after the upgrade loads the old dump onto the sealing filesystem through PGlite's own
`loadDataDir`, and deletes it only after the result has opened and answered.

Two settings come with the move, because on `memoryfs` they meant nothing and now they are the budget:
`shared_buffers = 32MB` (against PGlite's 128 MB default — 295 MB resident instead of 428 MB at 20 000
containers, with search still in single-digit milliseconds, because the working set of a search is the
index and not the table) and `max_connections = 8`, since there is exactly one connection.

## Why the silent failure mode was acceptable after all

0061 was right that this code fails silently, and wrong about how much of it does. The claim splits:

**The corruption half is loud.** PGlite's datadir has `data_checksums = on`, and Postgres seeds each
page's checksum with its own block number, so a valid-but-wrong page is caught even before GCM's tag
and the block index in the additional data are considered. `fsync` is already off in PGlite, so no
durability guarantee is being made that a filesystem could break.

**The cryptographic half is genuinely silent**, and it is two things: a reused nonce, and a gap in
what is sealed. Both produce a working application with a readable disk. So both get a test that
cannot pass by accident:

- `sealed-fs.test.ts` writes **the same block twice with identical plaintext and requires the bytes on
  disk to differ**. Made deterministic by hand, that test fails and the other nine pass — which is
  exactly the property that makes it worth having.
- The last test runs **a real Postgres on this filesystem** — `initdb`, a table, an index, 200 rows, a
  shutdown, a fresh process reading the same directory — and then greps every byte of the datadir for
  the text that went in. Made a no-op cipher by hand, four tests fail.

The rest is arithmetic, and it is covered by a model: a few hundred random writes, reads and
truncations against a plain buffer holding what the file should contain.

## Consequences

- **Memory is a function of the working set, not of the copy.** The 2 GiB ceiling is gone; a copy is
  now bounded by the disk the user has.
- **The thirty-second checkpoint is gone**, with its timer, its dirty flag and its write amplification.
  Durability is Postgres's own WAL, written as it goes.
- **A crash still costs the last writes**, exactly as before and for the same reason: `fsync` is off,
  and this database is a cache. Nothing of record may live here.
- **The one-file backup the checkpoint accidentally was is gone.** Nothing depended on it — `Snapshots`
  writes the copy out properly, from the store and the documents (ADR 0120).
- **A `LocalDatabase` is constructed with the copy's directory** rather than a file path. The two
  names inside it are its own business.
- **This does not reach an installed app until an installer is built and published** (ADR 0101), and
  the first launch of that installer is the one that does the migration.
