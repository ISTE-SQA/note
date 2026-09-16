# 0182 — A mirrored thing keeps its own dates

- **Status:** accepted
- **Date:** 2026-09-16
- **Follows:** [ADR 0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md),
  [ADR 0061](0061-the-local-copy-is-a-database.md), [ADR 0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md),
  [ADR 0124](0124-one-clock-and-what-it-cannot-tell-you.md),
  [ADR 0178](0178-a-mirrored-room-is-imported-in-order.md)

## Context

A container has had two timestamps since the first migration, and for anything mirrored from another
system both of them answer a question nobody asked.

Open a RocketChat room somebody started in 2019 and the import writes nine years of messages this
afternoon (ADR 0178). Every row's `created_at` and `updated_at` is this afternoon. That is a true
statement about this database and it is never what a person means by "when was this": they mean when
it was said. The same holds for a mailbox, where a folder's first pass mirrors a window of mail whose
dates span years, and for a wiki, where a page listed today was written in 2021 and last edited in
March.

Everything a reader can ask about time went through those two columns:

- `search`'s `from`/`to` compare `search_document.updated_at`, which is the container's own. "What
  changed last week" therefore answered with an import and not with the mail that actually arrived.
- The search panel would not even ask the upstream when a date filter was set, and said so in a
  comment: _"a date filter is a statement about this instance, and the upstream cannot answer it"_.
  That was correct and is the shape of the problem.
- A listing sorted by `updated` or `created` put a room's messages in the order the mirror happened to
  write them. For an import that order is chronological by luck (ADR 0178 writes oldest first); for a
  room paged into later it is not.
- The agent's `search_containers` carried the same two bounds with the same meaning, and its
  `list_children` rows carried `updatedAt` so that "the most recent one in this folder" could be
  answered without opening every row. In a mirrored folder that answer was "whichever the mirror wrote
  last".
- `ContainerQuickPick` ranks by recency, which is how "the conversation I was just in" is found.

The facts were not missing. Every mirror already stored them in `container.config`, because its own
views need them: `at` on a chat message, `date` on a mail, `editedAt` on a wiki page, `lastAt` on a
room. Nothing outside the plugin that wrote them could read them — `config` is a plugin's own jsonb,
and no index, no sort and no filter has ever looked inside it.

## Options

**1. Backdate `created_at` and `updated_at` on mirrored rows.** The cheapest change by a distance:
every existing filter, sort and date in the UI would start meaning the right thing with no new
concept anywhere. It fails on three counts, and the first is fatal.

It cannot be held. More than thirty places update a container row and most stamp `updatedAt: new
Date()` — the tree reconciler, the title projection, a move, the trash, a restore. A backdated row
that is renamed or moved silently jumps to today, so the product would be asserting a property its own
write path does not maintain. It also destroys the field ADR 0124 deliberately kept: _"`container
.updated_at` exists and is for people; this is for readers"_ — the search sweep detects a stale index
row with `sd.updated_at < c.updated_at`, the text projection's cache key is built from it, and
somebody debugging a mirror reads it. And one column cannot hold two facts: a message sent in 2019 and
edited yesterday has both.

**2. One `occurred_at`.** Enough for a chat message and a mail, not enough for the two things a wiki
page is asked about — when it was written, and when it was last edited — which is the case that
settled it. A single column would have made "everything written this year" and "everything touched
this year" the same question.

**3. Two nullable columns beside the existing pair.** What this ADR records.

## Decision

**`container.source_created_at` and `container.source_updated_at`**: nullable `timestamptz`, written
only by the mirror that knows them, and touched by no other write path. Null means "this is from
here", which is a real answer and not a missing value — a document written in this instance has one
pair of dates and they are the ones it always had.

**The rule for reading them is one expression, stated once per process:**

```
shownCreatedAt = sourceCreatedAt ?? createdAt
shownUpdatedAt = sourceUpdatedAt ?? sourceCreatedAt ?? updatedAt
```

The middle fallback is the one worth the words. A mail has a sent date and no edit date, so its last
change is when it was sent; without that step every message of a nine-year import would come back to
the top of "most recently changed", which is the failure this whole change exists to remove.

**Nothing a person reads chooses differently.** The search index, every date filter, both listing
sorts _and the date column that explains them_, the quick pick's recency, the agent's three read
operations and the hit rows all resolve through that rule. The column was the one that was missed
first time round: the rows were ordered by the thing's own date and labelled with ours, which is the
single worst version of this — a number on screen contradicting the order it is there to explain. `updated_at` keeps the sweep, the cache key and the debugging, and appears in no
answer to a user — the one exception is `container_info`, which names the day something was copied
here _as well_, and only for a container that is mirrored, because for that container it is a
different fact rather than the same one twice.

**The index stores the answer rather than computing it.** `search_document` gains `shown_created_at`
and `shown_updated_at`, resolved at index time. Every date filter and the wordless ranking read them,
and a `coalesce` in the `where` would have been an expression index that two databases — Postgres and
the desktop copy's PGlite (ADR 0061) — have to spell identically or one of them scans. Container
listings do coalesce in the `order by`, because those two sorts have never had an index of their own:
a level is found by `container_parent_sort_idx` and ordered within the parent.

**Two filters, not one.** The search query gains `createdFrom`/`createdTo` beside `from`/`to`, and the
search panel a second date pill. The two are asked together — everything written in March, edited
since April — and a mode on one control could not express that.

**The mirrors say what they know, and nothing more.** A chat message: sent, and edited if it was. A
room: created upstream, and last spoken in. A mail: sent, and no second date. A conversation: the
first and last of what is in it. A wiki page: its latest revision from the listing, and its **first**
revision fetched once when its text is first stored — MediaWiki refuses `rvlimit` on a multi-title
query, so that is one request for one page, asked once, because the day a page was created cannot
change. An attachment takes the date of the message it arrived in. Everything a person makes here
leaves both null.

**The write is guarded like every other mirror write.** A pass that learnt nothing writes nothing: the
dates are compared as instants and not as strings, because MediaWiki writes `2019-03-04T11:00:00Z` and
the platform reads its own column back as `2019-03-04T11:00:00.000Z` — a string comparison would
rewrite every page in the window on every pass, which is the self-triggering loop this repository has
already been caught in twice.

## Consequences

**A backfill, in the migration.** A mirror only rewrites what upstream says has changed, so a room
nobody has posted in since 2019 is never touched again and its messages would have kept the afternoon
they were imported for ever. `0005_source_dates.sql` therefore reads what the plugins already stored
in `config` and writes the columns for every existing row: chat messages from `at` and `editedAt`,
mail from `date`, wiki pages from `editedAt`, conversations and rooms rolled up from their children,
rooms nobody has opened from `lastAt`, and attachments from the message above them. Measured on the
development instance: 11,225 chat messages, 310 conversations, 512 rooms, 77 mails, 18 wiki pages and
75 attachments, in 2.3 seconds.

**A restore keeps them.** `POST /api/containers` takes both, the way it takes an id (ADR 0045), so the
snapshot carries them and a restored copy is not dated by the restore.

**The upstream half is still not asked.** The search panel goes on declining to ask an upstream when a
date filter is set — but for a different reason now, and a smaller one: the filter is a question about
the thing, which several upstreams can answer, and `searchUpstream` simply has nowhere to put a range.
That is a door left open, not a decision.

**A date can now disagree with the tree.** A folder sorted oldest-first can put a message from 2019
above a document written here last week, which is correct and will look wrong to somebody who has only
ever seen the import order. Nothing hides it: the two dates are both on the wire, and a mirrored
container says which kind it is by having them at all.
