# 0110 — Every content document keeps its full history, so a growing value is never the unit of a repeated write

- **Status:** accepted
- **Date:** 2026-09-01
- **Revised:** 2026-09-02
- **Absorbs:** 0111
- **Related:** [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)

## Context

Every container's content is a Loro document; since `chat@1` ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)) there is no exception.
`crdt/service.ts` stores each one as an append-only `crdt_update` log plus periodic snapshots, and
serves a subscriber with `exportFrom` — a full snapshot when it has no version vector, otherwise
`export({ mode: "update", from })`.

Two questions decide what a document costs over its life: whether the snapshot keeps history, and
what a single write carries. The first was long assumed to be "no" (`Note.md` §3.2 promised that
"shallow snapshots keep history bounded"); nothing ever called `shallow-snapshot`, and on measurement
the answer is "yes, and it must". That makes the second question the one a design controls.

Measured with `loro-crdt` 1.14.1:

- **Adding is linear.** N × 2 KB added as map keys or appended text costs 2.0× the live state at every
  N from 50 to 400, plus ~18 bytes per operation: once as current state, once as the op that added it.
- **Rewriting is not.** One 2 KB key rewritten 400 times is 786 KB, 402× its live state, growing with
  the count rather than with the content.

## Decision

### 1. History stays

**Snapshots are `export({ mode: "snapshot" })`, which carries the whole oplog, and shallow snapshots
are declined.** Compaction (`snapshotAfterUpdates = 200`, `snapshotAfterMs = 30_000`) writes a fresh
snapshot and drops the `crdt_update` rows it subsumes: the **row count** is bounded, the history is not.

The reason is the offline peer. The desktop holds real Loro documents and accepts durable edits with no
server ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)). A shallow snapshot deletes the common ancestor such a replica merges
against, and without recording where every replica is there is no way to know which ancestor is still
somebody's. Against a replica that forked, went offline and came back after compaction:

| snapshot | replica     | pushing its offline edits                        | pulling what it missed         |
| -------- | ----------- | ------------------------------------------------ | ------------------------------ |
| full     | local edits | kept                                             | caught up                      |
| shallow  | no edits    | —                                                | **silently stale** (v0 of v60) |
| shallow  | local edits | throws, `dependencies of the import are missing` | **silently stale**             |

The only recovery is to discard the replica and adopt the snapshot — which throws away the offline
edits. The escapes are to record every replica's version, bound how long a replica may be away, or
lose its work; the first two are excluded by the requirement and nobody takes the third. And the prize
was small: on additive content a shallow snapshot takes 2× to 1×, nothing more.

### 2. A growing value must never be the unit of a repeated write

**This is the invariant the storage model rests on** (`CLAUDE.md` §3). With history kept, a rewrite is
the only unbounded term, so additive growth is linear **if and only if** nothing that is semantically
an addition is implemented as a rewrite.

A `LoroMap` key is a last-write-wins register: the op carries the **whole new value**, because a plain
value is opaque to Loro and it cannot know the new array shares its first twenty entries with the old
one. A value of size `k·S` written once per round costs `Σ k·S` — quadratic — where one key per item
costs `n·S`. A rail of 2 KB steps:

| rounds | one array value | one key per step |
| -----: | --------------: | ---------------: |
|      8 |           73 KB |            17 KB |
|     24 |          602 KB |            51 KB |
|     48 |         2355 KB |           102 KB |

The cost lands three times — the rows written, **the bytes broadcast to every open window on the path
a person is waiting on**, and the snapshot, which keeps it for good. There are exactly two knobs, and
one of them always applies:

- **shrink the value** — key the map by id, or make the growing part a real Loro container that diffs;
- **reduce the repeats** — write once when the gesture ends, not once per frame.

A value that is written repeatedly and does **not** grow is fine; `workflow-document.ts` says so about
its own nodes.

Where the rule is applied in the tree:

- **`chat@1`'s `steps`** ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)) is a map of its own, keyed `${nodeId}.${index}`, in
  `container-model/chat-document.ts`. A node's `content` is not split out, because it does not
  accumulate: `runtime.ts` writes it empty each round and once with the answer at the end.
- **`workflow-document.ts`** keys nodes and edges by id; **`table/model.ts`'s `setCellText`** diffs
  a cell's text rather than replacing it.
- **Excalidraw leaves the element under the pointer out of its 200 ms throttled writes** (`binding.ts`
  skips `appState.newElement`) and writes it whole on pointer-up; while it is being drawn it travels on
  presence ([0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md)). A freehand stroke accumulates points, so the throttle was writing 1, then
  2, then 3 … copies of one array: a 20-second stroke cost 1198 KB of updates against 33 KB.
  Splitting `points` out, the fix everywhere else, is wrong there — an element is one plain value so
  `reconcileElements` can pick one _whole_ element by `version`, and a separately merging points list
  would give a stroke that is half one peer's.

## Consequences

**A document's cost is legible:** `2 × (bytes ever added) + ~18 bytes per operation + (bytes ever
replaced)`. The third term is the one a design controls, and review is where an addition wearing a
rewrite's clothes gets caught — neither fault above looked like a rewrite at the call site.

**`exportFrom` keeps a latent trap and no guard.** It has no case for _your version predates what I
still have_, because with full snapshots that state cannot occur; across a truncated frontier it would
not throw but answer with a plausible small diff that leaves the replica silently stale. **Anyone who
reaches for `shallow-snapshot` adds the guard first:** `crdt_snapshot.version` already stores the
encoded `oplogVersion`, and a replica behind it gets a full snapshot rather than a diff.

**Excalidraw's tombstones are the same argument.** `scene.ts` declines a compaction pass that drops
them until a real drawing gets slow; tombstones are replaced content, the accepted term, and such a
pass would meet the table in §1.

**Reversible only by taking on the bookkeeping.** If per-replica versions were ever recorded on the
server — the desktop already learns the server's version on every reconnect,
`LocalDocuments.reconcile` — the impossibility dissolves and the question can be reopened on its
merits. It would still be worth a factor of two.

## History

- 2026-09-01 — `chat@1` made the transcript an ordinary Loro document and the rule was written down;
  shallow snapshots were expected to follow as owed work (was ADR 0110).
- 2026-09-02 — shallow snapshots declined on measurement: full history stays, and the rule becomes the
  storage invariant rather than an optimisation (was ADR 0111).
