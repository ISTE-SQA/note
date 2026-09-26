# 0111 — An offline peer's ancestor is not ours to delete

- **Status:** superseded by [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-02
- **Decides:** the shallow-snapshot question [0110](0110-a-transcript-is-a-document-like-the-others.md) left
  open, in the opposite direction to the one it expected
- **Corrects:** `Note.md` §3.2, which promises a bound that was never implemented and is now declined
- **Follows:** [0042](0042-the-peer-in-the-middle.md) (the desktop is a peer),
  [0043](0043-an-unsendable-message-waits.md) (offline work is durable)

## Context

`Note.md` §3.2 has always said:

> A compaction job rewrites snapshots and drops superseded updates; **shallow snapshots keep history
> bounded** (full history is _not_ a product feature).

Nothing in the tree has ever called `export({ mode: "shallow-snapshot" })`. `crdt/service.ts` writes
`{ mode: "snapshot" }`, which carries the complete oplog, and compaction moves history from the
`crdt_update` rows into the snapshot blob rather than dropping it. So the stated bound has never once
been in force, and ADR 0110 recorded adopting it as owed work "worth more than either change above".

That estimate was made before anyone measured either half of it. Both halves have now been measured
and both came out the other way.

## The question that settles it

**If unbounded offline work is a requirement, and we will not record the state of every replica, is a
shallow snapshot possible at all?**

No. A shallow snapshot deletes exactly what a merge needs — the common ancestor — and without knowing
where each replica is, there is no way to know which ancestor is still somebody's.

Measured against a replica that forked, went offline, and returned after the server compacted:

| snapshot | replica         | pushing its offline edits                        | pulling what it missed         |
| -------- | --------------- | ------------------------------------------------ | ------------------------------ |
| full     | no local edits  | —                                                | caught up                      |
| full     | **local edits** | kept                                             | caught up                      |
| shallow  | no local edits  | —                                                | **silently stale** (v0 of v60) |
| shallow  | **local edits** | throws, `dependencies of the import are missing` | **silently stale**             |

The asymmetry is worse than a clean failure. The push throws; the pull does not. `export({ mode:
"update", from })` across a truncated frontier returns a plausible small diff, the replica imports it
without complaint, and goes on showing a document sixty versions old. `CrdtService.exportFrom` would
hand that straight to a subscriber: it falls back to a full snapshot when there is no version vector
and when one will not parse, and has no case for _your version predates what I still have_, because
until a shallow snapshot exists that state cannot occur.

The only recovery is to discard the replica and adopt the snapshot into a fresh document — which works
(295 bytes, reads correctly) and is exactly the thing that throws away the offline edits.

**This is not an implementation gap.** `packages/desktop/src/sync/documents.ts` makes the app a real
Loro peer (ADR 0042), holding documents and accepting durable edits with no server. The escapes are:
record every replica's version, bound how long a replica may be away, or lose its work. The first two
are excluded by the requirement and the third is not a trade anybody would take.

## And what it would have bought

Little, because the growth that matters is already linear. Measured with `loro-crdt` 1.14.1:

| N × 2 KB **added** | new map keys | appended text |
| -----------------: | -----------: | ------------: |
|                 50 |        2.02× |         2.01× |
|                100 |        2.01× |         2.00× |
|                200 |        2.01× |         2.00× |
|                400 |        2.01× |         2.00× |

A flat ratio at every size, plus a per-operation overhead that is constant to three digits — 17.2
bytes at a thousand ops and 17.8 at eight thousand. **Adding costs what was added, twice, plus about
eighteen bytes**: once as current state and once as the op that added it.

That second copy is the entire prize. A shallow snapshot takes 2× to 1× on additive content — a factor
of two, in exchange for every row of the table above.

Rewriting is the other shape, and it is the one that is unbounded: one 2 KB key rewritten 400 times is
786 KB, or 402× its live state, growing with the count rather than with the content.

## Decision

**History stays. Snapshots remain `{ mode: "snapshot" }`, and shallow snapshots are declined.**

### What `Note.md` §3.2 has to become

Two edits, and the second is ADR 0110's rather than this one's — collected here because they are in the
same section and a session working in a worktree cannot reach the file, which lives outside the
repository.

**Delete the last bullet entirely.** There is no exception any more:

> ~~**One exception, written down:** the agent's `chat` containers (§8.1) store their messages in SQL
> rather than in a Loro doc. …~~

**And replace the persistence bullet**, whose sentence is wrong in both directions:

> **Persistence:** an append-only `crdt_update` table (container_id, seq, peer, payload) plus a
> periodic **snapshot** row. Load = latest snapshot + subsequent updates. A compaction job folds the
> updates into a fresh snapshot and drops the rows it subsumes — the row count is bounded, the history
> is not. Snapshots carry full history **on purpose** (ADR 0111): the desktop is a real peer with
> durable offline edits, and a snapshot that truncated history would delete the common ancestor those
> edits merge against. What is bounded instead is what a _write_ costs: a growing value is never the
> unit of a repeated write (ADR 0110), which is what keeps additive growth linear.

**What replaces the bound is the rule**, and this is the part worth carrying: since a rewrite is now
the only unbounded term, ADR 0110's _a growing value must never be the unit of a repeated write_ stops
being an optimisation and becomes the invariant the storage model rests on. Additive growth is linear
**if and only if** nothing that is semantically an addition is implemented as a rewrite.

Both faults ADR 0110 fixed were exactly that, and neither looked like a rewrite at the call site:

- adding a step to a turn's rail, written as a whole-array set — 602 KB where 51 KB was owed;
- adding a point to a stroke, written as a whole-element set — 1198 KB where 33 KB was owed.

So the audit that matters is not of the snapshot format. It is for additions wearing a rewrite's
clothes, and the place to catch one is review, which is why the rule is in `CLAUDE.md` §3.

## Consequences

**`exportFrom` keeps a latent trap and no guard.** Nothing reaches it today, because nothing writes a
truncated snapshot. Anyone who reaches for `shallow-snapshot` again must add the guard **first** —
store each snapshot's frontier (the `crdt_snapshot.version` column already holds an encoded
`oplogVersion`) and fall back to a full snapshot for any replica behind it. A silent-staleness bug is
not something to discover from a support report.

**A document's cost is now legible**, which it was not before: `2 × (bytes ever added) + ~18 bytes per
operation + (bytes ever replaced)`. The third term is the one a design controls.

**The excalidraw tombstone note is the same argument.** `scene.ts` says a compaction pass dropping
tombstones "is not worth writing before a real drawing gets slow" — tombstones are replaced content,
they fall under the accepted term, and a pass that dropped them would face this ADR's table.

**This is reversible only by taking on the bookkeeping.** If per-replica versions are ever recorded —
which the desktop already half does, `LocalDocuments.serverHas` is the same fact from the other end —
the impossibility above dissolves and the question can be reopened on its merits. It would still be
worth a factor of two.
