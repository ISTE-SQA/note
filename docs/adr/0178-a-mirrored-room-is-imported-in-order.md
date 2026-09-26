# 0178 — A mirrored room is imported in order, and never backfilled into

- **Status:** superseded by [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Amends:** [ADR 0154](0154-every-room-gets-its-newest-page.md) — the newest page is now the whole
  of what an import writes, and reaching further back is a re-import rather than a page
- **Supersedes the backfill half of** [ADR 0023](0023-a-mirror-lists-by-itself-and-fetches-when-asked.md)

## Context

A room with 8,281 mirrored messages stopped showing new ones. The message was in the room — search
found it, a notification had fired for it — and the transcript did not draw it. Clicking the search
hit hung for six seconds and then opened the message in a tab of its own.

Both symptoms were one cause, and it took two decisions that are each correct on their own.

**The mirror appends.** `createContainer` has no position; a container is appended after its
siblings, and the fractional index it gets is a `fractional-indexing` key — an opaque string with
invariants, not something a timestamp can be encoded into. Backfilled history is therefore written
_after_ the newer messages that were mirrored first, which `mirror.ts` knew and said out loud:

> Created now, so a page of old messages lands after the newer ones in the tree's own order. The
> conversation sorts by when things were said and is unaffected; putting them back in place would be
> one move call per message for a row order nobody reads.

**The transcript read the whole room.** `Conversation.vue` paged every child — twelve pages of two
hundred — and sorted them by timestamp in the browser. That is what made the sentence above true.

The twelve-page cap is where they met. Measured on the instance that reported it:

```
child #0      2026-07-21   the first pass wrote the newest page first
   ...        descending
child #2399   2022-09-06   the cap cuts here
   ...        nine years of backfill, walked backwards
child #8199   2017-11-15   the start of the room
child #8200+  2026-07-21 → 2026-09-15   live messages, appended at the end
```

Everything said since the mirror was set up sat _behind_ nine years of backfill, past the cap, unread.
The conversation could only sort what it had read, and what it had read was chosen by an order that
has nothing to do with time. Neither half is wrong by itself. Together they hid two months of a room.

No paging direction fixes it, and that is the part worth keeping: `dir: "desc"` returns the last 2,400
children, which is the 2017 tail plus the live messages; `sort: "created"` is the container's write
time, which is the same order again. The key the transcript needs is the message's own timestamp, and
no order the children API can offer is that key.

## Decision

1. **A room's messages are written in ascending time order, so tree order _is_ chronological.** Every
   message is still appended — nothing gains a position, no move is called — because the import is
   ordered before it is written rather than sorted after.

2. **A room is imported, not backfilled into.** One pass writes the window the account asked for
   (`recent`, 100 by default). Reaching further back is a **re-import**: the mirrored messages are
   dropped and the room is written again, ascending, with the larger window. There is no operation
   that inserts an older message beside a newer one, because that operation is what broke the order.

3. **Live messages keep appending**, which stays chronological on its own: a message that has just
   been said is newer than everything already stored. `chat.syncMessages` already answers in time
   order and the source sorts each page ascending before it is written.

4. **A plugin service may destroy the children it mirrored**, through `POST /api/containers/:id/discard`
   naming the types to drop. Scoped to the types the calling plugin declared, by the same rule that
   governs `by-type`.

5. **Scrolling up is not an import.** The top of a transcript offers to import more history; it does
   not silently fetch it. A reader pulling on a scrollbar is not consent to read a company's RocketChat
   back to 2017, and §7.7 has always said so — what changed is that the offer is now visible instead of
   being made on the reader's behalf.

## Why the discard is a destroy, and its own route

A soft delete is an offer to change your mind. Nobody can change their mind about this: the rows are a
copy of somebody else's system, the mirror is about to write the same conversation again, and the
trash's week of retention would mean a second copy of the room sitting in a listing nobody asked to be
shown — 8,281 entries, for one room.

It is a route of its own rather than a flag on `DELETE /api/containers/:id` for the reason
[ADR 0122](0122-a-restore-is-a-merge-not-a-rollback.md) gave the purge its own: the desktop's offline map
answers per **route name**, `containerDelete` is `outbox`, and a destroy that replays off a queue
cannot be taken back. `containerDiscardCreate` is `server`.

It is not `purgeSubtree` with a flag either. A purge stops at anything still alive under the row it is
deleting, because there it is clearing a region somebody trashed and a live descendant belongs to
somebody else; a discard takes the subtree whole, because a message's uploads are the message's. They
disagree about the one question that matters, and a flag would let a caller ask for the wrong answer.
What they share — the links detached, the tree documents told, the blobs dereferenced, the tombstones
written inside the delete's own transaction ([ADR 0125](0125-a-copy-is-not-a-census.md)), the
events emitted — is one private method both call, so that the promise the tombstones make still has
exactly one place that can break it.

## Consequences

- **Existing mirrored rooms are wrong until they are imported again**, and there is no repair short of
  that: the order is not recoverable from the rows, because the information that would fix it is the
  order they should have been written in. Re-importing is offered per room and per server.
- **A room holds its window, not its history.** The default is the newest 100 messages per channel.
  Full history is a deliberate act, and a slow one — RocketChat allows ten calls a minute per endpoint
  per account (ADR 0154), so 8,000 messages is forty pages and the better part of an hour behind the
  rate limiter.
- **The transcript can page.** This is what [ADR 0179](0179-a-transcript-is-a-window-around-an-anchor.md)
  needs and could not have had: with tree order chronological, keyset paging over children means
  "the newest page", "the page before that", and — for a search hit — "the page around this message",
  each one two requests regardless of how far back it is.
- **A message that arrives out of order is drawn out of order**, until the room is imported again. The
  only way that happens is an upstream clock moving backwards; the transcript sorts the window it holds,
  so the visible cost is bounded by the window.
