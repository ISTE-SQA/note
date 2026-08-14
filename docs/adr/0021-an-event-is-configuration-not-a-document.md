# 0021 — An event is configuration, not a document

- **Status:** accepted
- **Date:** 2026-08-14

## Context

Milestone 9's calendar (`Note.md` §7.9) is the first container type whose content is **a handful of
short, structured values**: a start, an end, an all-day flag, a location, a line of notes. Every
container type before it fell into one of two camps the platform already knows how to serve:

- **A document** — `document@1`, a `LoroText` the server can read, project to text, index and let two
  people type into at once. Mail messages, wiki pages and chat messages are all this.
- **A place** — a directory, a mail account, a chat server: rows in the tree with `container.config`
  holding whatever configured them.

An event is neither. It has no prose worth merging character by character, and it is not a place. The
same question arrives twice more in this milestone: a literature source (§7.10) is a BibTeX record,
and both types are read far more often than they are written — a month view draws forty events at
once, and a bibliography renders fifty citations in a document.

## Options

**A CRDT document per event, with a schema of its own (`event@1`).** Consistent with how the platform
treats content, and gives concurrent editing of every field. It costs a CRDT document per entry:
drawing a month means opening forty of them over the socket to find out _when_ they are, because the
row in `container` would say only the title. The platform's own text projection would not understand
`event@1` either, so the server would learn a second layout or the search index would hold titles
only — which is where this option ends up anyway.

**`container.config`, the shape a mail account already uses.** One row, one JSON object, read with
the container. A month is one `children` page and no documents at all. Concurrent edits are
last-write-wins, silently — which is the platform's stated rule for configuration (CLAUDE.md §4.3)
and not a new compromise. The cost is that the server cannot index the notes: `SearchService.body`
knows `document@1`, files and chats, so an event is findable by title and not by the sentence in its
notes.

**Both — fields in `config`, prose in a `document@1` sibling.** Gets indexing back for the notes, and
splits one container's storage across two mechanisms with two failure modes and two write paths, for
the sake of a field that is usually empty and never longer than a line.

## Decision

**`container.config`.** An event's fields, and a literature source's BibTeX fields, are configuration:
short, structured, set by one person, read constantly.

Consequences follow for anything that reads them:

- the **plugin** owns the shape (`model.ts` in each package), and every reader goes through one
  `readEvent` / `readSource` that tolerates a container with no config, half a config, or a config
  written by a newer version;
- **`toText()`** is where the fields become prose for the agent, in the browser, per §5;
- **conflicts do not exist**: the later write wins, and nothing asks the user about it.

## Consequences

**What this makes easy.** A month view is one paginated `children` read. An event created by a mail,
by the agent or by a workflow is one `POST /api/containers` with a `config` — no CRDT session, no
second round trip, which is what let `calendar.createEvent` be a capability with no platform changes
behind it. The same is true of `literature.fromBibtex` importing two hundred entries.

**What this makes hard, and is therefore owed.**

- **The server indexes an event and a source by title only.** "The invitation that mentioned the
  annex" does not find it. Closing this means either teaching `SearchService.body` to ask a plugin
  for a projection — which the server deliberately cannot do (§5's `toText` is browser code) — or
  giving the platform a way for a plugin _service_ to submit indexable text. The second is the
  honest one and is M10-shaped, alongside the capability registry.
- **The agent reads them through the browser only**, for the same reason. `read_container`
  server-side sees the title and the config, not a projection.
- **Two people editing one event do not merge.** Accepted, and stated in `EventView.vue` where the
  debounced write is.

Reversing this means moving the fields into a CRDT and teaching the server one more layout; the
`readEvent`/`readSource` seam is where that would happen, and nothing outside those two modules knows
where the bytes live.
