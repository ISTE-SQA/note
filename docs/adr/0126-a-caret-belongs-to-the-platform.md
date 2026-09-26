# 0126 — A remote caret belongs to the platform, not to the editor

**Status:** superseded by [0075](0075-presence-is-retained-for-late-arrivals-and-named-by-server.md), which absorbed it on 2026-09-26; before that accepted, 2026-09-06
**Follows:** [0075](0075-a-new-subscriber-is-told-who-is-here.md) — a peer's presence state is
retained and handed to whoever subscribes next, which is where both faults below became visible

**Context:** two reports, from two machines signed in as one account. "The cursor says unknown instead
of my username." And: "sometimes, when I write plain text, the cursor is one place before where it
should be — a race between the document update and the cursor update."

Both were true, both were in `loro-codemirror`'s `LoroEphemeralPlugin`, and neither was reachable from
this repository's code.

## What was wrong

The plugin keeps remote carets in an `EphemeralStore` under two keys per peer, `<peer>-cm-cursor` and
`<peer>-cm-user`, and `editor/collab.ts` shipped that store's **local updates** through the presence
channel. Two consequences, and each is one sentence:

- **The name is published once.** `EphemeralPlugin.update` sets the user key behind an `initUser`
  flag, the first time that peer moves its caret, and never again. The presence channel is
  last-write-wins per peer and retains **one** state each (ADR 0075), so what a peer who subscribes
  later is handed is the last frame — a caret move, with no name in it. `remoteUsers` has no entry,
  and the layer draws its fallback, which is the literal string `"unknown"`. Anybody already typing
  when you opened the document was labelled that, permanently.

- **The position is resolved once.** A Loro `Cursor` is anchored to a character and means the right
  thing whenever it is resolved; the plugin resolved it to an offset the moment the frame arrived and
  kept the number. Presence _leads_ content on the first keystroke of a burst — `lib/document.ts` has
  a 50 ms leading-edge throttle for presence against a 5 ms debounce for the document — so the caret
  routinely arrived before the character it sits behind, resolved against a document one character
  short, and stayed there until that person typed again. Recomputation happened on `e.by === "local"`
  only: this peer's own edits moved remote carets, and a remote edit did not.

## The decision

**The editor stops carrying identity, and stops caching positions.** `editor/presence.ts` replaces
`LoroEphemeralPlugin`; `loro-codemirror` is no longer a dependency. The sync and undo halves were
already ours (ADR 0084), so this is the last of it.

- **Who a caret belongs to comes from `PresencePeer`.** The server fills `userId` and `displayName`
  from the session behind the socket, so the label cannot go missing, cannot be stale, and cannot be
  claimed by a peer. `excalidraw/lib/presence.ts` has read `peer.displayName` since it was written;
  this is the document editor doing the same thing. `NoteEditor`'s `user` prop is gone, and with it
  three call sites that passed the shell's own idea of the name back into the shell.

- **A caret travels whole and is resolved when it is drawn.** The published state is this peer's
  complete caret — anchor, and head when there is a selection — as base64 `Cursor`s, republished in
  full on every move, because a retained state is what a late subscriber gets and a delta is worthless
  to somebody who never saw the frames before it. Positions are computed inside `markers()`, so the
  frame that carries the missing character is itself what puts the caret right, with nothing to
  reconcile.

- **Only the focused view publishes.** One presence state belongs to one peer, and a document can have
  several editors over it at once — a table is a `LoroText` per cell — so without that they would take
  turns overwriting each other.

## Consequences

The cursor layers keep their class names (`.loro-cursor`, `.loro-selection`, and the two layers), so
`editor-document/style.css` is untouched and so is anything looking for them.

A caret can be briefly _absent_ where it used to be briefly _wrong_: a cursor anchored to a character
this peer has not received resolves to nothing and is not drawn, for the one frame before the update
lands. That is the better failure of the two — a caret that is missing for 20 ms reads as nothing at
all, and one drawn in the wrong place reads as a bug.

A peer with no display name is drawn with no label rather than with a word. An empty CSS `content` is
nothing, which is the honest picture of not knowing, and it cannot be mistaken for somebody's name.

Deferred dispatch is not optional: peers arrive whenever they arrive, including during this plugin's
own construction, and `EditorView.dispatch` from inside an update in progress takes the view down with
`"Calls to EditorView.update are not allowed while an update is in progress"`. `loro-codemirror`
deferred every one of its dispatches for the same reason.
