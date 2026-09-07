# 0135 — A container read is a query, not a remembered answer

- **Status:** accepted
- **Date:** 2026-09-07
- **Supersedes, in part:** [ADR 0041](0041-the-local-copy.md) — containers leave the response cache;
  blob bytes and plugin assets stay in it
- **Amends:** [ADR 0061](0061-the-local-copy-is-a-database.md) — the database it created for search
  becomes the read surface it predicted
- **Follows:** [ADR 0133](0133-a-copy-is-read-in-batches.md), [ADR 0134](0134-the-feed-carries-the-container.md)

## Context

ADR 0041 made the local copy a map from request to answer: a sealed response body keyed by
`pathname + search`. The reasoning was sound and is still sound for most of what it holds — there is
one shape of truth about a container and it is the platform's, and a second implementation of the
rules is two things to keep in step, one of which is wrong.

But **the shape of a container read and the shape of its answer are not the same shape**, and every
consequence of that arrived as a 503 nobody could act on:

- One level of one tree is several keys, because `limit` is the caller's preference. The sidebar and
  the directory plugin page by 200; `editor-document`'s block source and three plugin views ask for
  500; the walk stored 200. `store/paths.ts` carved `limit` out of the key to paper over it, and that
  covered only `limit`: the same level asked for in a different **order**, or with a title filter,
  stayed a miss.
- A batch read names its subjects in the query string — a set assembled at render time — so there is
  no URL a walk could have fetched that any later render asks for again. Four routes were declared
  copyable and were, by construction, a permanent 503 wearing the words "not copied yet". A mail's
  attachment cards said "Request failed with 503" on a machine holding every row involved.
- A listing could only be handed back in the pages it happened to be fetched in.

The database ADR 0061 built for search already held a real `container` table, and 0061's own argument
was that 0041's objection had been about duplicating **rules**, never **shape**. It held seven of a
container's sixteen columns because seven is what a search needs.

## Decision

**Container reads are answered from the table. The routes are classified `model`, a fifth answer
beside `copy`, `app`, `outbox` and `server`.**

`ContainerModel.children` is the server's own query rather than an approximation: the same
displayed-title `CASE` that reads a link's title through its target, the same `ilike … escape`, the
same keyset comparison on `(sorted value, id)` with the id as tie-break in the same direction, the
same `limit + 1`. A level copied once therefore answers any paging, ordering and filtering of itself.

The model is tried **before** the response cache and falls through to it, so this is strictly more
than the copy could answer and never less.

Three refusals are part of the decision, because each of them is a place where answering would mean
asserting something this machine cannot know:

- **`complete`.** Rows reach the table from two kinds of place. A listing carries containers as the
  platform composed them; a search hit, an embed card and a plugin's payload carry an id, a type and
  a title under the same names — and those partial sightings are why offline search has always
  reached further than the pages anybody opened. Both are kept; only complete rows are served.
  Otherwise a container this machine has merely seen mentioned would be handed back with an invented
  `permission` and an invented place among its siblings.
- **`listed`.** A level walked halfway holds rows that are individually correct and, as a _listing_,
  a lie: two hundred children where there are five hundred, ending in a `nextCursor` of null because
  the table ran out rather than because the folder did. That reads as a folder somebody emptied. The
  flag is set when a page arrives whose own `nextCursor` is null and which was not filtered by a
  query; a listing read is answered only for a parent carrying it.
- **An empty batch is not an answer.** A partial one is — the route's contract is that an unreadable
  id is absent — but `{ items: [] }` for a set of which _none_ is held asserts that none exist or none
  may be read, when what is true is only that the server is unreachable.

`store/paths.ts` becomes the identity function.

## Consequences

**The collation is load-bearing and does not look like it.** The platform's database is `en_US.utf8`
under ICU; PGlite comes up in `C`. Ordering a folder by title offline therefore put every lower-case
title below every upper-case one — `Bread, Cider, apricot`. Of the five collations PGlite offers,
`unicode` and `und-x-icu` reproduce the platform's order exactly, and `C`, `pg_unicode_fast` and, of
all things, `en_US` do not: PGlite's `en_US` is not ICU's and behaves like `C`, which makes it the one
that would have survived a review. It has to hold in two places — the `order by` and the keyset that
pages it — or the listing skips and repeats a row at every page edge, so it lives inside the sort
expression rather than being appended to the clause.

`unicode` is also right for the German half of this instance's content, which was checked rather than
assumed: what ICU `en_US` gives is German dictionary order (DIN 5007-1) — the umlaut a tie-break on
its base letter, `ß` tying with `ss` — and ICU `de` produces an identical order, because the rule is
in the root collation. The one German convention that differs is the phonebook order, which sorts `ä`
as `ae`; it is for directories of names and the platform has no such collation.

**Natural numeric ordering is deliberately not adopted.** `Chapter 1, Chapter 10, Chapter 2` is worse
than what a file manager gives, an ICU collation with `-u-kn-true` fixes it, and the platform's
Postgres honours that keyword while PGlite silently ignores it — it accepts the collation, records
the provider as ICU, and sorts as though the keyword were absent. Taking it server-side alone would
reintroduce exactly the online/offline divergence this ADR removes, so both sides move together or
neither does.

**A projection that answers reads may not be behind.** The 750 ms write batch was free while the
table only fed search and is not free now: a pass finishes, the window reloads, and the sidebar draws
the level as it was before the pass, because its rows are still queued. Measured at 320 ms in
`e2e-offline`. The model flushes before answering, which costs nothing when nothing is queued and
only ever runs when there is no server to ask instead. The response cache never had this problem
because `store.put` is synchronous.

**The rule ADR 0041 was protecting still holds.** Nothing here decides: there is no local ACL, no
local container service, no locally computed permission. `permission` is read out of the row the
server sent, an id this machine does not hold is _absent_ rather than refused, and the two questions
whose answer depends on something only the server knows are the two the model declines. What changed
is that the copy stopped being unable to re-ask a question it already had the answer to.

**One duplicate died with it.** `snapshot.ts` kept its own hand-written harvest of container shapes
beside the projection's; the two had drifted by four fields. There is one now, it is `containerSchema`,
and the snapshot selects from the table it fills — which also means a snapshot no longer restores a
search hit into a fresh instance as a container with no parent, no config and no link target.

The batched read routes from ADR 0133 keep their purpose: they are how the walk **fills** this table
cheaply, and nothing reads them back out.
