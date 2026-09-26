# 0134 — The change feed carries the container, not its id

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-07
- **Follows:** [ADR 0125](0125-a-copy-is-not-a-census.md), [ADR 0131](0131-a-cache-asks-what-changed.md)

## Context

`GET /api/containers/changes?since=` is how a copy finds out what moved (ADR 0131). It answered with
`{ id, parentId, deletedAt, rev }` per row — **ids, not rows** — and `changesQuerySchema` said so in
as many words: this route tells you _what_ changed and you fetch the rest.

Which meant the desktop walk existed largely to fetch the rest. A feed page naming two hundred
containers was followed by requests for those two hundred containers, and the ACL walk that decided
the caller could see them in the first place was thrown away and done again by the route that
answered each one.

The information was already in hand. `ChangeService.since` selects the rows to filter them; the
filtering _is_ a per-user ACL walk; and `AclService` can return the level it resolved as easily as the
boolean it was asked for. What was missing was only that none of it was put in the answer.

## Decision

**A change carries the whole `Container` DTO alongside its `rev`.**

`AclService.resolveMany(userId, ids)` returns a `Map<id, PermissionLevel>` from the same recursive
walk that `filterReadable` uses — the same query with `bool_or(owner_id = …)` added — so the reader's
own permission comes out of the walk that already happened rather than from a second one per row.
`childCounts` moved out of `ContainerService` into a free function both callers share, because
`hasChildren` computed twice in two places is two places to drift.

Removals stay ids-only. There is no row left to describe.

## Consequences

The desktop's catch-up applies rows instead of fetching them: a feed page is now the containers, and
`backfill.rows()` — which has always taken the containers a _listing_ carried and written them under
their own URLs — takes the feed's the same way.

**What this does not do, and it was measured rather than assumed: `since=0` is still not a first
copy.** The scan is over the instance's `rev` clock and the filter is per account, so a reader holding
nothing pages through everybody's churn to reach its own. On the development instance — 58,595
containers, clock past 622,968 — that is about 1,250 pages, each doing a recursive ACL walk over 500
ids. The test written to prove `since=0` was a first copy instead proved the opposite and was inverted
into one that records the real behaviour.

So a first copy still needs a walk scoped to what the reader can read, and the honest place to fix
that is an ACL-scoped initial sync — driven from the reader's roots rather than from the instance
clock — not this route.

`ChangeFeed.now()` is also worth knowing about: its settle scan looks at the last thousand revisions,
so on a busy instance it lags badly (454,892 against a real maximum of 622,968). Any test using it as
"just before the thing I am about to do" is racy; use the subject's own `rev` minus one.
