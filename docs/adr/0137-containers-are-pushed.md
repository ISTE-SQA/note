# 0137 — Containers are pushed, not asked for

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-07
- **Follows:** [ADR 0134](0134-the-feed-carries-the-container.md), [ADR 0135](0135-a-container-read-is-a-query.md), [ADR 0136](0136-a-first-copy-is-asked-of-the-acl.md)
- **Supersedes in practice:** the `containerChanged` nudge, which stays on the wire for the plugin API

## Context

Three ADRs in a row removed reasons to ask the server about a container: the feed carries the row
(0134), the desktop answers reads from its own table (0135), and a first copy is one paged question
(0136). What remained was the asking itself.

`containerChanged` is the shape of the old design in one frame. It says that _something_ about a
container changed and nothing about what, so the only thing a receiver can do with one is send a
request. Three places in the shell did exactly that, each with a fifty-millisecond debouncer, because
changes do not arrive one at a time — a mirror pass finishing, a bulk move, a workflow writing its
results. The measurement that produced those debouncers: **25 renames were 25 requests in every open
window**, and 25 creations into one folder were 25 listings _of that folder_, each throwing away what
the last had fetched.

A debouncer makes that one request instead of 25. The right number is none.

## Decision

**One frame out per connection, batches of rows back, and every later change in the same shape.**

- client → `sync/containersSince { since }`;
- server → `sync/containers { rows, removed, documents, watermark, complete }`, repeatedly.

`since: 0` means "I hold nothing" and is answered from the ACL-scoped scan (ADR 0136); anything else
is a watermark and is answered from the change feed (ADR 0124). **Which of the two applies is the
server's decision**, because a client is not in a position to know: one is scoped by what the reader
can read, the other by the instance's clock.

A change to any container is then pushed to every open connection that may read it, as the same
frame. So a receiver has one code path and never has to know whether a row arrived because it asked.

### Backpressure, which this codebase had never had

`grep bufferedAmount packages/` returned nothing before this. Every send was fire-and-forget, and that
was safe because the one high-rate producer was a human typing. A server fanning a whole workspace out
over the same socket ends that: with no bound, the entire copy goes into the send buffer as fast as
the loop can run, and every CRDT delta queued behind it waits for the buffer to drain.

**The push waits for the peer to acknowledge each frame**, using the WebSocket protocol's own ping —
the pong is returned only once the peer has read everything sent before it, so what can sit in front
of a live frame is one batch rather than a workspace. This first shipped as a 64 KiB `bufferedAmount`
ceiling, which measured afterwards turned out to do nothing at all; see _The bound is an
acknowledgement_ below for the numbers and why.

It is deliberately **not** a two-lane send queue, which is what this was first sketched as. Live
frames are sent synchronously by their own paths, so the only thing that can delay one is bytes
already handed to the socket, which is exactly what the ceiling bounds. A queue would add a scheduler
to achieve what arithmetic achieves.

### Per reader, not per subscriber

`permission` belongs to the reader, so a container push cannot encode one frame for everybody the way
`fanOutUpdate` does with a CRDT delta. It groups by user — one ACL resolution per account, not per
socket, as the nudge fan-out already did — and two people looking at the same container are sent two
different rows.

### Every instance, not only the one that made the change

Amended 2026-09-08. The push began wired to `ContainerService.onChange`, which is an in-process
emitter, and iterated the **local** connection registry. What crossed the Redis bus was the older
`containerChanged` nudge, not the row — so at two replicas a reader attached to the instance that did
not make the change would have been told something changed and never sent what it changed to.

That was invisible rather than harmless. `server_replicas` defaults to 1, and while the shell still
reacted to the nudge by re-fetching, a nudge was enough. Since reads come out of the client's own
store (ADR 0135) it is not: the row **is** the delivery. A browser would have shown the old title
until it reconnected, and a desktop copy until its next backfill pass — hours.

The fix is the second half of the same fan-out the hub already does for presence and CRDT updates:
the bus never delivers to its own publisher, so `SyncHub.onContainerChanged` is exactly the remote
half and the two cannot double each other. The kind is narrowed rather than cast on the way through —
a rolling upgrade means the publishing instance need not be this build, and a kind this one has never
heard of is not something it can decide a push for.

### What a client must not do with a pushed row

The server sends a row to everyone who may read it, which is not the same set as everyone who wants it
in memory. The shell keeps a row it already knows, or one whose level is open, and ignores the rest; a
level opened later is listed, and the listing carries it. A parent that is merely _known_ still learns
it has something in it, so a collapsed row grows a chevron.

## Consequences

The desktop asks on every welcome, including a reconnection — which is exactly when a copy has fallen
behind and does not know by how much — and writes the watermark per batch, after the rows, so a
dropped connection costs a repeat rather than a gap.

