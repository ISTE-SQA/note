# 0036 — A container's text is its plugin's answer, fetched through the platform

- **Status:** accepted
- **Date:** 2026-08-19

## Context

`Note.md` §5.3 makes a text projection part of the container contract: every type provides `toText()`,
"for the agent and the index". It has been browser code since M1, because that is where a plugin's
code runs, and the server has therefore never been able to call it.

What the server does instead is textify the three types it can textify by itself. `SearchService.body`
knows `document@1`, files and chats; `read_container` knows `document` and otherwise reads whatever the
index happened to store. The audit traced what that costs:

| Type                                                   | Content            | What the agent can read today                                   |
| ------------------------------------------------------ | ------------------ | --------------------------------------------------------------- |
| `mail-message`, `mediawiki-page`, `rocketchat-message` | `document@1`       | title only                                                      |
| `mail-draft`, `rocketchat-draft`                       | `document@1`       | title only — _the agent cannot read back a draft it just wrote_ |
| `calendar-event`, `literature`                         | `container.config` | title only                                                      |
| `table`, `excalidraw`                                  | own CRDT           | title only                                                      |

So §7.8's "mirrored locally for agent access" delivers a list of page names; the M7 clause "the agent
can read a thread and draft a reply" is half true; and `docs/STATUS.md`'s claim that a mirrored mail is
"searchable, agent-readable and embeddable the moment it lands" is, against this code, true only of
the third. The requirement now is that the agent read **everything the user can read**.

Half of the gap is an accident and closes for free: `DocumentProjection.text()` already keys off
`crdtSchema === "document@1"` rather than off the type, so it returns the right markdown for a mail,
a wiki page and a chat message — `read_container` and `SearchService.body` simply never ask it. The
other half is real: `container.config` and a plugin's own CRDT layout mean nothing to the platform.

## Options

1. **Teach the platform each layout.** It already knows `document@1`; add `table@1`, `excalidraw@1`,
   and a reader for each config shape. Fastest, and it inverts §2.3: the platform stores bytes and the
   plugin reads them, and a plugin that could not change its own storage without a platform release
   would not be a plugin.
2. **A declarative projection in the manifest** — a template over `config`, rendered by the platform.
   Covers `calendar-event` and `literature` with no new service and no round trip, and covers nothing
   whose content is a CRDT, which is where the remaining half lives. Two mechanisms, one of which
   answers most of the question and none of the hard part.
3. **Index through the browser**: whichever client has the plugin loaded posts its `toText()` back.
   No new contract at all, and the agent's reading becomes a function of what somebody happened to
   open — silently, with no way to tell an empty projection from an unvisited one.
4. **The plugin's service answers.** One mechanism for every type, over the RPC path ADR 0010 already
   built, with the plugin's own code doing the reading — which is what §5.3 says in the first place.

## Decision

**The plugin's service answers `container.toText`, over `/rpc`, and the platform asks.** Option 4.

`GET /api/containers/:id/text` becomes the one door for every reader — the agent's `read_container`,
the search indexer, an export, a future workflow node — and behind it:

```
document@1        -> the CRDT, read by the platform      (built in; ADR 0001 owns this layout)
file              -> the blob's extracted text            (built in)
chat              -> every node of the transcript         (built in)
structural type   -> the listing of what is inside it     (built in)
anything else     -> RPC `container.toText` to the owning plugin's service
no service        -> the title, and a projection that says it is a title
```

The four built-ins stay built in because the platform genuinely owns those layouts: it writes
`document@1` (ADR 0001), it extracts the blob text, it owns the chat tables (ADR 0009), and a
structural type's content _is_ its children. Everything else goes to whoever wrote it.

**A service may ask the platform for another container's text while answering.** That is the point of
routing through `/api/containers/:id/text` rather than making `toText` a leaf: a drawing that embeds a
document, a literature record whose notes are a `document` child, an event whose agenda is a page —
each is a projection composed of other projections, and no plugin may import another (§2.5). The
service calls the platform back with its own token, the platform dispatches to whichever plugin owns
_that_ type, and the composition happens without either plugin knowing the other exists.

Which needs three bounds, because a recursive fetch over a graph the user controls is a denial of
service with good manners:

- **Depth 4.** Deeper than an event → its notes → an embedded table, and nothing legitimate is that
  far down.
- **A cycle set** carried through the recursion. Embeds cannot form cycles (`can-embed`, M12.1) but
  children and links can point anywhere, and this walk follows more than embeds.
- **A character budget** shared across the whole tree, spent depth-first, so one 40 000-character
  child cannot starve the twelve after it. What is cut says it was cut.

**A service reads its own containers' CRDT bytes** through a new service-only route,
`GET /api/containers/:id/crdt`, scoped by the same "own container types" rule as every other service
call (ADR 0010). A table's service needs the `table@1` snapshot to render cells into text, and today a
service can write content and cannot read it — which is why `read` and `toText` were both impossible.

> **Amended 2026-09-01:** the _read_ is no longer service-only. "Service-only" was written here as a
> statement about who needed it, and it hardened into a guard that refused the one other caller who
> did: the desktop app's "Everything" walk, which asks with the window's user bearer and has no socket
> to subscribe on behalf of a container nobody has opened. It is `requireUserOrService` with
> `requireActor(…, "view")`, which is the same access `ws/sync.ts` already grants over the socket. The
> **write** (`PUT`) is unchanged and stays a service's alone, still checked against `containerTypes`
> itself. See [ADR 0103](0103-the-everything-walk-copies-and-does-not-pull.md).

**The result is cached**, keyed by the container and its `updatedAt`, and dropped on the CRDT settle
hook that already drives indexing. A projection is read far more often than a container changes; a
mail thread of forty messages must not be forty RPC round trips per question.

**A type whose plugin has no service gets its title and says so.** Not an error and not an empty
string: `read_container` answers _"this is a `table`; its plugin publishes no text projection"_, which
is a fact the model can act on, where an empty string reads as an empty container.

## Consequences

**Three plugins have to grow a backend service they did not need**: `calendar`, `table` and
`excalidraw`. That is the real cost of this decision and it was chosen over the cheaper mixed
mechanism deliberately — one contract that always works beats two that each work sometimes, and each
of those three has a second reason to want a service eventually (iCalendar, CSV, SVG export). `mail`,
`rocketchat`, `mediawiki` and `literature` already have one; `document`, `file`, `directory` and
`chat` are answered by the platform and need none.

Until those three ship, `table` and `excalidraw` answer with their titles, out loud, in the sentence
above. That is a smaller gap than today and an honest one.

**The index and the agent stop disagreeing.** `SearchService.body` calls the same door, so a mail body
becomes findable at the same moment it becomes readable, and the two can no longer drift — which they
have, quietly, since M7.

**Reading now depends on a plugin's service being up.** A mailbox whose service is down was already
not mirroring; now its old messages also stop being readable and searchable until it returns. The
cache softens this — anything read since the last change still answers — and a failed projection is
reported as one rather than stored as an empty body, so nothing is silently unindexed.

Reversing this means moving projections back into the platform per type, which is option 1 and a
release per plugin. What is cheap to change is the built-in list: a layout the platform takes over
later is one branch moved up.
