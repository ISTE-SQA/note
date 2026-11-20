# 0232 — The bus is a hint, and the log is the truth

- **Status:** accepted
- **Date:** 2026-11-15
- **Revised:** 2026-11-20
- **Related:** [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), [0111](0111-an-offline-peers-ancestor-is-not-ours-to-delete.md)

## Context

Each server instance holds a resident Loro replica of every open document. The replicas stay in
step through the Redis pub/sub bus (`ws/bus.ts`), and each instance persists what it accepts to the
`crdt_update` log. Nothing ever tested what happens when one of those links fails while people are
editing.

The chaos harness (2026-11-15; in the companion repository of the ICSA 2027 paper,
`note-companion`, `chaos/`) was built to test exactly that. It runs two real instances,
real Postgres and Redis behind Toxiproxy, and headless tabs that follow the shell's sync rules. Its
first full run found six faults (the companion's `chaos/README.md` lists them). The four below share
one root cause: the code treated the bus and the replica as authoritative, but neither is. The other
two were a second subscriber handed a document's entry while it was still loading, with an empty
snapshot (`CrdtService.entry`), and compaction and `catchUp` repairing a replica from the log without
telling its subscribers (decision 3).

1. **Compaction deleted rows it did not hold.** `writeSnapshot` exported the replica and then
   deleted every update up to the replica's `throughSeq`. That number is the last row _this
   instance_ wrote or loaded. Another instance's rows below it could be missing from the replica if
   their bus message was lost. Those rows were deleted with nothing holding them: 66 edits lost in
   `bus-down` and 112 in `redis-restart`. Older snapshots were deleted by watermark too, so two
   instances compacting the same document could each delete the other's snapshot.
2. **The bus delivers at most once, and nothing noticed.** A message published while an instance's
   Redis link was down never reached it. That instance then served a stale replica to every new
   subscriber until it was restarted. Loro held every later update as pending, because the missing
   ones never arrived.
3. **A subscriber could fall between the relay and the import.** A relayed update goes to the
   instance's sockets as soon as it arrives, but it is imported only once the document's lock is
   free. During that gap, a new subscriber's export did not include the update yet, and the relay
   had gone out before the socket was registered. Under a slow database (`db-slow`), every tab on
   that instance kept 108 updates pending.
4. **A rejected update was never re-sent.** The client advances `sent` as soon as it sends, so the
   next flush does not include ops the server refused. A failure before `applyUpdate` was answered
   with nothing at all. A failure after it left the ops in the replica, whose version vector then
   told the client's reconcile that nothing was missing (`db-down`).

## Decision

The update log, together with the snapshots that fold it, is the only authority. The bus and the
replicas are caches of it, and every path that could have missed something goes back to the log.

1. **A snapshot holds everything it deletes.** Compaction runs in one transaction, under a
   per-document advisory lock. It first imports every remaining update row, and every snapshot its
   replica does not cover, into the replica. Then it exports. Then it deletes exactly the rows and
   snapshots it read. Loading reads every snapshot and every remaining row, not only the rows above
   the watermark, so a row committed out of `seq` order is still loaded.
2. **A bus gap is followed by a resync.** When either Redis connection comes back, the instance
   resyncs, and it announces `bus.gap` so that every other instance resyncs too.
   `CrdtService.resync` re-reads the log for each resident document, and `SyncHub` relays whatever
   that added to the document's subscribers. If any document fails to resync, the whole pass is
   retried, starting after 1 s and doubling to 30 s. The fault that cut the bus may also have cut the
   database.
3. **Every import from the log is relayed.** Compaction (1) and `catchUp` are the other two paths
   that pull rows into a replica, and they report what they added (`CrdtService.onRepaired`) for
   `SyncHub` to relay. `catchUp` is how the text projection makes sure it derives from the whole
   log. Once a replica holds an op, no later resync sees it as missing, so the subscribers either
   hear about it at that moment or never do.
4. **A subscriber is registered before its export, and the export is taken inside the document's
   lock** (`CrdtService.exportForSubscriber`). It may receive an update twice, which Loro ignores,
   but it can no longer miss one.
5. **An update or subscribe that is not taken is always answered `rejected`, and the client re-subscribes**
   (`internal` for a subscribe) after a jittered back-off that starts at 1 s and doubles up to 30 s. The reconcile on the
   `subscribed` reply re-sends what the server lacks. If the update was imported into the replica
   but could not be persisted, the replica is discarded, so the next load reflects what was actually
   stored.
6. **A failed insert may have been stored, so the load after it relays what it finds.** The
   connection can break after Postgres committed the row and before its answer arrived. The update
   was then rejected and relayed to nobody, and the reload reads it back, so the client's reconcile
   re-sends nothing. `CrdtService.append` keeps the version the replica had before such a write, and
   the first load after it relays everything the log holds beyond that version, to this instance's
   subscribers and over the bus (`RepairListener`'s `everywhere`). Found by the harness when it was
   rerun on 2026-11-20 (`db-down`, 2 runs in 13): one instance and its tabs stayed 39 and 51 edits
   behind until a restart.
7. **A replica holding ops it cannot place re-reads the log for them.** Loro keeps an op whose
   dependencies it lacks as pending, and says so when it is imported. On the server that means a
   relay never arrived, and no later relay will bring it. So the document is resynced after a
   second, and again with back-off up to 30 s until every op held pending is placed, and what that
   adds goes to the instance's subscribers (`CrdtService.watchPending`).

## Consequences

- Compaction now reads every row and snapshot it is about to delete. That is the same set it
  deleted before; it now also reads it, normally one snapshot and up to 200 rows. When the replica
  is complete, the snapshot import is skipped by comparing version vectors.
- A resync reads every resident document's log after a reconnect. That happens rarely, and it is
  bounded by the number of resident documents.
- What a lost bus message costs depends on how the link failed:
  - **Link dropped or reset.** Redis restarts and resets are covered: the connection drops,
    ioredis reconnects, and the resync follows.
  - **Link held open while messages are silently discarded.** No gap is seen, but the next relay
    that builds on a lost one is held pending, and that re-reads the log (7). A document nobody edits
    again after the loss is not repaired until the replica is evicted or compacted. The harness's
    `bus-partition` models it with a blackhole that discards data on an open connection. A real
    partition would make TCP retransmit or Redis drop the subscriber, and either of those becomes a
    reconnect.
- The chaos harness is how this ADR is checked. It is not part of this repository: it lives in
  `note-companion` and is applied to a checkout of this one (`make note`, `make chaos`; see its
  `chaos/README.md`).

## History

- 2026-11-15 — written, from the harness's first full run.
- 2026-11-18 — names where the harness lives: `note-companion`, the companion repository of the
  ICSA 2027 paper, which applies it to a checkout of this one.
- 2026-11-20 — the first run found six faults, not four: the two outside the shared root cause are
  named in the context.
- 2026-11-20 — a failed insert may have been stored (6), and a replica holding pending ops re-reads
  the log (7): the rerun of the harness found the first in `db-down`.
