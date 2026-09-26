# 0075 — Presence is retained for whoever arrives next, named by the server, and resolved when drawn

- **Status:** accepted
- **Date:** 2026-08-26
- **Revised:** 2026-09-06
- **Absorbs:** 0126
- **Related:** [0003](0003-the-containment-tree-is-a-movable-tree.md), [0084](0084-a-block-belongs-to-its-page-and-undo-to-the-window.md), [0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md)

## Context

Presence is the `presence` channel: a client publishes an opaque state for a container it has
subscribed to, and the hub relays it to that container's other subscribers and over the bus to the
other instances. It is about the container's **content** document — there is no cursor in a
containment tree ([0003](0003-the-containment-tree-is-a-movable-tree.md)) — and it is never persisted.

As a pure relay it had two faults. A peer who opened a document and stopped moving was invisible to
anybody who arrived later, until they next moved. And once late arrivals were handed a peer's last
state, the document editor's remote carets went wrong: `loro-codemirror`'s `LoroEphemeralPlugin`
published the peer's name once, on its first caret move, so the retained last frame had no name in it
and every colleague already typing was labelled `"unknown"`; and it resolved a caret's Loro `Cursor` to
an offset on arrival and kept the number. Presence leads content on the first keystroke of a burst
(`lib/document.ts`: a 50 ms leading-edge presence throttle against a 5 ms content debounce), so the
caret was resolved against a document one character short and stayed one place early.

## Decision

### The server retains the room

- **`SyncHub` (`packages/server/src/ws/sync.ts`) keeps the last presence frame per
  `(containerId, clientId)` with a timestamp, in memory**, written by both the local publish path and
  the bus relay. Every instance sees every frame, so whichever instance a subscriber lands on can
  answer, with no new traffic.
- **A presence update is accepted only from a connection subscribed to that container's content
  document.**
- **`left`, an unsubscribe and a closed socket delete the entry**; an empty room is dropped.
- **On subscribing to a content document, after `subscribed`, that connection alone is sent every
  retained peer but itself.** Entries older than five minutes (`presenceTtlMs`) are dropped while the
  snapshot is built — that is the whole cleanup, and the answer to an instance dying with nobody left to
  announce `left`. A container retains at most fifty peers (`maxRetainedPeers`), oldest out first.
- **The client empties its peer list on `subscribed`** (`packages/client/src/lib/document.ts`). A
  reconnect re-subscribes and the room is re-announced as it is now; a peer who left during the gap
  would otherwise keep a cursor for ever.

Postgres was rejected: it is a fact about who is looking right now, worthless after a restart, and a
write per keystroke per person.

### Identity is the platform's; a caret is resolved when it is drawn

- **Who a peer is comes from `PresencePeer`.** The server fills `userId` and `displayName` on every
  frame from the session behind the socket, so the label cannot go missing, go stale, or be claimed by
  a peer. A published state carries no identity. `NoteEditor` has no `user` prop.
- **`packages/editor-document/src/editor/presence.ts` draws remote carets**; `loro-codemirror` is not a
  dependency. The published state is one key, `caret`, holding this peer's **whole** caret — anchor, and
  head for a selection — as base64 Loro `Cursor`s, republished in full on every move, because a
  retained state is what a late arrival gets and a delta is worthless to it.
- **Positions are resolved in `markers()`**, against the document as drawn. The layer redraws on
  `docChanged`, so the frame carrying the missing character puts the caret right.
- **Only the focused view publishes.** One presence state belongs to one peer, and a document can have
  several editors over it at once (a table is a `LoroText` per cell); otherwise they overwrite each
  other in turn.

## Consequences

- Opening a document shows the people already in it, not the people who happen to move next.
- Memory is bounded by (containers being watched × 50) frames per instance, released when the last
  peer leaves. A peer whose instance vanished lingers at most five minutes in a snapshot, never in a
  live relay.
- The state stays opaque to the server: the drawing plugin sends pointers, selections and in-flight
  strokes on the same channel ([0015](0015-a-drawing-is-an-id-keyed-map-and-a-stroke-in-flight-is-presence.md)), and a last-write-wins retained state means every
  plugin must publish its whole state, never a delta.
- A caret can be briefly absent where it used to be briefly wrong: a `Cursor` anchored to a character
  not yet received resolves to nothing and is not drawn for the frame before the update lands.
- A peer with no display name is drawn with no label rather than a word that could be mistaken for a
  name.
- **Dispatch from the caret plugin is deferred.** Peers arrive at any time, including during the
  plugin's construction, and `EditorView.dispatch` inside an update in progress throws "Calls to
  EditorView.update are not allowed while an update is in progress".
- The layers keep `loro-cursor` / `loro-selection` class names, so `editor-document/style.css` and
  anything looking for them are unchanged.
- `crdt.integration.test.ts` covers a late subscriber being told about an early one that never moved,
  and a departed peer not being announced.

## History

- 2026-08-26 — Presence frames retained per peer in `SyncHub` and sent as a snapshot after `subscribed`;
  five-minute TTL, fifty-peer cap; client clears peers on `subscribed` (was ADR 0075).
- 2026-09-06 — `loro-codemirror`'s ephemeral plugin replaced by `editor/presence.ts`: identity from
  `PresencePeer`, whole caret published, resolved at draw time, focused view only (was ADR 0126).
