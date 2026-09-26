# 0128 — A stroke is watched before it is stored

**Status:** superseded by [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md), which absorbed it on 2026-09-26; before that accepted, 2026-09-06
**Follows:** [0110](0110-a-transcript-is-a-document-like-the-others.md) — which is why the document does
not carry it, and is not changed by this

**Context:** "when I draw as another user in excalidraw, I only see strokes when they are completed."

Measured between two windows on one drawing: **0** painted pixels on the watcher's canvas for the
whole of a twelve-second stroke, and 3898 the moment the mouse came up.

## Why it was like that, and why that part was right

`scene.ts` excludes the element under the pointer from every write while a gesture is in progress. A
`LoroMap` key is a last-write-wins register whose op carries the **whole** value, and the log is
append-only, so writing a freehand stroke once a frame writes 1, then 2, then 3 … copies of the same
growing array. Measured when that rule was written: a twenty-second stroke costs **1198 KB** of
updates against 33 KB if the points are written once.

That is not a tuning decision and it is not being revisited. The mistake was treating it as the answer
to a second question it was never asked: _what does a colleague see_. Storage and presence are
different problems, and the product had one channel doing both.

## The decision

**The stroke being drawn travels on the `presence` channel.** Relayed, never persisted, opaque to the
server, gone when the socket closes (§4) — the channel that already carries this plugin's pointers and
selections, and the one place in the system where a value that grows costs nothing permanent, because
nothing about it is kept.

Three things follow, and each is enforced rather than assumed:

- **The document is unchanged.** Nothing new is written, and the element still lands once, whole, when
  the gesture ends. ADR 0110's arithmetic is untouched.
- **A borrowed element is never written by whoever is watching it.** `writeElements` takes a set of
  ids to skip rather than the single id it used to, and peers' in-flight elements are in it. A peer
  that persisted somebody else's half-stroke would be filing, on their behalf, something they may
  never finish.
- **Taking one off the canvas goes back to the document.** The scene is the only copy the editor
  holds, and an element removed from it is not re-delivered — the CRDT sends changes, and this one has
  not changed. Dropping a borrowed id on the strength of the presence frame alone therefore hid a
  stroke that _had_ already been written, whenever a peer's two announcements arrived in the order
  "here is the finished element", then "I am no longer drawing". So a drop reconciles against the
  document instead, and what it removes is only what the document does not have.

**A cap, not a promise.** The whole element travels on every frame, because a presence state is
last-write-wins and somebody arriving mid-stroke has to be able to draw it from one frame. Past 32 KB
of serialised element the updates stop and the stroke lands whole when it is finished — which is
exactly the behaviour this replaces, for the one stroke in a thousand that reaches it.

## Consequences

**The pattern generalises and should be reached for by name.** "This is too expensive to store per
frame, and it is what somebody is waiting to see" is not rare — a resize in progress, a cell being
typed into, anything with a gesture around it. The answer is not to write more often; it is to put the
gesture on the channel that was built for gestures.

A borrowed element is `locked`, so a watcher cannot select or drag a stroke somebody else's hand is
still on — an element they could grab is one they would then own and write.

The seam has a cost worth stating: for as long as a stroke is in flight it exists in two forms, and
the handover between them is ordered by the network. The invariant that makes that safe is that the
borrowed copy is only ever _added_ to what the document says, never subtracted from it.
