# 0184 — A mirrored thing keeps its own dates

- **Status:** accepted
- **Date:** 2026-09-16
- **Revised:** 2026-09-23
- **Related:** [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)

## Context

A container has two timestamps, `created_at` and `updated_at`, and for anything mirrored both answer a
question nobody asked. Open a RocketChat room started in 2019 and the import writes nine years of messages
this afternoon ([0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)); every row is dated this afternoon. A person asking "when was this"
means when it was said. The same holds for a mailbox's first pass and for a wiki page written in 2021.

Everything a reader could ask about time went through those two columns: search's date bounds, listing
sorts by `created` and `updated`, the agent's `search_containers` and `list_children`, and
`ContainerQuickPick`'s recency. "What changed last week" answered with an import.

The facts were already stored — `at` on a chat message, `date` on a mail, `editedAt` on a wiki page,
`lastAt` on a room — but in `container.config`, a plugin's own jsonb that no index, sort or filter reads.

## Options

- **Backdate `created_at` and `updated_at` on mirrored rows.** It cannot be held: more than thirty write
  paths stamp `updatedAt: new Date()` (the tree reconciler, the title projection, a move, the trash, a
  restore), so a renamed row silently jumps to today. It destroys the field [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md) kept on
  purpose — the search sweep detects stale index rows with `sd.updated_at < c.updated_at`, and the text
  projection's cache key is built from it. And one column cannot hold both "sent in 2019" and "edited
  yesterday".
- **One `occurred_at`.** Not enough for a wiki page, which is asked both when it was written and when it
  was last edited.
- **Two nullable columns beside the existing pair.** Taken.

## Decision

**`container.source_created_at` and `container.source_updated_at`**: nullable `timestamptz`, written only
by the mirror that knows them, touched by no other write path. **Null means "this is from here"**, which
is an answer, not a missing value.

**The rule for reading them is one expression** (`shownCreatedAt` / `shownUpdatedAt` in
`packages/protocol/src/containers.ts`):

```
shownCreatedAt = sourceCreatedAt ?? createdAt
shownUpdatedAt = sourceUpdatedAt ?? sourceCreatedAt ?? updatedAt
```

The middle fallback matters: a mail has a sent date and no edit date, so its last change is when it was
sent. Without it every message of a nine-year import comes back to the top of "most recently changed".

**Nothing a person reads chooses differently.** The search index, every date filter, both listing sorts
_and the date column that explains them_, the quick pick's recency, the agent's read operations and the
hit rows all resolve through that rule — a date column labelled with our date beside rows ordered by
theirs is the worst version of this. `updated_at` keeps the sweep, the cache key and debugging, and
appears in no answer to a user; the one exception is `container_info`, which also names the day a
mirrored container was copied here, because for that container it is a different fact.

**The index stores the answer.** `search_document.shown_created_at` and `shown_updated_at` are resolved
at index time, in the server and in the desktop copy's projection (`desktop/src/store/projection.ts`).
Every date filter and the wordless ranking read them; a `coalesce` in the `where` would be an expression
index that Postgres and PGlite ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)) must spell identically or one scans. Listings coalesce
in the `order by`, because a level is found by `container_parent_sort_idx` and ordered within the
parent.

**Two filters.** The search query has `createdFrom`/`createdTo` beside `from`/`to`, and the panel a
second date pill: "written in March, edited since April" is one question.

**The mirrors say what they know, and nothing more.** A chat message: sent, and edited if it was. A room:
created upstream, and last spoken in. A mail: sent, no second date. A conversation: the first and last
of what is in it. A wiki page: its latest revision from the listing, and its **first** revision fetched
once when its text is first stored — MediaWiki refuses `rvlimit` on a multi-title query, and the day a
page was created cannot change. An attachment takes the date of its message. Everything made here leaves
both null.

**The write is guarded like every mirror write.** Dates are compared as instants, not strings:
MediaWiki writes `2019-03-04T11:00:00Z` and the column reads back `2019-03-04T11:00:00.000Z`, and a
string comparison would rewrite every page on every pass — the self-triggering loop this repository has
been caught in twice.

## Consequences

- **A restore keeps them.** `POST /api/containers` takes both, as it takes an id ([0045](0045-a-copy-you-can-live-on-can-seed-a-new-server.md)), so a
  restored copy is not dated by the restore.
- **Existing rows were backfilled** by `packages/server/drizzle/0005_source_dates.sql` from what the
  plugins had stored in `config`. A mirror only rewrites what upstream says changed, so without it a
  quiet room would have kept its import afternoon for ever.
- **The upstream is still not asked** when a date filter is set: `searchUpstream` has nowhere to put a
  range. That is a door left open, not a decision.
- **A date can disagree with the tree.** A folder sorted oldest-first can put a message from 2019 above a
  document written here last week, which is correct and may look wrong. Both dates are on the wire, and a
  mirrored container says which kind it is by having them.
- The desktop copy fills `shown_*` once per database, remembered in `meta`, not on every open — the
  statement's scan over dead row versions was a measurable part of a slow launch ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)).

## History

- 2026-09-16 — Mirrors write `source_created_at`/`source_updated_at`; every shown date resolves through
  one rule; the index stores the shown pair; created and updated filters (was ADR 0184).
- 2026-09-23 — The desktop copy fills `shown_*` once, remembered in `meta`, instead of on every open
  ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)).
