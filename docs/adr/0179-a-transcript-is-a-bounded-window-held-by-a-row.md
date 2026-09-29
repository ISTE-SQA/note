# 0179 — A chat transcript is a bounded window around an anchor, held by a row, and shows a message once its height is known

- **Status:** accepted
- **Date:** 2026-09-16
- **Revised:** 2026-09-16
- **Absorbs:** 0185, 0186
- **Related:** [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0062](0062-a-mirror-can-be-asked-what-it-has-not-fetched.md)

## Context

The RocketChat transcript (`Conversation.vue`) held the room and drew part of it. Every cost of a big
room followed:

- **Scrolling up never let anything go.** The newest `shown` messages were drawn and `shown` only grew;
  reaching the top of a long room mounted every row, embeds included.
- **Opening a room read the whole room** — twelve requests of two hundred children, sorted in the
  browser, on every open and on every incoming message. On an 8,281-message room: forty-two requests to
  draw one new line.
- **A search hit took six seconds and then gave up**: a reveal widened the window to everything between
  the hit and the present, waited for it all, and timed out on messages past the read cap.
- **A long import froze the desktop app.** Every message an import wrote was a change event to every
  window on the room; the composer re-listed every child of the room 200 ms after each creation to look
  for drafts, and on the desktop every page of those listings went through the main process — the thread
  every window's input goes through.
- **Rows moved after they appeared.** A message's files are listed a request later, a picture decodes, an
  embed mounts a plugin in a shadow root two async hops later.

Tree order is chronological ([0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)), which is what makes paging by keyset answerable at all.

## Decision

### 1. The transcript holds a bounded window and draws all of it

`src/lib/window.ts`: what is mounted is what can be seen, and paging one way drops rows off the other.
`PAGE` is 50, `MOUNTED_MAX` 200.

1. **Opening a room reads one page** — `dir=desc&limit=50`, reversed.
2. **Reaching an end pages towards it** and trims the far end.
3. **Revealing a message loads the window around it** — the page before and the page after, by keyset:
   two requests, however far back.
4. **An arriving message is spliced, not reloaded** — only while the window is at the present. A reader
   paged back into last year does not get today's chat appended underneath.
5. **Leaving the present is said out loud**: "jump to the present" appears exactly when the window no
   longer reaches the newest message.

**It is not a virtualiser, and must not become one.** A virtualiser places the rows it is not drawing by
estimated heights, and heights here arrive late — the component already carries `pinned`, a
`ResizeObserver` on the reel and `readerAt` because of it, with measured misses of 733 and 1,283 px.
Dropping rows means **nothing is ever placed by arithmetic**: every row on screen is a box the browser
measured. The trade is a scrollbar that describes the window, not the room — as in every chat client of
this shape.

Two kinds of child are not drawn: thread replies (the panel's), and a message mirrored because somebody
clicked a search hit (`viaSearch`) — written _now_ however old, so it sits at the end of the tree's order;
it opens by its own id in its own tab.

### 2. The reader's place is a row, and pushing at an edge asks for a page

- **The first shown row reaching below the top of the pane, and its offset**, is kept on every scroll and
  re-applied after a page lands and whenever the transcript changes height under a reader not pinned to
  the newest message. Holding the distance to "the end nothing is inserted at" fails once the window is
  full, because every page then drops as many rows as it adds.
- **A wheel, swipe or scroll key towards a reachable end asks for a page**, whether or not anything
  scrolled — a scroller already at 0 fires no scroll event — and every landed page checks the edges again.
- **The pin to the newest message is taken only when the window reaches the present.**

### 3. A row is shown once its height is known

A row entering the transcript is drawn **`invisible` until settled** (`src/lib/settle.ts`): it takes its
real space, so pinning and anchoring work on true heights, and shows once nothing in it is pending — an
unfinished `<img>`, an embed not yet mounted or still showing the skeleton or "Loading…",
`data-chat-pending` from `MessageBody`/`MessageView` — and it has held its height for `SETTLE_QUIET`
(200 ms). A plain line shows on the next frame. **Capped at `SETTLE_CAP` (2.5 s)**, so a picture that never
arrives cannot hide a message. A page keeps "Loading earlier messages…" up, and refuses the next page,
until its rows have settled; the indicator is an overlay, not a line in the transcript.

### 4. A long import is watched, not drawn

- **An import is a job the conversation asks about.** The service keeps each running import's progress in
  memory — `reading` with a count, then `writing n of total` — and answers `importStatus` from it with no
  platform or RocketChat call. The conversation asks when a room opens, every two seconds while an import
  runs, and at most every five seconds while messages are arriving (how an import started from the tree
  is noticed). While one runs, the room's message changes are ignored, a status line shows progress (with
  Stop while reading), and the transcript is read **once, when it ends**. Progress is **not written onto
  the room's row**: a count moving every second is an update per second to every window on the room.
- **A creation is looked at before the room is listed.** The composer reads new rows by id, once per
  burst (`containers.many`), and looks for drafts only when one is a draft; drafts are listed with the
  children route's `type` filter ([0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md)).
- **The desktop copy forgets in bursts.** `Projection.forget` gathers one turn's ids and deletes two
  hundred at a time with `= any($1)`, yielding between batches; `LocalStore.blobsFor` asks the `held`
  table before scanning files ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)). Measured: 8,000 forgets 2.6 s → 0.18 s; 1,000 against
  20,000 files 2.1 s → 0.07 s.

## Consequences

- **The cost of a room is flat**: one request and at most 200 rows to open, whatever its size; an
  incoming message is one container read.
- Scrolling up stops at what was imported and offers a re-import rather than fetching ([0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md)).
- A reveal can still fail — a message not in this room, or discarded by an import — and the shell opens it
  in a tab, without the six-second wait.
- Opening a room shows "Loading…" over an empty pane until its first **screen** settles (about 0.3 s
  locally with seven embeds and six quotes, 0.6 s at 300 ms added latency), then the newest message with
  no movement. The first screen is the newest 12 messages and 5 more at a time until the pane can be
  scrolled; the rest of the page is drawn above it afterwards, 5 at a time, each step once the one before
  has settled. Reaching the top draws the next step at once, before any page is asked for. A reader
  flinging faster than a step settles sees blank space where rows are still hidden — chosen over rows
  moving under them.
- **The pending markers are a contract.** Anything new that loads late inside a message must mark itself
  `data-chat-pending` or be caught by the quiet period; the cap is the backstop, not the mechanism.
- A service older than `importStatus` answers with an error, read as "no import".
- **Not fixed:** a mirror's discard destroys rows, and their `deleted` events reach no window —
  `sendToPermitted` resolves the ACL on a row that is gone. Open transcripts and connected copies keep
  discarded messages until a reload or catch-up; the import's end-of-run reload covers the transcript.

## History

- 2026-09-16 — The transcript holds a bounded window around an anchor, paged by keyset; not a virtualiser
  (was ADR 0179).
- 2026-09-16 — Imports are watched through `importStatus`; the composer reads new rows by id; the desktop
  copy forgets in batches (was ADR 0185).
- 2026-09-16 — The reader's place is a row and offset; pushing at an edge pages; rows are shown once
  settled (was ADR 0186).
- (undated in the records) — Drafts are listed with the children route's `type` filter rather than every
  child of the room (see [0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md)).
- 2026-09-29 — A room opens on the screenful of its newest messages, and the rest of the first page is
  drawn above it afterwards: at phone speed, drawing all fifty rows was most of the time before a room
  could be read.
