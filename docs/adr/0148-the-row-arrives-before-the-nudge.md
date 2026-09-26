# 0148 — The row arrives before the nudge

- **Status:** superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-10
- **Follows:** [ADR 0137](0137-containers-are-pushed.md), [ADR 0141](0141-the-shell-reads-its-own-copy.md)

## Context

ADR 0137 replaced asking with pushing: a container change is sent to every connection that may see it
as a whole row. It kept the `containerChanged` nudge alongside, and said why — `onChanged` is the
plugin API's published contract, and the word for _what_ changed, created or moved or restored, is the
part a row does not carry. What it said about the two together was one sentence: **"the server sends
both."** It did not say in which order, and the code sent them side by side:

```ts
void sync.announceContainerChange(event).catch(…);
void containerPush.announce(event).catch(…);
```

Two fire-and-forget tasks started in the same tick, each doing its own database work before it
reaches the socket — one ACL resolve for the nudge, a full row read per user for the push. The nudge
is the cheaper of the two, so it wins. Measured against the development instance on 2026-09-10, over
a real socket: **the nudge arrived 2–4 ms ahead of the row, every time.**

That was harmless for as long as a nudge meant "go and ask the server", which is what it meant when
ADR 0137 was written. ADR 0141 is what made it a bug. The shell now answers `containers.get`,
`containers.children` and `ctx.container` out of the copy those pushed rows fill — so a plugin
handed a nudge does exactly what the nudge tells it to do, re-reads, and reads **the state the change
replaced**. The row lands two milliseconds later, updates the copy, and wakes nobody: the one
listener that would have cared has already run.

It reached a user as a chat bug. Opening a room in the RocketChat client marks it read — the service
tells RocketChat and then zeroes `config.unread`, both halves deliberately, because the count is the
server's and not ours. The rail draws its badge from that number. So: the count went to zero, the
rail was nudged, it re-listed the level, and it got the row with the old count in it. The badge stayed
up over a room the reader was looking at, and reloading the page was the only thing that cleared it.
Nothing was lost and nothing was logged; the rail was simply told to look one beat too early.

Nor was it about chat. Every plugin that refreshes on `onChanged` had it — the rail was where a human
noticed.

## Decision

**The row goes out first, and the nudge goes out behind it.** Never concurrently.

Both halves of the fan-out do it, because a reader cannot tell which one fed them:

- `http/app.ts`, for a change this instance made — `containerPush.announce` is awaited, then
  `sync.announceContainerChange`;
- `ws/sync.ts`, for one that arrived over the bus from another instance — the same, with the push
  reached through `SyncHub.onContainerChanged`, which now hands its promise back instead of dropping
  it.

Ordering the two sends is enough to order their effects, and that is worth saying rather than
assuming. Both frames go down **one** socket, so the sequence is preserved end to end; and in the
browser both are dispatched from the same `connection.on` fan-out, where `applyPushed` is
synchronous. By the time the nudge listener in `state/plugins.ts` runs, the row that preceded it is in
the copy.

A push that fails does not swallow the nudge. A receiver that re-reads and finds nothing new is where
it was before the row existed; one that is never told at all is worse.

## Consequences

`onChanged` gains a guarantee it did not have and now documents it: **the change is already in this
window when the listener runs.** That is what a plugin author would assume on reading the name, and
it is what makes the nudge useful rather than a trap — the alternative would have been to tell every
plugin to debounce a nudge by an interval nobody can name.

The nudge is now as slow as the push it waits for: one row read per distinct user with a socket open,
where before it was one ACL resolve. Both were already on the same fan-out and neither is on a request
path, so this costs the nudge a few milliseconds and costs the push nothing.

**The regression test is about the interleaving**, not about either frame. `container-push.integration.test.ts`
records `containers` rows and `containerChanged` nudges into one list in arrival order and asserts
that a change produces `["row", "nudge"]` for the container it is about. It was checked by putting the
bug back: reinstated, the list reads `["nudge", "row"]` and the test fails.

### Verified in a browser, not only in tests

The same way ADR 0137 was, and for the same reason — the test proves the server sends two frames in an
order, not that a badge goes away. Driven with Playwright against the running instance, with a real
unread message posted into the development RocketChat: before the change the badge read `1` after the
room was opened and stayed there through every wait, and the container behind it read `unread: 0` all
the while. A second, content-free `PATCH` to the same room — a nudge carrying no news — cleared it,
which is what identified the fault as an early read rather than a lost update. After the change the
badge clears on the click.

### Not done here

The nudge itself. It stays exactly as ADR 0137 left it: a published contract, carrying the one thing
a row does not. When a plugin API version can carry the row, `client/src/state/plugins.ts` is where
that changes, and this ordering rule retires with it.
