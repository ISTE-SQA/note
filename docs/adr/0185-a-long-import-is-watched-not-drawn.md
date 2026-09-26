# 0185 — A long import is watched, not drawn

- **Status:** superseded by [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Follows:** [ADR 0178](0178-a-mirrored-room-is-imported-in-order.md),
  [ADR 0179](0179-a-transcript-is-a-window-around-an-anchor.md),
  [ADR 0188](0188-the-copy-must-not-hold-the-main-process.md)

## Context

"When I click on load all messages from the server, this completely freezes the desktop windows" —
the RocketChat room's "Import the whole history" (ADR 0178), on the Windows app.

The fetching was already where it belongs. The import runs in the plugin's service, paced, and the
click is answered at once. What froze was what the windows did about the import's **writes**: it
creates the room's messages one after another, a few a second for as long as the room is long, and
every creation is a change event to every window watching the room.

Measured with the real desktop wiring (`e2e-offline/harness.ts`: `LocalOrigin`, the gateway, the
store, the projection) and Chromium, creating 100 messages at 5 a second in an open room:

| room size    | children listings (500 rows each) | main-process CPU in 23 s  |
| ------------ | --------------------------------- | ------------------------- |
| 1,600        | 172                               | 5.3 s                     |
| 6,000        | 598                               | 13.3 s                    |
| 6,000, after | 0                                 | 2.3 – 2.8 s (idle: 0.8 s) |

The listings were the composer's. It looks for drafts by listing **every child of the room**, because
a draft can sit anywhere in it, and it did that 200 ms after any creation in the room. Each listing is
room-size / 500 requests, so once the room was big enough for one listing to outlast the debounce they
overlapped, and in the desktop app every page went through the main process — cached, sealed, and
harvested into the projection — which is the thread every window's input goes through. The cost grew
with the room, for the whole length of an import that takes tens of minutes. The browser's own
renderer showed no long task at all: the freeze was never in the page.

The transcript added a read and a text fetch per message, and a row mounted and dropped, while the
window slid through years of history nobody was reading.

A second, smaller stall was found on the way: a change feed reporting thousands of removals — which
is what a re-import is to a copy that catches up afterwards — ran five PGlite deletes and a scan over
every stored file **per container** on the main process. 8,000 of them held the loop for 2.6 s;
1,000 against 20,000 stored files, 2.1 s.

## Decision

1. **A creation in a room is looked at before the room is listed.** The composer reads the new rows by
   id, together, once per burst (`containers.many`), and lists the room only when one is a draft. A
   deletion lists it only when it was a draft the composer knew.

2. **An import is a job the conversation asks about, not a stream it draws.** The service keeps each
   running import's progress in memory — `reading` with a count, then `writing n of total` — and
   answers `importStatus` from it with no platform or RocketChat call. The conversation asks when a
   room opens, every two seconds while an import runs, and at most every five seconds while messages
   are arriving (which is how an import started from the tree is noticed). While one runs, the room's
   message changes are ignored, a status line says how far it has got (with Stop while it is still
   reading), and the transcript is read once, when it ends.

   Progress is not written onto the room's row: a count that moves every second would be a container
   update per second to every window on the room, which is the traffic this removes.

3. **The copy forgets in bursts.** `Projection.forget` gathers the ids of one turn and deletes them
   two hundred at a time with `= any($1)`, yielding between batches; a row applied again before the
   batch runs is taken back out of it. `LocalStore.blobsFor` asks the `held` table (keyed by container)
   before scanning files. Measured: 8,000 forgets 2.6 s → 0.18 s; 1,000 against 20,000 files
   2.1 s → 0.07 s.

## Consequences

- Part 1 and the conversation's half of part 2 are plugin frontend code and reach an installed app on
  its next launch once the instance serves them. The `importStatus` half is the plugin's service, and
  reaches nobody until the instance runs the new service. Part 3 is main-process code and reaches
  nobody until an installer is built.
- A service older than this answers `importStatus` with an error, which the conversation treats as
  "no import", i.e. the old behaviour.
- Opening a room still lists every child once, for the drafts. That is room-size / 500 requests per
  open; a `type` filter on the children route would make it one, and is the next step if opening a
  large room is reported as slow.
- **Not fixed here:** a mirror's discard destroys rows, and the `deleted` events for them reach no
  window — `sendToPermitted` resolves the ACL on a row that is gone. Open transcripts and connected
  copies keep the discarded messages until a reload or a catch-up. The import's end-of-run reload
  covers the transcript; the copy's catch-up is what part 3 makes cheap.
