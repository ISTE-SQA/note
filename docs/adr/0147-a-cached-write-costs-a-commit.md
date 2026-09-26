# 0147 — A cached write costs a commit

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-10
- **Follows:** [ADR 0041](0041-the-local-copy.md),
  [ADR 0145](0145-a-first-copy-is-a-pipeline.md),
  [ADR 0146](0146-a-batched-read-batches-its-lookups.md)

## Context

With the server side batched (ADR 0146) the copy's own process became the largest single cost: half
the wall clock of a first copy was spent inside `node:sqlite`, which is **synchronous**, so that time
is not merely spent, it is the app not doing anything else.

A V8 CPU profile of one copy of 10,111 containers — rather than a guess about where it went — put the
time in three places, none of them the encryption or the database engine:

- **A commit per statement.** `LocalStore.put` ran each insert on its own, so every one of the ~30,700
  writes a first copy makes was its own WAL transaction.
- **The key, re-derived 60,000 times.** `createCipheriv` takes raw bytes and turns them into a
  `KeyObject` on every call; `getKeyObjectSlots` and `createCipherBase` together were about 15% of the
  process's own time.
- **A syscall's ceremony per 12-byte nonce.** `randomFillSync` was 3.8%, above the encryption it is
  for.

## Decision

**Writes are grouped by turn of the event loop.** The first write of a turn opens a transaction and
schedules its commit with `setImmediate`, so a burst of responses arriving together is one commit and
a single write on an idle app is still committed before anything else can observe it. Reads go
through the same connection and see the transaction's own writes, so no caller has to know.

**The key becomes a `KeyObject` once**, in the `Sealer`'s constructor, and **nonces are drawn a page
at a time** from the same generator — the same bytes, fetched in bulk, never reused and never
persisted.

Prepared statements are kept rather than re-prepared, which is small and free.

## Consequences

Measured end to end, the same copy of 10,111 containers, on the same box:

|                   | 30,703 writes | the whole copy |
| ----------------- | ------------- | -------------- |
| before            | 4244ms        | 8.2s           |
| grouped by turn   | 1549ms        | 6.2s           |
| and a `KeyObject` | 710ms         | 5.7s           |
| and pooled nonces | 584ms         | 5.5s           |

**A crash loses a turn's writes rather than a statement's.** That is the trade `synchronous = normal`
already makes here and for the same reason: these are cached responses, and the worst of losing one is
fetching it again. The **outbox** — the only thing on this machine holding work that is not a copy of
something the server has — is a different database with its own connection and its own durability, and
none of this touches it.

**One connection per copy, which was already the design.** A second connection to the same file,
opened while a turn's transaction is open, is refused with `database is locked`. Nothing in the
product opens one; the single place in the repo that does is a test simulating somebody else's key,
which now waits a turn first.
