# ADR 0061 — The local copy is a database, not a cache of answers

- **Status:** superseded by [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-24
- **Amended by:** [ADR 0066](0066-the-word-you-are-still-typing.md) — the offline index gave up
  prefix matching here so the two would agree; both have it now
- **Amended by:** [ADR 0135](0135-a-container-read-is-a-query.md) (2026-09-07) — the database built
  here for search becomes the read surface as well, which is what this ADR argued for and stopped
  short of doing. The `container` table gains the nine columns a DTO has and the projection stops
  being a thing only search reads.
- **Supersedes:** [ADR 0044](0044-offline-search-is-over-what-you-have.md)
- **Amends:** [ADR 0041](0041-the-local-copy.md) — the encryption decision, and the shape of the store
- **Follows:** [ADR 0042](0042-the-peer-in-the-middle.md), [ADR 0045](0045-a-copy-you-can-live-on.md)

## Context

[ADR 0041](0041-the-local-copy.md) chose a sealed cache of responses, and one paragraph in it decided
almost everything else:

> Every other binding is a native module, and a native module in an Electron app must be rebuilt per
> ABI _and per platform_ — which the Windows build cannot do, because it runs on Linux. **That rules
> out SQLCipher, so encryption is per value rather than per file.**

Per-value encryption was not the preferred design. It was what remained after native modules were
ruled out, and it drew the line 0041 states plainly: sealed bodies and titles, but paths, sizes and
timestamps in the clear, "because eviction and the size limit have to be answerable without a key".

[ADR 0044](0044-offline-search-is-over-what-you-have.md) then inherited the consequence. An FTS index
over sealed text is not an index, so the index could not be written down at all: SQLite FTS5 in a
`:memory:` database, built on the first offline search of every launch and thrown away with the
process. And `container` — the subtree filter — was deliberately left unanswered, because the store
had no structure to answer it with. That decision is now directly in the way: the container search
panel (ADR 0059) is _entirely_ a subtree question, and offline it would return matches from the whole
instance while appearing to answer a narrower one.

Search and offline are both first-class for the desktop app. An index that dies with the process and
cannot be scoped is neither.

**The constraint no longer holds.** PGlite is Postgres compiled to WebAssembly. There is no ABI, no
`node-gyp` and no per-platform rebuild, so the Windows-built-on-Linux problem that ruled out SQLCipher
does not arise. The decision 0041 was forced into can be reopened on its merits.

Three facts, verified against `@electric-sql/pglite` 0.5.7 rather than assumed:

- The server's text search configuration is `simple` (`packages/server/src/db/schema.ts`), a **built-in**
  Postgres configuration. `tsvector`, `websearch_to_tsquery`, `ts_headline`, `ts_rank` and recursive
  CTEs are core. Offline ranking can be identical rather than approximate.
- `dumpDataDir(): Promise<File | Blob>` and `loadDataDir?: Blob | File` exist, so a whole database can
  be handed out and taken back as bytes.
- `fs?: Filesystem` and an exported `BaseFilesystem` exist, so a custom filesystem is a supported
  extension point rather than a hack.

## Options

### Where the data lives

**Keep the response cache and swap FTS5 for PGlite.** Cheapest, and it fixes ranking without fixing
anything else: the store still holds URLs and bodies, so the subtree filter still has no structure to
walk and `?after=` still misses unless that exact page was fetched online.

**Project the responses into tables.** Chosen. The same harvest pass writes `container` and
`search_document` rows instead of an opaque map, and every question 0044 declined becomes a `where`
clause.

The objection 0041 raised against this was:

> Two copies of the rules is two things to keep in step, and the one that is wrong is the one the user
> is looking at.

That is an argument about **rules** — an ACL, a container service, permission resolution — and it
remains true. It was never an argument about **shape**. A table of what the server said implements no
rules and can disagree with nothing, because it holds only answers this user was already allowed to
receive.

### How it is persisted

**In the clear, with content columns sealed as today.** The indexed column must be readable — that is
0044's whole point — so this puts the full text of every document this machine holds on the disk
unencrypted. It is exactly the downgrade 0041 refused, arrived at from a different direction.

**A block-sealing `Filesystem`.** True SQLCipher equivalence, and reachable now that `BaseFilesystem`
is an extension point. It is also the most security-sensitive code that would exist in this repository,
and its failure mode is silent. The right endpoint if the copy outgrows memory; the wrong place to start.

**`memoryfs`, persisted as a sealed dump.** Chosen. Run in memory; on quit and on a timer,
`dumpDataDir()` → `Sealer.seal()` → one file. On launch, read it, `loadDataDir`, and the index is alive
before the first keystroke.

## Decision

**The local copy is a PGlite database, held in memory, checkpointed to disk as a single sealed dump.**

- The existing key and `Sealer` are reused unchanged (`packages/desktop/src/store/crypto.ts`), so this
  introduces **no new cryptographic design**. "No keyring means no copy" is unchanged.
- The seal now covers the whole database, so paths, sizes and timestamps — in the clear under 0041
  because eviction needed them — are sealed too. Eviction runs against the loaded database, so the
  reason for the exception has gone. **This is a strengthening of 0041's promise, not a relaxation.**
- The search SQL is extracted so the server and the desktop share one source: the same
  `websearch_to_tsquery`, the same `ts_headline`, the same subtree CTE, the same ranking. The ACL
  filter is injected by the server alone — offline there is one user and nothing to filter.
- `container`, `type`, `from` and `to` are all honoured offline. `x-note-offline` and "searching this
  machine" stay: what is _here_ is still less than what is on the server, and that is the honest part
  of 0044 which this does not change.

**The rule that keeps this from becoming a second platform: the local database holds projections of
answers the server gave, and never derived authority.** No local ACL, no local container service, no
locally computed permission. A row exists here because the server sent it.

## Consequences

**What this makes easy.** A search index that is alive at launch instead of rebuilt on first use.
Offline search that answers the same questions as the online one, with the same ranking, from one
implementation. Paging that works: `?after=`/`?limit=` becomes a query over rows already held rather
than a lookup of a URL somebody happened to fetch. And a strictly better secret: nothing legible at
rest, not even which containers this account looked at.

**What it costs.**

- **~17 MB of assets** in the asar — 10 MB `pglite.wasm`, 6.3 MB `pglite.data`, 0.4 MB `initdb.wasm`.
  Against Electron's own footprint this is small, but it is not nothing and it needs handling in
  `electron-builder`.
- **PGlite is single-connection.** Every main-process query serialises. Irrelevant for one user with
  no ACL join, and it does rule out reusing the server's multi-round over-fetch machinery, which
  exists only because the ACL filter removes rows.
- **`drizzle-orm/pglite` returns a different row shape** from `postgres-js`. The shared SQL layer
  absorbs it; nothing above it should know.
- **A checkpoint is not continuous durability.** A crash loses the delta since the last one. For a
  cache — which 0041 correctly insists this is — that is a rebuild, not a loss. It would not be
  acceptable for anything of record, and nothing of record may move in here on the strength of it.
- **The whole database is in memory while the app runs.** True of the FTS5 index today; it is now true
  of the containers as well, which is what puts a ceiling on the "everything" setting and is the thing
  that would eventually force the block-sealing filesystem.

**What would have to change to reverse it.** The response cache and FTS5 are one commit apart from
this and share the harvest. Reverting means reinstating 0044's stated limits, including the subtree
filter that ADR 0059's panel depends on — so the panel's offline refusal would have to come back with it.
