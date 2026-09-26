# 0044 — Offline search is over what this machine has

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26; before that superseded by [ADR 0061](0061-the-local-copy-is-a-database.md) (2026-08-24) — the
  PGlite store has shipped, and the FTS5 index described below no longer exists
- **Date:** 2026-08-19
- **Follows:** [ADR 0041](0041-the-local-copy.md), [ADR 0042](0042-the-peer-in-the-middle.md)

## Context

The local copy answers a request it has seen before ([ADR 0041](0041-the-local-copy.md)). Search is
the one thing that does not fit: a query nobody has typed before has no cached answer, and typing a
new one is the entire point of a search box. Offline, `/api/search` was a 503 — which is honest, and
useless in exactly the situation where a person is trying to find something they know they have.

Two things make it harder than it looks:

1. The platform's search is Postgres `tsvector` with an ACL join (D6). None of that is on the machine,
   and building a second implementation of ranking and permissions would be building a second product.
2. **[ADR 0041](0041-the-local-copy.md) seals every value at rest**, and a full-text index over sealed
   text is not an index — the whole point of one is that the words are readable.

## Decision

**A local index, built in memory, over what this machine actually holds.**

- Built from two places: every container the copy has _seen_ — mostly from cached listings, not from
  fetching each one — and the text of the documents this peer is a peer of ([ADR 0042](0042-the-peer-in-the-middle.md)).
- SQLite FTS5, in a `:memory:` database, built on the first offline search and thrown away with the
  process. Writing it to disk in the clear would quietly undo the thing the person asked for when
  they chose to keep an encrypted copy; building it costs one pass over the store, on a path that is
  taken only when the network is not there.
- The answer has the platform's own shape, so the shell needs no second code path — but it carries
  `x-note-offline`, and the search UI says **"searching this machine"** where the results are. That
  matters more than it sounds: offline, "nothing found" means something different, and the reader has
  to be told which question was answered.

### What is deliberately not answered

`container` (a subtree filter) and the date range. Each needs structure this index does not have, and
answering them wrongly is worse than not offering them: a filter silently ignored makes the results
look like a smaller answer rather than a different question. `q`, `type`, `limit` and `offset` are
honoured; ranking is FTS5's `bm25`, negated so that a caller sorting by rank does not have to know
which search answered.

### The stated limit

A container the copy has seen but whose document this machine has never held is findable **by its
title and no further**. That is the difference between this and the server's index, and it is the
line the feature is named after: find it in what you have.

## Consequences

- Searching offline works, over the part of the instance that is here — which, with the copy set to
  "everything", is the whole of what this account can read.
- The first offline search after a launch pays for the index. Measured in the log, so a copy large
  enough to make that noticeable will say so rather than merely feel slow.
- A user query goes into FTS5's query language, which is full of characters people use in sentences.
  Every term is quoted and the last one gets a `*`: a stray `"` or a hyphen is a search rather than a
  syntax error, and prefix matching is what makes a search box feel alive as it is typed into.
- The index is not incremental. It is rebuilt when it is invalidated, which is cheap because it is
  memory and rare because it happens only offline.
