# 0223 — A container can be created with its document, and creates under one root are placed together

- **Status:** accepted
- **Date:** 2026-10-01
- **Related:** [0003](0003-the-containment-tree-is-a-movable-tree.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0138](0138-container-operations-are-frames-on-the-socket.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)

## Context

Pasting a page with thirteen markdown tables took about a second before the last table appeared,
on the dev stack with the page already loaded. Each table cost three round trips, one after the
other:

1. **`containerCreate`**, for an empty `table`.
2. **A subscribe to the new table's document.** `table.fromCells` waited for `handle.ready`, which
   asked the server for a document it had created empty a moment earlier.
3. **The cells**, sent as an update.

The importer created eight tables at a time, so thirteen tables took two waves. On the server, every
create under one root waited for the one before it: the tree document's lock is held twice per
placement (catching up with the log, then writing to it), each hold is a database round trip, and
the thirteenth create waited 370 ms for the twelve before it. Writing a new container's first update
also loaded its document first, which meant two queries that could not find anything.

Markdown already had a way around step 2 for one layout: `content` on a create writes a
`document@1`'s text before the change is announced. A layout the platform does not own had no way.

## Decision

**A create may carry `crdt`: the new container's first content document, as a Loro update in base64.**
`table.fromCells` builds the grid in a local `LoroDoc` and sends it with the create, so a table is one
request and nobody ever sees it empty. The server checks it before inserting the row, the same way it
checks `content`:

- Not together with `content`, and not for a link.
- Not for a type the platform writes itself (`serverAuthored`).
- From a plugin service, only for its own types, the rule `PUT /api/containers/:id/crdt` keeps.
- The bytes must import into a scratch document, so garbage is a 400 and no empty row is left behind.

Then it is applied like a peer's update (logged, settled and indexed) before the "created" event.
This grants nothing new: whoever may create here could have opened the container and written the same
bytes over the socket a moment later.

**The first update of a new document does not load it** (`CrdtService.begin`). Nobody has been told
the container exists, so nothing can be in its log. A document the process already holds goes the
ordinary way.

**Placements that arrive while a tree document is being written go in together**
(`TreeService.place`). The first placement goes alone. Everything that queues behind it becomes one
catch-up, one write and one log entry. A placement the batch could not make (a parent the document
has never heard of) is retried alone through the path that rebuilds the document.

**The importer sends all its tables at once**, up to the socket's sixteen in flight. A call refused as
`busy` still goes over `fetch`.

**The desktop app, offline,** puts the bytes into its own copy as local work (`applyLocal`). The table
opens filled, and the update goes up once the queued create has made the row. The queued call leaves
`crdt` out.

### The socket carries what HTTP does

A create's `crdt` travels in a text frame, which is now held to HTTP's 1 MiB like every other body
([0138](0138-container-operations-are-frames-on-the-socket.md); security review 2026-12-14, H1). The schema's 8,000,000 characters are reachable in principle only.

## Consequences

- The same paste (13 tables, 33 KB) on the same dev stack: the edit that swaps in the tables now goes
  out 0.56–0.79 s after the paste, down from 0.93–1.09 s. All thirteen creates are answered within
  250–420 ms of being sent, down from about 590 ms.
- The rest of that time is not network:
  - about 150–200 ms handling the paste itself (CodeMirror, the markdown parse, building thirteen
    grids);
  - about 100–180 ms of the editor laying out the pasted page;
  - the server doing about eight queries per create against a 10-connection pool.

  A batch create (one request and one transaction for all thirteen) would remove most of the last
  item. It is not built.

- Any type whose content is its plugin's own layout can now be created filled, as tables are.
- `encodeBase64` / `decodeBase64` in `@note/protocol` are the shared helpers; `encodeVersion` /
  `decodeVersion` are the same functions under their old names.

## History

- 2026-10-01 — Written with the change it describes.
- 2026-12-15 — A `crdt` create over 1 MiB is refused on the socket as over HTTP (security review 2026-12-14, H1).
