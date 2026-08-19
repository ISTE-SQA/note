# 0042 — The desktop app is a peer in the middle

- **Status:** accepted
- **Date:** 2026-08-19
- **Follows:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md), [ADR 0041](0041-the-local-copy.md)
- **Closes:** PLAN open work item 8 ("an offline edit is lost")

## Context

[ADR 0041](0041-the-local-copy.md) gave the desktop app a local copy of what the server _answered_.
That is the read path. Editing while disconnected is a different problem, because an edit is not a
response: it is an operation on a CRDT document, and the document has to exist somewhere that outlives
the window.

The socket was being forwarded byte for byte (ADR 0039), which is the right thing for presence,
notifications and the agent — none of which is state — and the wrong thing for `sync`. Three specific
failures follow from forwarding it:

- **An edit made offline goes nowhere.** The renderer's Loro peer is in a tab. There is no socket, so
  nothing leaves; when the tab is closed, the ops go with it. This is PLAN's open work item 8, and it
  is a browser problem the desktop app inherited rather than a new one.
- **A subscribe with no server hangs.** The shell waits for `subscribed` before it draws a document.
  Offline, nothing ever answers.
- **Reconnecting has to replay something.** Whatever is kept to replay can be replayed twice, or lost.

## Decision

**The main process terminates `/api/ws` and is a Loro peer of its own.** Renderer, app, server: three
peers in a chain, which is a thing CRDTs are for.

- A `subscribe` is answered from the document this process holds — instantly, with or without a
  network, with the same `snapshot` frame and `subscribed` acknowledgement the server would send.
- An update from the window is **applied and persisted here first**, then forwarded. That order is the
  durability claim: a crash between the two loses nothing, because the send is what gets retried.
- Upstream, the app keeps its own socket and its own subscriptions. It stays subscribed to a document
  after the window stops looking at it, because the peer that has to be current is this one.
- **Reconnecting is one exchange, not a queue.** The app subscribes with its own version vector, the
  server answers with its own, and the difference in each direction is a single export. Nothing is
  replayed from a list. A week of offline work is `doc.export({ mode: "update", from: serverVersion })`.
- Frames that are not `sync` are forwarded when there is a server and dropped when there is not. None
  of them is state; all of them are a live feed.

### What the app tells the window about permission

`edit`. It has not asked the server, and it cannot: the ACL is the server's (CLAUDE.md §4.2) and there
is nobody to ask. A local copy is for working on, so the optimistic answer is the useful one, and the
server's refusal — when the update finally reaches it — is what the shell surfaces. The alternative,
refusing to open a document offline because permission is unknown, makes the copy useless in exactly
the situation it exists for.

### Where the identity comes from

The app has a `clientId` of its own, generated once and kept: it is the CRDT peer namespace and the
name presence uses, and the peer it identifies is this process, which outlives every window that
attaches to it. A fresh one per launch would make one machine look like a crowd.

## Consequences

**What this makes work.** Reading, editing, and creating while disconnected; an edit surviving the
window that made it; a week away converging in one exchange. All of it verified against the real
server, not only against a stand-in — which is how the `clientId` above was found to be seven
characters against a schema that requires eight, a handshake the real gateway closed without a word
while the test double welcomed it. The double now validates with the protocol's own schema.

**What it costs.**

- The app has to _speak_ the sync protocol rather than carry it, so a change to that protocol is a
  change in three places rather than two. The shared schemas in `@note/protocol` are what keep that
  honest, and the test double parses with them.
- Presence is relayed but this peer never publishes any, so a desktop user is invisible to the cursor
  list while the window is closed — which is correct, and worth saying because the socket is open.
- **Structural offline edits depend on [ADR 0040](0040-the-containment-tree-is-a-movable-tree.md).**
  The `tree` document rides the same channel and the same peer, so the mechanism is already here;
  what is not yet built is the client using it instead of REST for create, move and delete.
