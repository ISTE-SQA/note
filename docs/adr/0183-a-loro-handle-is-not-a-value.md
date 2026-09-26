# 0183 — A Loro handle is not a value, and the document cache is bounded

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0042](0042-the-peer-in-the-middle.md), [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md),
  [ADR 0182](0182-the-local-database-lives-on-a-sealed-disk.md) — which moved the database off the heap
  and left this behind

## Context

[ADR 0182](0182-the-local-database-lives-on-a-sealed-disk.md) took the local database out of memory
and made the desktop app's resident size flat in the size of the copy — as far as PGlite was
concerned. The app was still heavy, and the reason was named in that ADR's own consequences: the
peer's document cache.

`LocalDocuments.entries` is a `Map<string, Entry>` holding a live `LoroDoc`, filled by a private
`entry()` that rebuilds a document from its stored snapshot and the log behind it. Everything about
it was a cache except that **nothing was ever removed** — `forget()` fires when a container is
deleted, not when a window closes or a document goes cold. So it held every document the process had
ever touched, and two paths touch all of them: `backfill` applies a snapshot per container on the
first copy, and the projection opens every content document to read its text for the index.

Measured on this machine with `loro-crdt` as installed, resident bytes per document held:

| document                   | resident each | against its snapshot |
| -------------------------- | ------------- | -------------------- |
| empty                      | 7.6 KB        | —                    |
| 500 characters (a message) | 11.6 KB       | 9.3×                 |
| 5 KB of text (a note)      | 33 KB         | 3.3×                 |
| 30 KB of text              | 120 KB        | 2.1×                 |

The floor is what matters: **7.6 KB for a document with nothing in it.** Fifty thousand old chat
messages are most of a gigabyte before anybody has read one, which is exactly the complaint — memory
tracking the size of the instance rather than what is being read.

### What was actually in the way

Bounding the map is one line, and on its own it did **nothing**. A benchmark of 20,000 documents
through `LocalDocuments` with the cache capped still climbed to 1.1 GB, all of it in Node's
`external`, with the V8 heap flat at 12 MB.

**A Loro handle is not a value.** `doc.getText(name)`, `doc.oplogVersion()`,
`VersionVector.decode(…)`, `tree.getNodeByID(…)` and a node's `.data` each return a WebAssembly
object holding a reference into Rust. Letting one go out of scope frees nothing until a finalizer
runs, which may be never — and a text handle **pins the whole document it came from**, so
`doc.free()` on a document whose handle is still live returns nothing at all. Measured, 4,000
documents of 2 KB each opened, read and dropped one at a time:

| what was done with the handle    | resident after  |
| -------------------------------- | --------------- |
| `getText`, left to the collector | **+22 KB each** |
| `getText`, freed                 | +0.7 KB each    |
| `oplogVersion`, left             | +1 KB each      |

Three call sites read text as `documents.open(id, "content").getText("content").toString()`, one of
them on **every container of every projection pass**. That is where most of the gigabyte was going,
and it is why an eviction that frees a document could not help: the document was pinned from outside.

`ContainerTree` (ADR 0040) has the same problem an order of magnitude worse, because its constructor
walks every node: building one over a 3,000-node document a hundred times cost **423 MB** that never
came back, about 1.4 KB per node walked, and the desktop's `documentOf` builds one per tree document
on every structural write made offline.

## Decision

**Three things, and the first is useless without the second.**

**1. The cache evicts.** `residentDocuments = 256`, least-recently-used, kept by re-inserting an
entry into the `Map` on every use so that its own insertion order makes the first key the coldest —
O(1), no second structure. Eviction writes the snapshot, clears the save timer, drops the entry and
**frees the document**. Nothing is lost: the snapshot, the log behind it, the sequence number read
back off the log's keys, the unsent mark in meta and `pending` are all either in the store or derived
from it, so the entry rebuilds identically for one store read and one import. 256 is far above any
real working set — the windows that are open, plus one tree document per root — and is 8 MB of notes.

**A document whose snapshot could not be written stays resident.** While the log holds updates no
snapshot has folded in, `has()` answers from the snapshot and would say no for a container whose
words are sitting in the log — the projection would then index it as empty and the backup would skip
it. One entry over the cap until a later pass can write it is the cheaper mistake.

**2. Every handle is freed.** A `free(handle, use)` helper in `documents.ts` and a `release(handle)`
in `container-model`, and a `LocalDocuments.text(containerId)` that is now the way to read a
document's words — the three call sites that reached through `open` go through it. `ContainerTree`
releases every node it walks, gains a `free()` for the view handle itself and an `ensureRoot()` for
the one caller that wanted the root created rather than returned, and documents that `node()` and
`root()` hand out a handle the **caller** owns.

`release` is guarded (`handle?.free?.()`) because `@note/container-model` types Loro and deliberately
does not depend on it, so the shape of what it is handed belongs to the caller's build.

**3. `open()` is documented as a borrow.** It is good until the next call into `LocalDocuments`,
because that call may evict and free the document. One caller kept one across a call and now takes
the text out first.

Measured end to end through a real `LocalStore`, applying a snapshot per container and then reading
every container's text the way the projection does:

| documents of 2 KB | before      | after      |
| ----------------- | ----------- | ---------- |
| 20 000            | 603 MB      | **228 MB** |
| 60 000            | **1473 MB** | **262 MB** |

Before, the copy climbed 396 → 1203 MB as it went. After, 205 → 246 MB, and the second table row
costs 34 MB more than the first for three times the documents.

## Consequences

- **A full sweep of every document is slower**, and this is the trade. Reading all 60,000 documents'
  text took 0.9 s with everything resident and 7.4 s with the cache — 0.12 ms per container, which is
  one store read and one import. Nothing a person waits on does this; the projection and the backup
  do, once.
- **Freeing a handle is safe and does not affect the document**: handles are independent views, a
  second `getText` after freeing the first works, and a freed handle's writes are already in the
  document. Checked before any of this was written.
- **A handle held across a call into `LocalDocuments` is now a use-after-free**, which throws
  `null pointer passed to rust` rather than misbehaving quietly. There is a test that does exactly
  this and requires it to throw.
- **The server gets the `ContainerTree` fix too**, since the class is shared. It keeps a view beside
  the document rather than rebuilding one per write, so the win there is smaller — but `placements()`
  walked every node and leaked a handle per node on every call, and that was on the write path.
- **The browser is untouched**: `@note/container-model`'s `ContainerTree` is used only by the server
  and the desktop app. The sidebar's `ContainerTree.vue` is a different thing with the same name.
- **This does not reach an installed app until an installer is built and published** (ADR 0101).
