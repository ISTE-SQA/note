# 0124 — One clock for the instance, and the one thing it cannot tell you

**Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26; before that accepted, 2026-09-06
**Context:** three observations about the desktop app, in one sentence each: the offline copy seems to
hold more than the server does; the sync at startup puts the server under heavy load on several cores;
and while it does, the app shows nothing except a counter saying nothing is waiting to be sent.
All three were true. They have one cause and two fixes.

## What the walk was doing

`Backfill` copies the instance by asking for the same URLs a client would (ADR 0041). Per container it
asks four things, three of which skip what the copy already holds and is still fresh. The fourth did
not: `document()` called `request()` rather than `fetch()`, so **every launch fetched a full CRDT
snapshot of every container**, twice for anything with children, and the server answered each one by
loading a Loro document out of Postgres and exporting it.

Measured on the development instance:

|                                     |         |
| ----------------------------------- | ------- |
| live containers                     | 54,812  |
| containers with **any** CRDT update | **563** |
| snapshot requests per pass          | ~80,000 |
| listing requests per pass           | ~54,800 |
| one snapshot request, measured      | 47 ms   |

So about 99.3% of the expensive half of a pass constructed and exported an empty document, and the app
did that on every launch. At twelve in flight that is minutes of sustained multi-core work on the
server to discover that nothing had changed.

The copy already knew what it held. It had no way to say so.

## The clock

**`crdt_update.seq` was already the right idea and nobody used it.** Its own comment says why it is a
global `bigserial` rather than per-container: _"so that a reader can ask for 'everything after this
watermark' with one index scan"_. Nothing ever asked.

So: **one sequence, `note_change_seq`, and two tables drawing from it.** `crdt_update.seq` keeps its
primary key and takes its default from the shared counter; `container.rev` is a new `bigint` that takes
its value from the same one. A single number therefore orders every change the platform makes to a
container or to a document, and a reader that remembers one number can ask one question.

**`rev` is set by a trigger, not by application code.** It is only worth reading if it moves on _every_
write to `container`, and more than thirty places update one — the tree reconciler, the document
projection, each of the four mirrors, the sharing service, the trash. A single one forgetting would not
fail anything; it would make a copy quietly miss that container until something else touched it, which
is the worst shape a bug can have. A `before insert or update` trigger cannot be forgotten by the person
who adds the thirty-first. It lives in the hand-written tail of `drizzle/0000_init.sql` beside the
`COLLATE "C"`, because drizzle-kit models neither a trigger nor a sequence's ownership.

**Not a timestamp**, which is the obvious alternative and is wrong. Two transactions can commit in an
order their clocks disagree about, two rows can share a millisecond, and a watermark that is a time is
a watermark that skips whatever landed inside its own resolution. `container.updated_at` exists and is
for people; this is for readers.

## The feed

`GET /api/containers/changes?since=<n>` answers with the container rows and the documents that have
moved past that watermark, filtered to what the account may read, plus the watermark to send next time.

Two details that are decisions rather than mechanics:

- **The watermark is the highest value the answer actually scanned, not the sequence's current value.**
  When either side of the answer is cut short by the limit, the watermark stops at the lower of the two
  frontiers, so nothing between there and the end is stepped over when the reader comes back.
- **Filtering happens after the scan and does not move the watermark.** The clock says what changed;
  the ACL says what this account may see of it. Advancing only by what survived the filter would leave
  an account that can read none of a busy region stuck behind it forever.

`now` — what a reader stores after walking everything — is `max(container.rev)` and `max(crdt_update.seq)`
over **committed** rows, not the sequence's `last_value`. `last_value` counts numbers handed out,
including to transactions still in flight, so a reader storing it would step over changes it could not
possibly have seen.

## What a clock cannot do, said here rather than found later

**It cannot report a removal.** A row deleted outright is not there to carry a `rev`, and no query over
a table can return what is not in it. This is not a detail of this implementation; it is true of every
watermark scheme, and the usual answer — tombstones — is a second table with its own retention problem.

Two things make it tolerable here. Since ADR 0123 **almost every deletion is a soft one**, and a soft
delete is an ordinary update: the row is still there with `deleted_at` set, the trigger has moved its
`rev`, and the feed reports it. What is left is a `link`, a mirror's own delete, and the purge at the
end of the week — and those are caught by a **full pass**, which the walk still does once a day and
which is the only thing that can compare what the copy holds against what the server lists.

**A sequence has gaps and they can commit out of order.** A transaction can take `rev = 100` and commit
after one that took 101, so a reader storing 101 never sees 100. Taking the clock from committed maxima
and reading it _before_ a walk rather than after narrows this; the daily full pass closes it. In
practice a row missed this way is reported by its next edit. This is a copy-freshness mechanism, not a
ledger, and which one it is belongs in writing.

## The copy never forgot anything

`Projection.forget` was written, is correct, and **was called by nothing.** Rows enter the offline index
by being harvested out of any stored answer — mostly listings, which is why the index holds far more
than anyone visited — and a deleted container simply stops appearing in one. Nothing ever revisited the
row already sitting there, and `GET /containers/:id` would not have helped: a soft-deleted container
still answers 200 with the whole body.

So offline search returned things that were gone, and would have gone on doing so for the life of the
copy. That is the "I always get more there" this ADR started from.

It is now called from two places, which is the shape the problem has:

- **The socket**, for a container deleted while the app is running. The frame passes through the main
  process on its way to the window (ADR 0039), so this is the one place that sees it without the window
  relaying it back.
- **The walk's sweep**, at the end of a _complete_ pass, for everything that went while this machine was
  not listening. At the end and not per listing, which matters for a container that **moved**: it is
  missing from the listing it left before it appears in the one it joined, and a per-listing sweep would
  drop it and only sometimes put it back.

Both halves of the copy move together — the offline index and the response cache — because forgetting
one and not the other leaves either a searchable row that opens nothing or a body nothing can find.

## Decision

1. **One sequence, `note_change_seq`**, drawn on by `crdt_update.seq` and by `container.rev`, the latter
   through a trigger.
2. **`GET /api/containers/changes`**, ACL-filtered, watermarked, honest about truncation.
3. **The walk skips a document the peer already holds**, and asks the feed which ones actually moved.
4. **A pass is incremental when it can be**: a watermark, a full pass within the day, and a feed that
   was not cut short. Otherwise it walks.
5. **A full pass every 24 hours regardless**, because that is the only thing that finds a removal.
6. **The copy forgets**, from the socket and from the sweep.
7. **The copy is visible from outside the settings dialog** — the rail's settings tile, which already
   carries the connection dot, says when a copy is running and how far it has got.

## Consequences

- **A launch on a quiet day costs two requests**: the plugin registry and the feed. Measured against the
  running instance: the feed answered `{"rows":[],"documents":[],...}` in **8 ms**, against the tens of
  thousands of requests and minutes of server CPU it replaced.
- **A first copy is unchanged.** Everything the peer is missing is still fetched, which is what makes a
  new installation work and what repairs one that lost a document.
- **A container deleted outright is on the machine for at most a day.** That is the trade the full-pass
  interval buys, and it is adjustable in one constant.
- **The feed is never served from the copy.** A held answer to "what has changed since N" is not a stale
  version of that question, it is a different one — found while writing this, because the URL is stable
  exactly when nothing is changing, which is the launch on which it matters.
- `container.rev` is a `bigint` on every container row and an index over it. On the development
  instance's 58,382 containers that is a few megabytes.
- **The trigger fires on every container write.** One `nextval` per row updated, which is cheap and
  unconditional; the cost is in the same place the benefit is.
