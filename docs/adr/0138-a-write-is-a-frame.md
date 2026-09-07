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
whole of the remaining argument.

`serverErrorSchema.replyTo` has been in the protocol since milestone 0, documented as echoing "the id
of the client message that caused it". Nothing had ever sent one, because nothing had ever sent a
client message with an id.

## Decision

**`request` out, `response` back, correlated by an id the client owns.** `cancel` withdraws one.
Errors keep using `replyTo`, which is now populated.

**Four operations, named in the protocol.** `containerCreate`, `containerUpdate`, `containerMove`,
`containerDelete` — the writes the shell makes constantly, where a person is waiting and the
connection is already open. The names are the route catalogue's own, so each greps straight to the
HTTP call it stands for. Everything else the client does — every administrative route, every setting,
every share, and the other fifty-one write routes — stays on HTTP.

**The server dispatches through a registry** (`ws/writes.ts`), not through the router. What that
shares with the HTTP route is everything that could drift:

|                 |                                                                                 |
| --------------- | ------------------------------------------------------------------------------- |
| validation      | the same zod object out of `@note/protocol`, not a copy of it                   |
| the ACL         | inside `ContainerService`, which takes an actor; the route checks nothing extra |
| the error shape | `answerFor`, the error handler's own `AppError` branch, extracted               |

What is genuinely the registry's own is a per-connection rate limit, and it says so where it is
applied.

## What this replaced, and why

The first version of this ADR carried a **method and a path** and dispatched them with
`fastify.inject`, which runs the real route stack in-process and therefore cannot drift from it. That
argument was sound and the design was still wrong, for two reasons that only became clear written
down:

- **It was a far wider door than anything needed.** Every write route on the instance became reachable
  over a second transport with its own bookkeeping, to save a connection setup on four of them.
- **It was HTTP-shaped, and kept needing patching to stay that way.** `inject` reports loopback for
  every request, so the rate limiter — which keys on address plus token hash — had to be handed the
  socket's real address by hand or one account silently got two write budgets. That was one
  cross-cutting concern; request ids, audit lines and tracing were the same shape of problem waiting.
  A synthetic HTTP request is a reasonable thing for a test to build and an odd thing to put on a
  production path.

The drift the router was protecting against turned out to be small, because the handlers it stands in
for are one line each onto a service. Adding an operation is now a deliberate act with a schema and a
test, which is the property that was actually wanted.

## The rule that keeps one create from being two

**An `error` frame means nothing ran. A `response` frame means it ran** — whatever status it carries,
a refusal included. Every check happens before the registry's `run`, and `run` is the only thing that
touches state, so the two are genuinely exclusive rather than nearly so.

That is what lets the client fall back to `fetch` on an `error` with no chance of making the write
twice. The `inject` version could not promise it — a dispatch through the router can fail at any point
— so the client carried a list of "codes that mean it did not run", agreed by comment across two
packages. Narrowing the socket to four operations is what made the promise keepable and deleted the
list. The only failures that are _not_ retryable are now local ones: a socket that died with the frame
already gone, and silence past the timeout.

Every way a socket ends breaks the writes it was carrying. The first version only did this for the
socket that dies without saying so; a graceful close — a server restarting, a lid closing — left a
write waiting for its own thirty-second backstop while the shell was already reconnected and healthy.

**Cancellation is cooperative, and the frame says so.** `cancel` drops the _answer_; a write that has
already committed stays committed. That is weaker than closing an HTTP connection and it is acceptable
for a specific reason: the long cancellable calls were reads, and reads are not on this channel.

## The desktop keeps writing through its origin

**Not a caution, a shorter path.** In the desktop app a window's `/api` request already ends at that
machine's `LocalOrigin`, which is what applies a write to the copy and queues it in the outbox when
there is no server (0043, 0046). Carrying the same write over a socket that ends in the same process,
to hand it back to that origin, is a longer route to the same place — and one that would have to grow
its own copy of the offline write path to get there. The origin _is_ the desktop's local write
transport; this channel is for the case where a write really does cross a network.

The gateway still refuses such a frame explicitly, addressed to the window that sent it, and drops a
`response` that arrives unasked-for. That is worth having on its own: everything the gateway does not
recognise is forwarded upstream and returned through `toWindows`, which is a **broadcast** — so a
forwarded write would have its answer delivered to every open window, resolving whichever promise held
the same id in each of them.

## Consequences

- A browser write costs no connection setup and cannot be answered by a transport that thinks it is
  online when it is not: the socket's own liveness is the answer.
- The socket's write budget is a **second bucket of the same size** as HTTP's, per connection. A
  caller splitting across both transports could spend twice — bounded, visible, and preferable to
  reaching into `@fastify/rate-limit`'s private store for a factor of two. If it ever matters, the fix
  is one store both consult.
- The socket authenticated once at hello, so the credential's expiry is checked per call here; without
  it a socket would keep writing for up to one heartbeat after its token lapsed, which the identical
  HTTP call cannot do.
- The outbox is untouched. It queues HTTP calls, which is what the desktop still makes.
