# 0136 — A first copy is asked of the ACL, not of the clock

- **Status:** accepted
- **Date:** 2026-09-07
- **Follows:** [ADR 0124](0124-a-cache-asks-what-changed.md), [ADR 0125](0125-a-removal-is-a-fact.md), [ADR 0134](0134-the-feed-carries-the-container.md)

## Context

ADR 0124 gave a copy one number to remember and one question to ask. ADR 0134 put the whole container
on the answer, so keeping current stopped costing four requests per changed row. Both are about a copy
that already exists.

**Starting one was still a walk**, and ADR 0134 measured why `since=0` cannot replace it. The feed
scans the **instance's** clock — it takes the next `limit` revisions that exist and then asks which of
them this reader may see — so a reader holding nothing pages through everybody else's churn to reach
its own. On the development instance that is a clock past 636,000 against 58,663 live containers, of
which the account in question can read 9,649: about **1,273 pages**, each performing a recursive ACL
walk over 500 unrelated ids, to deliver twenty pages' worth of rows.

That is not a payload problem and no amount of carrying rows fixes it. It is the direction of the
scan.

## Decision

**`GET /api/containers/all` — everything this account can read, keyset-paged by id.**

The set is decided by the ACL before it is paged, by running the guard's own rule in the other
direction:

- the guard climbs from a candidate to its root and answers yes if the chain contains something this
  user owns or was granted (`AclService.filterReadable`);
- so the seeds are exactly those two things — containers owned by this user, and containers granted
  to them at any depth — and the readable set is those plus everything beneath them, because
  readability is inherited down the tree.

One rule, two directions. This enumerates what the guard would say yes to instead of asking it once
per candidate, and **if the two ever disagree, this one is wrong** — which is what the tests assert:
every id it returns is fed back through `filterReadable`, and the sets must match.

`permission` per row still comes from `AclService.resolveMany`, not from the seed a row was reached
through: a grant deeper in the tree outranks the one that let the reader in, and `resolveMany` is the
one place that rule lives.

Ordered by id. Ids are uuid7, so this is roughly creation order, which puts a container's ancestors
before it far more often than not — a copy applying rows in this order mostly has the parent when the
child arrives. Nothing depends on it: the local model has no foreign key precisely so that a row may
arrive before the row it points at.

**The watermark is read before the page, and every page carries it.** A reader keeps the one from its
_first_ page and asks the feed from there once the copy is complete. Taking it from the last page
would skip everything that changed while the copy was running; taking it from the first means those
changes are delivered again, which costs a re-application of rows that are already upserts.

Trashed containers are left out. A first copy is what this account can _open_, and a restore bumps
`rev`, so anything coming back out of the trash arrives on the feed as an ordinary change.

## What it costs, measured

The recursive ACL scan is **fixed cost per page, not per row**: on the development instance — 64,100
containers, about 9,700 readable by the account asked about — one page took 245 ms for 500 rows,
226 ms for 2,000 and 287 ms for 5,000. So the page size is very nearly free throughput, and asking for
500 meant a first copy paid that fixed cost twenty-one times instead of ten. Both callers now ask for
the route's own cap of 1,000.

**And 147 ms of that 245 was the JIT.** The same page with `jit = off` takes 88 ms: a recursive CTE
over a large table estimates expensive and then does comparatively little, which is exactly the shape
that crosses `jit_above_cost` and loses — thirty-five functions compiled to save less than they cost.
The query now runs under `SET LOCAL jit = off`, which keeps the decision inside the one query that was
measured rather than making somebody's `jit_above_cost` an application concern.

Together: a first copy of 10,002 containers over the socket went from **5.2 s to 1.3 s**, and the
copy is no longer what the clock is waiting for. A `container.root_id` column was considered for this
and is not needed — it would only have removed the recursion for the owned-tree half, at the price of
a schema migration and a denormalised column that has to survive every move.

## Consequences

Measured on the development instance, for the account with 9,649 readable containers of 58,663:

|                        | `changes?since=0`                                   | `/api/containers/all`                     |
| ---------------------- | --------------------------------------------------- | ----------------------------------------- |
| pages at `limit=500`   | ~1,273                                              | 20                                        |
| what decides the count | how busy the instance has been                      | how much this reader can read             |
| per page               | a recursive ACL walk over 500 mostly-unreadable ids | 338 ms, of which most is the readable set |

The recursive CTE is recomputed per page, so the whole copy is about seven seconds of database time.
That is acceptable for something a machine does once and was worth not optimising further yet: the
obvious next step is `container.root_id`, which already exists and is indexed, and would turn the
descent into a lookup for every reader whose grants are all at root level — which is most of them.
Worth doing when this is on the socket and a first copy is measured end to end, not before.

**This does not make the feed redundant and is not a second feed.** It answers "everything there is",
once; the feed answers "what changed", for ever. The one seam between them is the watermark, and it
is the reason the clock is read before the rows rather than after.
