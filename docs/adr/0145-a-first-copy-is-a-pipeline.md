# 0145 — A first copy is a pipeline

- **Status:** superseded by [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-09
- **Follows:** [ADR 0133](0133-a-copy-is-read-in-batches.md),
  [ADR 0136](0136-a-first-copy-is-asked-of-the-acl.md),
  [ADR 0061](0061-the-local-copy-is-a-database.md),
  [ADR 0144](0144-a-copy-in-progress-has-a-denominator.md)

## Context

ADR 0144 gave the copy an honest denominator, and the first thing an honest denominator does is show
you the rate. It was **112 containers a second**, reported from a real machine as "why is copying the
containers so slow, this is only about 100/s — in the end I need performance to be able to sync
hundreds of thousands of containers". At that rate a hundred thousand containers is fifteen minutes
and three hundred thousand is three quarters of an hour.

Nothing was wrong. Every request was batched (ADR 0133), the pacing spent the rate limit the server
stated, and the walk had been reduced to one route (ADR 0136). The copy was slow because of the
shape it was written in, and the shape had three faults, none of which is visible in any one method:

1. **The two halves ran in sequence.** `copyEverything` paged the whole readable set into an array,
   and then walked that array fetching bodies. The first half copies nothing, so the bar sat at zero
   for as long as the paging took — which is a second on ten thousand containers and a minute and a
   half on a hundred thousand. This was the other half of the same report: "the copying containers
   for a while did show no progress, wtf?"
2. **A chunk's four requests were awaited one after the next**, and one chunk ran at a time. Measured
   against the development instance's admin account, per thousand containers: 5.3s of text
   projections, 0.5s of blob listings, 2.7s of content snapshots, 0.5s of tree snapshots. In sequence
   that is 8.9 seconds — 112 a second, exactly the number that was reported. They are four
   independent reads of the same hundred containers.
3. **Every projected row was its own round trip to PGlite.** A first copy projects five rows per
   container — the container, its search row, its text projection, its attachments, its level — and
   `Projection.drain` wrote each of them with its own statement. `markManyListed`, which
   `copyEverything` calls once with **every id in the copy**, was a statement per container.

## Decision

**The listing and the copying are one pipeline, not two phases.**

The pager is a producer, the bodies are eight consumers, and a bounded queue sits between them. A
page's containers are fetched the moment that page lands; the cursor for the next page is in the same
answer, so nothing needed them to be in sequence. The bound is what keeps a copy of a very large
instance from holding every row it has listed in memory — the pager is thirty times faster than the
bodies, so unbounded it would read the whole set into memory for nothing.

Two consequences fall out for free. The denominator arrives with the first page, so the bar has a
real fraction within a round trip of the copy starting; and `containers` starts moving immediately,
which is what the "no progress for a while" report was about.

**A chunk's requests go out together, and several chunks are in flight.** Eight, measured: on the
whole thing rather than on the requests — the real `Backfill` against the development instance's
10,111 readable containers with a real store and a real index underneath — 20.1s at four chunks,
13.3s at eight, 12.7s at twelve, 13.2s at sixteen. Eight is the knee, and past it the server is the
limit rather than the client: it is one process doing a recursive ACL resolve, a text projection and
a Loro export per batch. Not larger, because thirty-two requests in flight is a background copy that
the person using the app would feel.

**Projection writes go in batches of two hundred.** PGlite is a real Postgres over a message channel,
where the cost of a write is the round trip and not the row: 2,000 upserts one at a time is 327ms and
the same 2,000 as one statement is 13ms. A batch that the database will not take is retried row by
row, so the per-row error handling that drain and apply already had — one bad row costs only itself
and says which one it was — is the behaviour, and the batch is only ever an optimisation of it.

## Consequences

**Measured end to end, on the same box, same server, same account** — the development instance's
10,111 readable containers, a first copy into an empty store with the index built as it goes:

|                                                      | containers/second | 10,111 containers |
| ---------------------------------------------------- | ----------------- | ----------------- |
| before                                               | 112               | ~90s              |
| pipelined, chunks in parallel, one row per statement | 493               | 20.5s             |
| and projection writes batched                        | **708**           | **14.3s**         |

Six times faster, and the projection batching is a third of it. A hundred thousand containers is
about two and a half minutes rather than fifteen.

**What this does not settle.** The numbers above are one account on one instance, and the largest
account this repo can measure holds 16,733 containers — the claim about three hundred thousand is an
extrapolation from a cost per container that is linear in every term measured here, not a
measurement. The two things to watch when somebody has an instance that large are the server's
`readableSet` derivation, which is cached for five minutes and is therefore re-derived during a copy
that runs longer than that, and the fact that a copy now spends its whole life paging rather than
finishing the paging up front.

**The copy is felt more than it was.** Sixteen to thirty-two requests in flight against a server that
is also answering the window is a deliberate trade: the reserve in `Backfill.pace` still leaves a
tenth of the stated rate limit for the interactive session, but the reserve is about the _rate_, and
concurrency is about latency. Eight was chosen with that in mind rather than for the last four per
cent of throughput.

**A batch names one container and copies eight hundred.** `current` is the first container of the
most recently started chunk, which is now one of several in flight, so the panel says so —
"a few batches of up to 100 at once; the latest starts at X" — rather than naming one container and
looking lost when the name jumps.
