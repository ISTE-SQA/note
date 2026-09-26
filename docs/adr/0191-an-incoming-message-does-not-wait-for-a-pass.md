# 0191 — An incoming chat message does not wait for a pass

- **Status:** superseded by [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0069](0069-a-socket-says-which-room-to-read.md), [ADR 0154](0154-every-room-gets-its-newest-page.md)

## Context

Messages from RocketChat often reached Note about three minutes late. The socket was not the cause:
on the dev stack a message posted upstream was in Note after about 650 ms.

The cause was the mirror's queue. Everything that wrote for one account ran in one queue, one piece of
work after another, and a realtime event went to the back of it. RocketChat allows ten calls a minute
per REST endpoint, and the service waits that limit out rather than failing. So whatever was ahead of
an event could take minutes:

- **A full pass**, every 15 minutes and on every reconnect, ended by asking `users.info` about every
  person the account had seen. Forty people is three minutes, and the pass held the queue throughout.
  Once an hour it also re-read every opened room through `chat.syncMessages`.
- **Fetching a room's whole history** held the queue for the entire fetch, for every room on the account.
- **The first page of each unopened room** was a turn of its own, repeated on every pass for a room
  whose fetch kept failing.

A test with a fake server reproduced both the first and the second: with a pass stalled on its people,
or with another room's history being fetched, a message delivered by an event was not stored.

## Decision

**Only writing messages holds the queue, and waiting people go first.**

1. **Two lanes** (`serialize` in `service/mirror.ts`). `now` is an event, a room being opened, a search
   hit. `later` is a pass and the first pages it queues. The next turn is always a `now` turn if there
   is one. A turn is never interrupted.
2. **A pass is many turns**: the listing, then one turn per room. An event that arrives mid-pass waits
   for one room's read. Each room turn reads its container again, so a room the event has just read is
   not asked again.
3. **Faces, people and the server's settings run in a line of their own** (`meetSpeakers`). They write
   no message. An event's read stores its messages in its turn and meets new speakers after it.
4. **An import collects outside the queue and writes in one turn.** If the room's mark moved while the
   pages were fetched, the room was read meanwhile, so the writing turn first asks for what has happened
   since the collected mark. Those messages would otherwise be discarded with the rest.
5. **First pages run one room after another in their own line**, each writing in a `later` turn, and
   skip a room somebody has opened in the meantime.

## Consequences

- An incoming message waits for at most one turn: one room's read, or one import's writing. The worst
  remaining case is the rate limit itself. After a pass has spent the `chat.syncMessages` budget, an
  event waits for RocketChat's window to reopen, under a minute.
- A status or a face can lag a message by the length of a people refresh. Nothing reads those in order.
- Two imports of the same room can collect at the same time. Their writes are still turns, so the later
  one wins whole, as before.
- A message sent from Note while its room is being imported is kept: its read-back moves the mark, so
  the catch-up includes it. Adoption itself (ADR 0190) still runs outside the queue, as before, so one
  that lands during the writing turn can still race it.
- The tests under "what an incoming message waits behind" hold each kind of slow work with a gate. Each
  fails with the old queue, and the catch-up test fails without the catch-up.
