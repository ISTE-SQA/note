# 0139 — A read costs what you can see

- **Status:** accepted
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

## Where this still applies

`AclService.resolveMany` — which resolves a reader's permission for a page of containers, and runs on
every page of every copy — has the same shape and has not been changed: `Seq Scan on container parent
(actual rows=65,376)` inside its recursive chain, 13.3 ms for a thousand origins. The same fix works
and is a little more delicate, because that walk decides what somebody may read rather than how fast
they read it: the levels are a `max` over each chain, so a loop can accumulate them in any order, and
the grants for one user are few enough to fetch once and match in memory rather than left-joining per
chain row.

## Consequences

- A first copy of 10,068 containers went from 5.2 s to **1.0 s**, and its cost now tracks the account
  rather than the instance.
- It is still Θ(R) per page and so Θ(R²/B) over a copy, because the set is recomputed for each page.
  Computing it once per copy is the remaining lever, and it is the only one left that is about the
  shape rather than the constant.
- The equivalence is testable and was tested: the set is identical to the recursive CTE's, which is
  what the existing "agrees with the guard about every row it returns, and about the ones it leaves
  out" test asserts.
