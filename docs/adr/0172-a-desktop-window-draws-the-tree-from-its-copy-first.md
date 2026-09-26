# ADR 0172 — A desktop window draws the tree from its copy first, then from the server

- Status: superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26; before that accepted; superseded for container reads by [ADR 0219](0219-a-read-is-answered-once-and-changes-are-pushed.md) (the copy answers whole reads with no second read behind them)
- Date: 2026-09-15
- Amends: [ADR 0170](0170-the-shell-loads-the-tree-on-demand-again.md) for a connected desktop window
- Keeps: ADR 0135 (the copy answers container reads from rows), ADR 0137 (live rows over the socket)

## Context

ADR 0170 put the shell back to loading the tree on demand. A desktop window's reads go through the
local origin, and the origin read the copy **only once the server had failed to answer**. So a
connected desktop app waited for the server exactly like a browser tab, on a machine holding every row
it was waiting for. On a slow connection that makes the app close to useless: a folder does not open
until the network says what the disk already knows.

What the person using it asked for: the stored copy draws at once, online too, and what the server
says replaces it when it arrives.

## Decision

**The shell asks its tree reads copy-first; the origin answers them from the copy when it can; the
shell then asks the server and applies that answer.**

- The shell sends `x-note-copy-first: 1` on the roots, a children page, a container by id and the
  batch read — the reads the sidebar and a lookup make. Nothing else.
- The local origin, seeing it on one of those routes, answers from the model (ADR 0135) **before**
  forwarding, with `x-note-from-copy: 1` and without `x-note-offline`: the answer is early, not
  offline, and the window must not conclude the server has gone. It does not wait for the projection's
  flush, since the server's answer follows. Anything the model cannot say in full — a level not
  `listed`, an id it does not hold, an empty batch — falls through to the ordinary forward, so the
  first request is then simply the server's.
- The API client marks an answer carrying that header (`answeredFromCopy`) instead of changing what the
  reads return. A server never sends the header, so **a browser asks once**, and so does an installed
  desktop app whose main process predates this.
- The store applies a marked answer as it would any other — the spinner goes, the level is drawn — and
  then asks the server without the header, in the background:
  - a level: every page the level holds, adopted over the copy's (`refreshLevel`), so a row the copy
    still had and the server does not is taken away;
  - the roots: adopted over the copy's;
  - a container or a batch: re-asked in one batch; an id the server leaves out is forgotten, as on a
    reconnect.
- **No spinner and no toast on the server's half.** The tree is on screen; a spinner on a drawn level
  is the constant spinning ADR 0170 removed, and a server that cannot be reached leaves the copy's
  answer standing, which is what the copy is for. A 403/404 still takes a level away.
- `findContainers` — whose callers take a missing id as "not yours" — waits for the server when the
  copy's answer is missing any id, rather than hand back an absence the copy is not entitled to.
- Roots from the copy that do not include **this account's own root** are not drawn; the server's are
  awaited instead. Otherwise a young copy, or one holding somebody else's rows, drew "Nothing here yet"
  with nothing left to list the top level — `e2e-offline` caught exactly that. The server's roots, when
  they arrive behind the copy's, also list the top level if nothing has.
- A reconnect's re-listing asks the server only.

## What this does not do

- **Plugin listings** (`listChildrenPage`: the pane's directory view, a plugin's `children`, the
  RocketChat room list) still ask the server only. A plugin gets one promise per call and has no way
  to be handed a second answer; that needs its own change to the plugin API. —
  [ADR 0173](0173-a-plugin-view-may-be-drawn-twice.md) makes that change: a caller that can draw
  twice passes an `onUpdate`, and is then answered the way the tree is.
- The copy is only as fresh as the main process's catch-up. For the moment between the two answers a
  window can show a row since renamed or deleted, or miss one since made. Pushed rows (ADR 0137) still
  arrive for open levels in between.

## Consequences

- A connected desktop window opens a folder the copy holds without a network round trip, whatever the
  connection; the server's answer arrives behind it at the connection's speed.
- Every tree read the copy answers is asked twice in a desktop window: once of the disk, once of the
  server. The server sees the same requests as before.
- The origin half reaches people with a new desktop installer; the shell half with the next deploy. A
  new shell in an old app, or an old shell in a new app, asks once and waits, as before.
