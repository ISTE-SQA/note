# 0138 — Four container writes travel as frames on the socket, and an error frame means nothing ran

- **Status:** accepted
- **Date:** 2026-09-07
- **Related:** [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)

## Context

Container rows reach a browser without being asked for ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)), which left the shell with
two transports for one conversation: a socket for everything the server says and a `fetch` for
everything the person does. One connection, one credential, and one place where "is there a server"
is answered was the remaining argument for moving the hottest writes onto the socket.

`serverErrorSchema.replyTo` had been in the protocol since milestone 0, documented as echoing the id of
the client message that caused an error. Nothing had ever sent a client message with an id.

## Options

- **Carry any method and path, dispatched with `fastify.inject`.** Built first and withdrawn. It could
  not drift from the routes, but it made every write route on the instance reachable over a second
  transport to save a connection setup on four of them, and it kept needing HTTP patched in: `inject`
  reports loopback, so the rate limiter had to be handed the socket's address by hand or one account got
  two budgets, with request ids, audit lines and tracing the same problem waiting.

## Decision

**`request` out, `response` back, correlated by an id the client owns.** `cancel` withdraws one.
Errors use `replyTo`.

**Four operations, named in the protocol** (`socketWriteOps` in `@note/protocol`): `containerCreate`,
`containerUpdate`, `containerMove`, `containerDelete` — the writes the shell makes constantly, where a
person is waiting and the connection is open. The names are the route catalogue's own. **Everything
else stays on HTTP**; adding an operation is a deliberate act with a schema and a test.

**The server dispatches through a registry** (`ws/writes.ts`), not the router, and shares with the HTTP
route everything that could drift:

| concern         | shared how                                                                     |
| --------------- | ------------------------------------------------------------------------------ |
| validation      | the same zod objects from `@note/protocol`                                     |
| the ACL         | inside `ContainerService`, which takes an actor; the route checks nothing more |
| the error shape | `answerFor`, the error handler's `AppError` branch (`http/error-handler.ts`)   |

What is the registry's own is a per-connection rate limit (`ws/requests.ts`), and the credential's
expiry, checked per call because the socket authenticated once at hello.

### The rule that keeps one create from being two

**An `error` frame means nothing ran. A `response` frame means it ran** — whatever its status, a
refusal included. Every check happens before `run`, and `run` is the only thing that touches state. So
the client (`viaSocket` in `lib/api.ts`) **falls back to `fetch` on an `error`** with no chance of
writing twice. The only non-retryable failures are local: a socket that died with the frame already
sent, and silence past the timeout — those are reported as "Cannot reach the server" and a person
retries deliberately.

**Every way a socket ends breaks the writes it was carrying**, a graceful close included.
**Cancellation is cooperative**: `cancel` drops the answer; a committed write stays committed.

### The desktop writes through its origin

In the desktop app a window's `/api` request already ends at `LocalOrigin`, which applies a write to
the copy and queues it in the outbox when there is no server ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)). Carrying the write
over a socket that ends in the same process would be a longer route to the same place. So the shell
does not use the socket for writes there (`state/auth.ts`), and **the gateway refuses a `request`
frame** with an `unsupported` error addressed to the sending window, and drops a `response` nothing
asked for — anything forwarded is returned through `toWindows`, a broadcast, which would resolve
whichever promise held the same id in every window.

## Consequences

- A browser write costs no connection setup, and cannot be answered by a transport that thinks it is
  online when it is not.
- **The socket's write budget is a second bucket of the same size as HTTP's**, per connection. A caller
  splitting across both could spend twice — bounded and visible. If it ever matters, the fix is one
  store both consult.
- The outbox is untouched: it queues HTTP calls, which is what the desktop still makes.
- Cooperative cancellation is acceptable because reads are not on this channel: the long cancellable
  calls were reads. Putting one here would need a real cancel.