**And it writes its own watermark, not the walk's** — corrected the same day, because the first
version shared the walk's line and that was a hole rather than a saving. `backfill.watermark` means
"every container up to here is here **in full**": its row, its §5 text projection, its blob listing,
its bytes. This push copies rows and adopts documents; it fetches no projection and no blob and was
never meant to. Sharing the line meant a running app pushed the rows, wrote the walk's watermark to
the server's clock, and the walk's next pass asked the feed what had changed since _that_ and was told
nothing — so the bodies were never fetched. Offline search did not find those containers and their
pictures did not draw, on a copy that said it was complete. Nothing failed; the pass was told there
was nothing to do. The push now keeps `push.watermark` and reads the walk's only as a **floor**, which
keeps the good half — a copy filled over HTTP is not sent again — at the cost of the walk re-fetching
rows the push already delivered, which is idempotent and bounded. See `store/watermarks.ts`.

The shell loses `reconcile`, both debouncers and every refetch they scheduled. A rename is a map
write, a move is a relink by `compareSiblings`, a deletion is `forget`, and all three are synchronous
— which is what the old code wanted and said so about deletion alone.

**A newer client against an older server is safe**, and this was checked rather than assumed: an
unrecognised frame is answered `{code: "bad_frame"}` and the socket stays open, so the desktop falls
back to its HTTP walk and the shell logs one warning per connection.

### The bound is an acknowledgement, and the first attempt at it did nothing

This shipped watching `WebSocket.bufferedAmount` against a 64 KiB ceiling, on the reasoning that
whatever is in the send buffer is what a keystroke has to get behind. **Measured afterwards, that
number never moved.** A five-megabyte copy to a client on a 100 KB/s link took 51 seconds; across the
whole of it `bufferedAmount` read `0` and the loop never waited once — while a `ping` on the same
socket took **35 seconds** to come back, against 5 ms on an idle one. Another socket was unaffected
throughout, so it was this socket's backlog and nothing else.

`bufferedAmount` counts what the _server process_ has queued, and it had queued nothing: the kernel's
send buffer accepted every write. Megabytes sit there, beneath anything the library exposes, and only
once the kernel pushes back does Node begin to buffer and the number begin to mean something. On
loopback that threshold is several megabytes. The ceiling was not wrong about the goal; it was
measuring the wrong queue, and on a fast link — where the copy is database-bound at about 2,000
rows/s and never fills anything — it had nothing to measure at all, which is why it looked fine.

So the loop asks the **peer**: after each frame it sends a WebSocket ping and waits for the pong,
which is returned only once the peer has read everything sent before it. That is a genuine end-to-end
acknowledgement, in the protocol every client already implements, so there is nothing to negotiate and
no older peer that can fail to answer. What can be ahead of a live frame is one batch instead of a
workspace.

|                                                | worst live-frame delay during a copy | copy time |
| ---------------------------------------------- | ------------------------------------ | --------- |
| 64 KiB `bufferedAmount` ceiling, 100 KB/s link | **35.4 s**                           | 51.7 s    |
| ping/pong acknowledgement, same link           | **2.2 s**                            | 54.6 s    |
| ping/pong acknowledgement, loopback            | 1.4 ms (idle: 0.7 ms)                | 4.6 s     |

The cost is one round trip per batch, which is free on a fast link — the loopback copy is unchanged —
and about three seconds spread over a copy on a link with 50 ms of latency. The remaining 2.2 s is a
batch of 200 rows in flight on a link that carries 100 KB a second; it is a number that can be chosen
now, which is what the ceiling was never able to offer.

**It found a real bug in the watermark.** `ChangeFeed.now()` took the lowest of three sides on the
reasoning that a watermark is one promise about all of them — but a side constrains that promise only
where it is _unsettled_, and the code conflated that with a side's **maximum**. On the development
instance `crdt_update` peaked at 454,892 while `container` was at 645,726, because nobody had edited a
document in a while: nothing was wrong, there simply are no document revisions in that range, and yet
every reader was told it stood 190,000 revisions back. Harmless while the only consumer polled a feed
and re-read a range it already had; not harmless once the server pushes, because a client reconnecting
with such a watermark was sent its whole workspace again, every time. A fully settled side answers
`Infinity` now — it constrains nothing, the same reasoning already applied to an empty one — floored
by the highest number that exists anywhere.

**The plugin API keeps the nudge.** `onChanged`'s shape is a published contract, and the word —
created, moved, restored — is the part a row does not carry: a row says what a container is now, not
how it got there. The server sends both.

### Verified in a browser, not only in tests

The integration test proves the server sends the frame and the unit test proves the store applies one;
neither proves they are the same frame. Driven with Playwright against the running instance, a rename,
a creation and a deletion made entirely server-side each reached the sidebar with **zero** requests
from the shell.

### Not done here

Reads from the shell's own store — paging, ordering and filtering a level out of memory rather than
asking for it — are still HTTP, and deliberately: the browser holds no first copy, so its store is
filled by what it fetches and kept current by what is pushed. Giving it the full query surface means
either pushing the whole workspace on every page load or persisting one in the browser, and neither
has been measured yet.
