# 0178 — A transcript is a bounded window around an anchor

- **Status:** accepted
- **Date:** 2026-09-16
- **Builds on:** [ADR 0177](0177-a-mirrored-room-is-imported-in-order.md) — tree order is chronological,
  which is what makes every query below answerable

## Context

Three complaints about one component, and they turned out to be the same shape.

- **Scrolling up never let anything go.** `Conversation.vue` drew the newest `shown` messages of the
  room and `shown` only ever grew. Reaching the top of a long room meant every `MessageRow` in it was
  mounted at once — its avatar, its reactions, its attachments, and for an embed a whole plugin
  instance inside a shadow root. Nothing was ever released short of leaving the room.
- **Opening a room read the whole room.** Twelve requests of two hundred children, sorted in the
  browser, on every open _and on every incoming message_ — the change subscription reloaded. On the
  room that reported it, 8,281 messages, that was forty-two requests to draw one new line.
- **A search hit took six seconds and then gave up.** Revealing a message widened the window to
  include everything between it and the newest message, waited for all of it to arrive, and then
  scrolled. For a hit 5,881 messages back that is 5,881 rows mounted and measured before the reader
  sees anything — and when the message was past the read cap, the six seconds were a `settles`
  timeout expiring on a message that was never going to be in the array, after which the shell opened
  it in a tab.

The three share a premise: **the component held the room, and drew part of it.** Every one of these is
what that costs when the room is big.

## Decision

**The transcript holds a bounded window and draws all of it.** What is mounted is what the reader can
see; paging one way drops rows off the other end. `MOUNTED_MAX` is 200, four pages of 50.

1. **Opening a room reads one page** — `dir=desc&limit=50`, the newest page, reversed. Not the room.
2. **Reaching an end pages towards it**, and trims the far end. Scroll position is held by measuring
   from the end nothing is being inserted at.
3. **Revealing a message loads the window around it** — one request for the page before it, one for
   the page after, by keyset. Two requests, at the same cost however far back the message is.
4. **A message that arrives is spliced, not reloaded** — but only when the window is at the present.
   A reader who has paged back into last year does not get today's chat appended underneath.
5. **Leaving the present is said out loud.** A "jump to the present" button appears exactly when the
   window no longer reaches the newest message, because once rows have been dropped off the bottom
   there is no amount of scrolling that gets back.

## Why this is not a virtualiser

The obvious implementation is the usual one: keep the whole list, mount a slice, and size spacers from
estimated row heights. It was rejected, and the reason is in this component's own history.

**A message's height is not known when it is mounted.** An attachment loads, a picture decodes, an
embedded container mounts a plugin in a shadow root two async hops later. `Conversation.vue` already
carries three separate mechanisms for this — `pinned`, the `ResizeObserver` on the reel, and
`readerAt` — and every one of them exists because a height arrived late and moved the view. The
comments on them are measurements: 1,283px short on a DM with eleven embeds; 733px short on a room
with one screenshot in it.

A virtualiser has to place the rows it is _not_ drawing, which means guessing those same heights, and
every wrong guess is a scroll jump. It would be fighting the pin for the same pixels.

Dropping rows instead of estimating them means **nothing is ever placed by arithmetic**: every row on
screen is a real box the browser measured, and the existing machinery keeps working unchanged.

The trade is the scrollbar, which describes the window rather than the room. That is what every chat
client of this shape does, and it is the honest one — a scrollbar over a decade of history is not a
control anybody can aim.

## Consequences

- **The cost of a room is flat.** Opening one is one request and at most 200 rows whether it holds
  fifty messages or fifty thousand. An incoming message is one container read.
- **Two kinds of child are not drawn.** A thread reply belongs to the panel, as it always did; and a
  message mirrored because somebody clicked a search hit (`viaSearch`, ADR 0062) is left out
  entirely. It is written _now_ however old it is, so it sits at the end of the tree's order — drawing
  it would put a message from 2023 under today's, which is ADR 0177's fault in miniature. It stays
  reachable the way it was always meant to be: by its own id, in its own tab.
- **Scrolling up stops at what was imported**, and offers to import more rather than fetching it.
  ADR 0177 has the reasoning; the visible half is here.
- **A reveal can still fail**, and should: a message that is not a child of this room, or one an
  import has discarded, returns `undefined` and the shell opens it in a tab. What has gone is the
  six-second wait before that happens.
