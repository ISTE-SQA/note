# 0036 — A container's text is its plugin's answer, and a service reads and writes its own layout

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-08-24
- **Absorbs:** 0058
- **Related:** [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md), [0001](0001-a-document-is-markdown-source-in-one-dialect.md), [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)

## Context

`Note.md` §5.3 makes `toText()` part of the container contract, "for the agent and the index". It was
browser code, so the server — where the assistant and the index run — could never call it, and textified
only the layouts it owned. Everything else read as a title: a mirrored mail, a wiki page, a calendar
event, a table, even a draft the assistant had just written. The requirement is that the assistant reads
**everything the user can read**.

A plugin's own CRDT layout (`table@1`, whatever a plugin declares next) could be read by nothing on a
server and written by nothing but a browser. Asked to put a table in a document, the assistant made an
empty table and was refused by every door it tried.

## Options

- **Teach the platform each layout** — inverts §2.3; a plugin that cannot change its storage without a
  platform release is not a plugin.
- **A declarative template over `config`** — covers config-shaped types and nothing whose content is a CRDT.
- **Index through whichever browser has the plugin loaded** — reading becomes a function of what somebody
  opened, with no way to tell an empty projection from an unvisited one.
- **A markdown syntax for cells, or running a capability in headless Chromium** — the first is what
  `table@1` replaced; the second makes filling a table cost a page load.

## Decision

### 1. `GET /api/containers/:id/text` is the one door

Every reader — `read_container`, `SearchService.body`, export, a workflow's `read` node — goes through
`TextProjectionService` (`packages/server/src/containers/text.ts`):

```
document@1        the CRDT, read here            (the platform's layout, 0001)
chat@1            every node of the transcript   (the platform's layout)
workflow@1        the graph as text              (the platform's layout)
file              the blob's extracted text
structural type   the listing of what is in it
link              its target's text, if the reader may read the target; else its title
anything else     RPC `container.toText` to the owning plugin's service
no service        the title, saying it is a title
```

The built-ins are built in because the platform owns those layouts, not because they were easy. A type
the registry has never heard of answers `unknown` rather than a plausible title.

**A service may ask the door for another container's text while answering**, so projections compose
without one plugin importing another (§2.5). The walk is bounded, and **the platform holds the bounds**:
depth 4, a cycle set, and a 40 000-character budget spent depth-first so one huge child cannot starve its
siblings. A service is handed an opaque ticket and presents it to spend from its walk; a bound the caller
passes and the callee trusts is not a bound. What is cut says so.

**A link is read with the reader's eyes**: the walk asks `AclService.resolve` for the walk's own user, so
revoking a grant revokes every link to the target at once ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)). The indexer and a service's
own walk read as the container's owner.

**Caching:** an entry lives without expiry only if its key changes whenever its answer does — `document@1`
and `chat@1`, keyed on the CRDT log position. Everything else (keyed on `updatedAt`) expires after a
minute, because a listing, a file's extraction or a composed answer changes without touching that key.
A type whose text summarises its children (a channel, a library) is indexed by its title alone; reads
still get the full text.

A failed projection is reported as one, never stored as an empty body. A type whose plugin publishes no
text says "this is a `table`; its plugin publishes no text projection", which the model can act on.

### 2. `GET /api/containers/:id/crdt` reads any layout

`requireUserOrService` with `requireActor(…, "view")` — the access the sync socket already grants. A
service needs it to project its own layout; the desktop "Everything" walk ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)) needs it for
containers nobody has opened.

### 3. `PUT /api/containers/:id/crdt` writes a layout, from the plugin that declared it

`requirePluginService`, and the route checks the service's own `containerTypes` itself, answering **404**
otherwise — narrower than `requireService`, which also grants a child two manifests agreed on. Raw bytes
belong to whoever declared the layout. The body is **a Loro update, never a snapshot**: a snapshot is one
peer's whole opinion, and applying it as a change silently undoes whoever is typing. The SDK says it:
`doc.export({ mode: "update", from })` against the imported version. The update is applied as a peer's
change and published to the sync hub, so an open table fills live. The platform is still the only writer
to Postgres (CLAUDE.md §4.1).

**`workflow@1` deliberately does not use it**: a graph is written by `write_workflow` ([0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)),
which plans it, reports problems and switches the workflow off.

### 4. Capabilities say where their code lives

`table.setCells` fills an existing table, replacing rather than merging (the service clears the grid and
sends the difference — `clearGrid` deletes rather than starting a fresh `LoroDoc`, which would merge as a
second table). `table.fromCells` creates one from a person's paste and runs in the browser, so it declares
**`browserOnly: true`** — a statement about where the code is, not who may call it (unlike `humanOnly`).
It is not offered to a turn, and asked for by name it says why. `callBackend` tells a 404
`unknown_action` ("does not implement") apart from a service fault.

### Who a composed answer belongs to

Every `container.*` action name is the platform's: the plugin RPC route refuses one from a browser or a
token on HTTP and on the socket alike, and a manifest may not declare one (`isPlatformAction`). Without
that a person could call a service's `container.toText` with no ticket and have it read whatever id the
container's `config` named, at the service's authority (security review 2026-12-14, M1).

A service composes another container's text only with a ticket, and resolves the ids it composes from —
an event's `notesId`, a source's `commentId` — only among the container's own children. The indexer's walk
composes only from inside the indexed container's subtree, and a plugin's composed answer is cached per
reader and never written to the cache by the indexer, because the index row is served to every reader
(M2).

## Consequences

- The index and the assistant read through the same door and cannot drift.
- Plugins whose content is their own layout carry a service to project it: calendar, table, excalidraw,
  hylimo, literature, mail, mediawiki, rocketchat have one. `serveTextProjection` takes a `handlers` map so
  a projection service can answer other actions; `container.toText` is merged over it.
- Reading depends on a plugin's service being up; the cache softens it.
- A service token now writes bytes the platform cannot interpret into its own types. The bound is the
  type list on the token, as for every service call since [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md).

## History

- 2026-08-19 — The text door, with service projections over RPC and a service-only CRDT read (was ADR 0036).
- 2026-08-24 — `PUT …/crdt` for a service's own layout; `table.setCells`; `browserOnly` (was ADR 0058).
- 2026-09-01 — `GET …/crdt` opened to users with `view` for the desktop walk (amendment in ADR 0036, from ADR 0103).
- 2026-09-01 — The chat built-in reads the `chat@1` layout instead of chat tables (from ADR 0110).
- 2026-09-05 — A link is followed only if the walk's reader may read its target (from ADR 0117).
- 2026-12-15 — `container.*` names reserved to the platform; composition needs a ticket and stays within the container; plugin answers cached per reader (security review 2026-12-14).
