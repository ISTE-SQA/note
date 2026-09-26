# 0144 — A copy in progress has a denominator

- **Status:** superseded by [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-09
- **Follows:** [ADR 0132](0132-a-copy-says-what-it-is-doing.md),
  [ADR 0136](0136-a-first-copy-is-asked-of-the-acl.md),
  [ADR 0137](0137-containers-are-pushed.md), [ADR 0140](0140-files-ride-the-same-socket.md)

## Context

ADR 0132 made the copy say what it is doing, because "a setting like that with no measure under it is
indistinguishable from one that does nothing". It gave the panel two numbers, and the trouble is that
**both of them count what has already happened**:

- `containers` — how many this pass has finished with.
- `discovered` — how many it has heard of.

On a first copy those are the _same number_. `Backfill.copyEverything` reports both as `all.length`
as it pages the ACL, so a bar drawn as `containers / discovered` reads `N of N` — one hundred per
cent — from the first page onwards, while it is still fetching. It was reported from a real machine
as `10111 of 10111`, standing still, under a line saying the copy was still walking.

Every attempt to fix that in the shell alone was a different way of saying nothing: an indeterminate
stripe travelling across the track ("even less helpful"), a bar filled to 100% because the file queue
happened to be drained, an empty track that read as nothing having been done. There is no arrangement
of two numbers about the past that answers "how much is left".

A second fault sat underneath it and had the same shape. `copyEverything` set `containers` to the
number of **rows fetched** — eleven requests for ten thousand containers — and then ran a loop over
every text projection, every document and every byte of every file that reported _nothing_. That loop
is where a first copy spends its minutes. So the numerator reached its final value before the slow
half began.

## Decision

**The server sends the total, because it is the only party that knows it.**

`ChangesService.firstCopy` already materialises `readableSet` in full in order to slice a page out of
it, so `readable.length` is the count of everything this reader can read and costs nothing to report.
It is the **unfiltered** length: `rows` drops anything whose grant was revoked mid-copy, and a total
that shrank as pages went by would make a bar go backwards.

It travels **both paths that fill a copy**, because a person watching should not be able to tell
which one is running: `firstCopySchema.total` for the walk, and `syncContainersSchema.total` for the
push, where it rides every frame of a first copy so that a receiver which dropped and resumed still
knows the size of the job. The app reconciles the two into one number and reports it as
`BackfillProgress.total`.

**Optional at every hop, and absent is not zero.** A total is exactly what an older app or an older
server cannot say, and a shell handed a zero draws a copy of nothing.

**`discovered` survives as a fallback and stops calling itself the denominator.** A walk mid-frontier
does know something about what is ahead of it, so `containers / discovered` is used when `discovered`
is genuinely greater. Otherwise the count is reported on its own and no track is drawn — a bar with
nothing to be a fraction of is not drawn at all, in either direction.

**And the numerator means one thing in both paths: containers finished with.** `walkFrom` already
counted a chunk after `visit`, which fetches the bodies. `copyEverything` now counts in its body loop
rather than at its row paging, names the batch it is on, and reports a `bodies` phase of its own.

## Consequences

A first copy draws a real bar, from zero, against a number that does not move. The row paging is a
few seconds at the start where the count sits near zero; the bodies are the rest, and they climb.

The total is a snapshot from when the copy began. A share granted mid-copy is delivered by the feed
afterwards and is not in it, so a copy can finish very slightly past its own total. The bar clamps;
the count does not, and `total < containers` falls back to reporting the count alone.

`readableSet` is cached for five minutes per reader (see ADR 0136), so the total is consistent across
the pages of one copy by construction rather than by arrangement.

Nothing here reaches an installed app without a release: the main process is what learns the number
and what counts finished containers. Published as **1.0.2**.
