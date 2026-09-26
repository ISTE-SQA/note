# 0195 — A revoked container is pushed as unreadable

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-17
- **Follows:** [ADR 0125](0125-a-copy-is-not-a-census.md) — removals are reported, never enumerated;
  [ADR 0137](0137-containers-are-pushed.md) — containers are pushed, not asked for;
  [ADR 0146](0146-a-batched-read-batches-its-lookups.md) — a batched read leaves out what the caller
  may not read; [ADR 0158](0158-what-a-row-does-not-say-still-reaches-the-copy.md) — a level change
  reaches the copy

## Context

A share can be withdrawn, and a container can be moved out of a shared folder. Neither destroys
anything: every row is still there, in the owner's tree, exactly as it was. So there is no tombstone
in `container_removal`, no `rev` that moved for the reader who lost it, and no feed page that
mentions it — a row a reader may not read is simply no longer _sent_.

The copies kept it. A desktop that held a shared folder — since ADR 0140 and 0141 with its rows, its
text, its file bytes and its documents, in every mode that keeps anything — went on holding it,
readable and searchable offline, indefinitely. A browser window went on drawing it, because since
ADR 0141 every read is answered from what the window holds. Three security reviews recorded this: the
8 September protocol review's L3, the 11 September review's L6, and the 17 September review's M7.

The two mechanisms believed to cover it did not.

- `store/permission-refresh.ts` said in its own header that it never forgets a row a batch answer
  leaves out.
- `store/backfill.ts`'s share reconcile diffed the **ids of the shares** only, so a document moved out
  of a shared folder was never noticed — and it ran only from the walk, which the app starts in
  "Everything" mode and at most every six hours.

Two smaller faults sat on the same frame. Every announce carried `watermark: 0, complete: true`, and
the desktop took both at face value: each live change reset the copy's mark to zero, costing a full
ACL-scoped copy at the next reconnect, and claimed every level was listed on the strength of one row.
And a catch-up sat outside every rate limit — one per connection, but nothing counted how often, on
the one read path that leaves the HTTP limiter behind on purpose.

## Decision

**1. The server says what a reader may no longer hold.** `syncContainersSchema` gains two optional
fields. `unreadable` names containers a move or a withdrawn share took out of what this reader can
read; `live` marks a frame that is somebody's change arriving rather than a page of this reader's own
catch-up. Both optional, so an installed app parses every frame unchanged.

On `moved` and `aclChanged` — the two changes that can narrow what somebody reads without destroying
anything — `ContainerPush.announce` sends each connected reader whose `containers.get` fails a live
frame with empty rows and the id in `unreadable`. An ordinary change a reader cannot read stays
silent, as it always was.

**The id goes to connected readers who may never have held it.** Who held it before the change is not
knowable at that point: the grant or the parent it was reached through is already gone, and asking is
the check that just failed. That is the reasoning `removed` already rests on — unfiltered by design
(ADR 0125) — and it is sound for the same reason: an id with no row says nothing about what the
container is, and a receiver acts only on the ids it holds.

**2. Every announce frame is marked `live`, and keeps `watermark: 0, complete: true`.** The fields
stay because installed apps read them unconditionally. A receiver that knows `live` applies the
frame's rows, removals and unreadable ids and takes no position from it: `pushedPosition` in
`store/watermarks.ts` is that rule, and it answers `undefined` for a live frame. Only the `complete`
that answers this connection's own `containersSince` marks every level listed.

**3. A copy forgets an unreadable id and asks again beneath it.** `PermissionRefresh.withdraw` reads
the held subtree first — forgetting the row first would cut the parent links the subtree is found by
— then forgets the named container, then asks about everything held beneath it through the batched,
ACL-filtered read (`GET /api/containers/batch`). What the answer carries is written back, which is
how a descendant still readable through a share of its own survives; what it leaves out is forgotten,
because absence from that answer is the refusal (ADR 0146).

**Only a successful answer forgets anything.** A request that throws, a status other than 200 or a
body that is not the route's answer says nothing about who may read what. `PermissionRefresh` as a
whole now forgets ids absent from a successful batch answer — its header used to say it never did —
which also closes the level-change path it was written for.

**4. A reconnect sweeps, because a revoke made while the machine was away is pushed to nobody.**
`store/access-sweep.ts` runs at every welcome, in every mode that keeps rows: the walk's share
reconcile (`Backfill.reconcileSharesNow`, which forgets withdrawn shares' subtrees and deliberately
walks nothing), and then every held row this account does not own, verified through the same batched
read.

Bounded: batches of `CONTENTS_LIMIT`, at most once per connection, and at most once every five
minutes. The cost is one request for the share list plus one batch read per hundred foreign-owned
rows — fifty requests for a shared folder of five thousand documents, spent from the same read budget
the window uses, and none for an account's own rows, which are nearly all of a copy. A sweep that
could not reach the server does not count as one, so the next connection tries again.

**5. A browser window forgets an unreadable id exactly as it forgets a destroyed one.**
`state/containers.ts` calls `forget`, which takes the descendants with it and tells the plugins, so
open panes close instead of staying navigable. A descendant still readable another way comes back
when its level is next listed.

**6. Catch-ups have a budget per account, shared across that account's sockets.** A token bucket in
`ws/containers.ts`: twenty at once, thirty a minute, keyed by user id, entries dropped once refilled.
Past it a catch-up is **delayed rather than refused** — every client already treats one as arriving
when it arrives, and a refusal is a frame none of them can answer except by asking again. The debt is
bounded by the one catch-up per connection the running set allows.

## Consequences

- A revoke now reaches a connected copy in one frame, and a disconnected one at its next welcome
  rather than at the next six-hourly walk in "Everything".
- Every connected reader learns the **id** of any container that is moved or has its grants changed
  and that they cannot read. That is a wider disclosure than `removed`'s, because a move is ordinary
  where a destruction is not; it is bounded to a UUIDv7 with no row, no title and no parent behind it.
- A batch answer is now load-bearing in the other direction: a server that answers 200 with something
  that is not the route's body would forget rows if it parsed as `{items: []}`. The read refuses to
  treat a body without an `items` array as an answer at all.
- A reconnect costs one request per hundred foreign-owned rows, at most every five minutes.
- A client of a server older than this release is unchanged: `unreadable` and `live` are absent, and
  every path here is keyed off their presence. An installed desktop app older than this release keeps
  the gap until it is updated, which is the release rule in CLAUDE.md.
