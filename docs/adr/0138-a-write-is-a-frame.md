# 0138 — A write is a frame

- **Status:** accepted
- **Date:** 2026-09-07
- **Follows:** [ADR 0135](0135-a-container-read-is-a-query.md), [ADR 0137](0137-containers-are-pushed.md)
- **Related:** [ADR 0043](0043-an-unsendable-message-waits.md), [ADR 0046](0046-structure-with-no-server.md)

## Context

Reads stopped being requests. A container read is answered from the client's own store (0135) and the
rows arrive without being asked for (0137), which left the shell holding two transports for one
conversation: a socket carrying everything the server says, and a `fetch` for everything the person
does. One connection, one credential, and one place where "is there a server" is answered was the
whole of the remaining argument — a write should not need a handshake, an `Authorization` header and a
trip through the browser's connection pool to say something the socket is in the middle of saying.

`serverErrorSchema.replyTo` has been in the protocol since milestone 0, documented as echoing "the id
of the client message that caused it". Nothing had ever sent one, because nothing had ever sent a
client message with an id.

## Decision

**`request` out, `response` back, correlated by an id the client owns.** `cancel` withdraws one.
Errors keep using `replyTo`, which is now populated.

**The server dispatches through `app.inject`.** A socket write goes through the same hooks, the same
schema validation, the same rate limiter and the same ACL as the identical HTTP call, because it _is_
the identical HTTP call with the network taken out. The alternative — a table mapping frame types to
service methods — is a second copy of the routing layer that would be one merge away from disagreeing
with the first about who may do what, and it would need an entry adding for every route anybody wrote
afterwards. The credential is replayed as a bearer header rather than trading on having said hello
once, so a socket whose token has lapsed is refused here exactly as it is over HTTP.

**Four bounds, three of them in the protocol so a doomed frame is refused by the schema:**

| Bound                           | Why                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| no `GET`                        | reads are local; the ones left are the large ones HTTP carries without being asked    |
| no `/api/auth/*`                | those establish a session and read an httpOnly refresh cookie a socket does not carry |
| no answer over 256 KiB          | a write that answers with that much is a read wearing a verb                          |
| 16 calls in flight, then `busy` | a queue on a connection hides that writes are outrunning the server                   |

**Cancellation is cooperative, and the frame says so.** `inject` has no abort, so `cancel` drops the
_answer_ and a write that has already committed stays committed. That is weaker than closing an HTTP
connection and it is acceptable here for a specific reason: the long cancellable calls were reads, and
reads are not on this channel. Cancelling a write has never meant undoing it.

## The rule that keeps one create from being two

The client falls back to `fetch` when the socket cannot carry a write. **It may only do that when the
frame was never dispatched.** A socket that dies after the frame leaves, silence past the timeout, or
a server that failed part way through all mean the write may already have committed — and a fallback
would be a second container nobody asked for. So `SocketUnavailable` carries `retryable`, true only
for a socket that was not open and for the server refusals that happen before anything runs (`busy`,
`unauthorized`, listed explicitly on both sides because the distinction is not visible in the frame).
Everything else surfaces to the caller as the same "cannot reach the server" a failed `fetch` gives,
and a person retries deliberately or does not.

Every way a socket ends breaks the writes it was carrying. The first version only did this for the
socket that dies without saying so; a graceful close — a server restarting, a lid closing — left a
write waiting for its own thirty-second backstop while the shell was already reconnected and healthy.

## The desktop keeps writing through its origin

**Not a caution, a shorter path.** In the desktop app a window's `/api` request already ends at that
machine's `LocalOrigin`, which is what applies a write to the copy and queues it in the outbox when
there is no server (0043, 0046). Carrying the same write over a socket that ends in the same process,
to hand it back to that origin, is a longer route to the same place — and one that would have to grow
its own copy of the offline write path to get there. The origin _is_ the desktop's local write
transport; this channel is for the case where a write really does cross a network.

The gateway still refuses such a frame explicitly, addressed to the window that sent it, and drops a
`response` that arrives unasked-for. That is the part worth having on its own: everything the gateway
does not recognise is forwarded upstream and returned through `toWindows`, which is a **broadcast** —
so a forwarded write would have its answer delivered to every open window, resolving whichever promise
held the same id in each of them.

## Consequences

- A browser write costs no connection setup and cannot be answered by a transport that thinks it is
  online when it is not: the socket's own liveness is the answer.
- The rate limiter needed `request.ip` threaded into `inject`, which reports loopback for everything.
  Without it a socket write and the same person's HTTP write land in two buckets and one account
  quietly gets twice the write budget. Not observable in a loopback test, which is why it is a comment
  rather than an assertion.
- The outbox is untouched. It queues HTTP calls, which is what the desktop still makes.
- A route added tomorrow is reachable over the socket without anybody remembering to add it, and
  refused over the socket by the same schema that refuses it over HTTP.
