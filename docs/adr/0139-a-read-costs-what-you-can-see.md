# 0139 — A read costs what you can see

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-08
- **Follows:** [ADR 0136](0136-a-first-copy-is-asked-of-the-acl.md)

## Context

A first copy of one account's ten thousand containers was spending its time sequentially scanning and
externally sorting all sixty-five thousand rows in the instance — once per level of tree depth, once
per page. The rule being computed was correctly scoped; the _plan_ was not, and the difference did not
show up as an error, only as a number that grew when other people used the product.

The mechanism is worth stating because it will happen again. A recursive CTE's cardinality is guessed
at ten times its seed. Seeded with one container that guess is harmless and Postgres picks an index.
Seeded with everything an account owns it is wrong by a factor of 250 — 712,789 estimated against
2,677 actual — and against an estimate like that a merge join over a full scan genuinely looks cheaper
than index lookups. **So the query degrades exactly when the account gets big, and it degrades to a
cost that depends on the whole table.**

That is the shape to refuse. It is a cliff rather than a slope: the identical query costs 1.3 ms for an
account with one container and 92 ms for one with ten thousand, and the 92 ms is mostly other people.

## Decision

**A read is priced by what the reader can see.** Concretely, for anything that resolves or enumerates
what an account may read:

- **Descend from the seeds** — what the account owns and what has been granted to it — rather than
  filtering the world down to them.
- **Make the frontier a value, not an estimate.** One query per level, over an array of ids the code
  is holding, so the planner costs each level on what it actually is. Measured per level: 0.073 ms at
  a frontier of 1, 0.100 ms at 10, 1.163 ms at 100, and a sequential scan only at 500 — by which point
  the account is about to read a large fraction of the table anyway, and it is its _own_ size that
  decided.
- **Do not reach for a cost knob.** `random_page_cost` at 4.0, 1.1 and 0.5 all keep the bad plan,
  because the problem is cardinality. Disabling the join types fixes the recursion and poisons the
  outer query: 92 ms becomes 1,112 ms.
- **Slice pages where the set already is.** `id = any(<the whole readable set>) order by id limit n`
  makes every page hash the set to return a page of it.

## Two traps found doing it

**The seeds nest, so a descent still needs a dedupe.** Containment is a tree, so a descent cannot reach
a container twice — but own a folder and also own the document inside it, which is every folder anyone
has made, and that document is both a seed and a descendant of one. `union` in a CTE hides this. Without
it, every page held its rows twice and paging a set of 27 by two returned 2.

**A container in the trash is still a parent.** The frontier must descend through soft-deleted rows
while the answer leaves them out, or deleting a folder silently drops its subtree from every copy.

## Where this still applied — since taken

`AclService.resolveMany` — which resolves a reader's permission for a page of containers, and runs on
every page of every copy — had the same shape: `Seq Scan on container parent (actual rows=65,376)`
inside its recursive chain, 13.3 ms for a thousand origins. **Changed on 2026-09-08**, in the other
direction: an ascent, a level at a time, over an array of primary keys.

It was more delicate than the descent, because that walk decides what somebody may read rather than
how fast they read it, and the delicacy landed in two places. Candidates converge — a page of a
thousand ids in one folder is one key from its first step upwards — so the loop carries _who is riding
on_ each ancestor rather than climbing each chain separately. And an origin that reaches `admin` stops,
because nothing above can beat the top of the ladder; for an account paging containers it owns, that is
the whole walk done at the first level. `filterReadable` became the same walk with fewer answers kept,
rather than a second copy of the query with fewer aggregates.

The measurement that decided it is the one that reads oddly: **15.1 ms per page at 65,000 containers
and 5.8 ms at 1,170,000**. A cliff in the middle rather than a slope — at the smaller size a sequential
scan looks cheap enough for the planner to choose and is not, and by a million it looks expensive again
so the index comes back. Nothing about the reader's own page changed between those two numbers.

## Consequences

- A first copy of 10,068 containers went from 5.2 s to **1.0 s**, and its cost now tracks the account
  rather than the instance.
- It is still Θ(R) per page and so Θ(R²/B) over a copy, because the set is recomputed for each page.
  Computing it once per copy is the remaining lever, and it is the only one left that is about the
  shape rather than the constant. **Taken, the same day — see the addendum.**
- The equivalence is testable and was tested: the set is identical to the recursive CTE's, which is
  what the existing "agrees with the guard about every row it returns, and about the ones it leaves
  out" test asserts.

## Addendum — measured against a hundred large accounts

The claim above is that a read costs what the reader can see. It was made on an instance of 65,376
containers whose largest account holds 16,733, which is not enough of a spread to be evidence. So it
was measured on a copy of that instance grown to **1,065,376 containers by a hundred synthetic
accounts of 10,000 each**, and then to 1,165,376 with one account of 100,000.

**Other people, at sixteen times the instance.** The same two real accounts, the same readable sets,
the table sixteen times larger:

| account         | 65,376 containers | 1,065,376 containers |
| --------------- | ----------------- | -------------------- |
| one container   | 1.5 ms            | 1.5 ms               |
| 10,088 readable | 26.1 ms           | 26.4 ms              |
| 15,565 readable | 34.1 ms           | 39.9 ms              |

Flat, which is the property. The recursive CTE this replaced, over the same accounts and the same two
tables, went from 49.3 ms to **239.0 ms** and from 64.5 ms to **221.0 ms** — per page. That is the
difference between a cost that is yours and a cost that is everybody's.

**Many at once is not the problem.** Thirty-two distinct large accounts descending concurrently
finished in 471 ms of wall clock against 1,632 ms of serial work; per-account median went from 51 ms
to 279 ms, which is queueing on a shared box and not a collapse.

**Your own size was the problem, and it was the quadratic.** For an account of 100,000 containers the
descent is 356 ms — correct, and paid a hundred times over a hundred pages. A whole copy:

|                               | 100,000 containers, 100 pages |
| ----------------------------- | ----------------------------- |
| readable set derived per page | **20.71 s**                   |
| derived once per copy         | **0.64 s**                    |

So the set is now derived once per copy and held between its pages, keyed by reader, five-minute
expiry, capped at a million ids with least-recently-used eviction. A miss costs nothing but the
descent again, and two servers behind a load balancer each derive it once.

**Holding it still is the stronger guarantee, not the weaker one.** A copy already reads the clock
before its first page and the reader keeps _that_ watermark, so everything happening during the copy
is the feed's to report. A page that quietly included a container created two pages earlier would be
delivering a row without advancing anything that would ever mention it again. A page without a cursor
is the first page of a copy, so a reader that gives up and begins again gets the instance as it is
now.

**What this does not fix.** The per-page cost is now the fetch, and the fetch is `id = any(<a page
of ids>)`. The set itself is still materialised in the server's memory — 100,000 uuids is some eight
megabytes — so an account large enough to be uncomfortable there needs the next thing rather than a
bigger cap. That next thing is visible in the data: ownership never crosses a tree (645 trees on the
development instance, none with two owners), so the owned part of a readable set is exactly
`root_id = any(<my roots>)` and could be paged by a keyset index scan that never materialises
anything. Every grant on the instance is mid-tree, though, so the shared part is a descent either
way, and merging two ordered streams under one cursor — plus an index on `(root_id, id)` — is a
change to make on evidence rather than pre-emptively.
