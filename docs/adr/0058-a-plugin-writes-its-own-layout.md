# ADR 0058 — A plugin's service writes its own layout, and the assistant fills a table

- **Status:** superseded by [0036](0036-a-containers-text-is-its-plugins-answer.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-24

Builds on ADR 0001 (`document@1` is the platform's one layout), ADR 0010 (a service writes through the
API with a scoped token), ADR 0036 (a container's text is its plugin's answer) and ADR 0057 (a door
that refuses without a next step is where a turn ends). CLAUDE.md §4.1 for the single-writer rule,
Note.md §2.5 for where a capability's code may live.

## Context

The assistant can create every container type the product offers and fill almost all of them. Measured
against `qwen-38-27B` on 2026-08-24, ten tasks in `auto` mode with every approval answered yes: a
folder, a document, a nested project, a drawing, a file placeholder, a chat draft, a mail draft, a
calendar event and a workflow all came out right. One did not.

Asked for "a document called Capitals with a table in it listing three EU countries and their
capitals", it made the document, made a 4 × 2 table, and then:

1. called `table.fromCells` with the rectangle — _"the dev.note.table service refused that action"_;
2. called `edit_container` with the same rectangle — _"A table has no editable field called cells. It
   accepts: nothing."_;
3. printed the table it could not write into its answer, and offered to try another route.

Which is ADR 0057's opening paragraph again, one type across. The model had the data, the vocabulary
and the persistence; every door was locked and the last one said so in a sentence with no next step.

The cause is structural and older than the assistant. **A layout the platform does not own could be
read by a service and written by nobody but a browser.** `PUT /api/containers/:id/content` writes
markdown, because markdown is the one shape the platform can interpret (ADR 0001).
`GET /api/containers/:id/crdt` reads any shape, added by ADR 0036 so that a table's service could
describe its own cells. Between them was a gap the size of every type with a schema of its own —
`table@1`, `workflow@1`, whatever a plugin declares next — and `table.fromCells` lived in that gap: a
capability registered in a page (§2.5), reachable by a person's paste and by nothing on a server.

Two smaller things fell out of the same measurement:

- **`table.fromCells` was offered to the assistant anyway.** `invoke_capability` lists every
  capability whose manifest does not classify it `never`, and nothing in a manifest said where a
  capability's code lives. So it was in the list, it was called, and it answered with a refusal —
  a door with nothing behind it, costing a round out of the turn's budget every time.
- **The refusal blamed the wrong thing.** `callBackend` turned every non-2xx from a service into
  "the ⟨plugin⟩ service refused that action", which reads as a fault and invites a retry. A 404 from
  `serveRpc` is `unknown_action` and means something else entirely: this service has no handler by
  that name, so trying again will not help.

## Options

**Let the assistant write `table@1` through `edit_container`.** The platform would have to know what
a table is, which is the thing ADR 0001 exists to prevent, and the next plugin with a layout of its
own would need the same special case.

**A markdown syntax for cells, parsed on the way in.** The same shape ADR 0057 rejected for graphs,
and worse here: a GFM table already exists, cannot hold a pipe or a newline, and is precisely what
`table@1` was introduced to stop being.

**Run the capability in a headless browser.** The render service owns a Chromium (ADR 0006) and this
would be a second reason to. It would also make filling a table cost a page load, and make every
plugin's capabilities reachable only through a component nobody wrote for that purpose.

**Give a service the write it never had.** One route, symmetrical with the read that already exists,
guarded by the rule that already guards every other service call. The plugin that declared the layout
is the one that writes it — which is what "a plugin owns its own shape" has always meant, and had
simply never been expressible.

## Decision

### `PUT /api/containers/:id/crdt` — a Loro update, from the service whose plugin owns the type

The mirror of ADR 0036's read. `requirePluginService` and nothing else: a browser has the document
over the sync socket and has no business posting somebody else's bytes.

**An update, not a snapshot.** A snapshot is one peer's whole opinion of a document, and applying one
as though it were a change is how a service that read a second ago silently undoes whoever is typing
now. An update carries only what the writer did and merges with everything else — which is the entire
reason the content is a CRDT (D2). The SDK says so in as many words, because it is the one thing a
plugin author can get wrong here and not notice: `doc.export({ mode: "update", from })` against the
version that was imported, never `{ mode: "snapshot" }`.

**Its own types, strictly.** `AclService.requireService` also grants a service a child that two
manifests agreed on — a `file` inside a `mail-message` — and that is right for reading and writing a
container the service maintains through ordinary routes. It is not right for raw bytes: what those
bytes mean belongs to whoever declared the layout, and a service that may write them may write
anything at all into it. So this route checks `containerTypes` itself, and answers **404** rather than
403, for the reason `resolveService` does — a service must not be able to learn which container ids
exist outside its own types.

The update is applied as a peer's change and published to the sync hub, so a table the assistant
filled appears in front of somebody who has it open rather than on their next reload.

This does not loosen CLAUDE.md §4.1. The platform is still the only writer to Postgres; a plugin still
holds no database credentials and asks the platform for everything. What is new is that the thing it
may ask for is no longer only markdown.

### `table.setCells` — 🔵 write

`table.fromCells` **creates** a container and is what a person's gesture calls: the document plugin
turning a pasted `| a | b |` into a real table, routed through the platform so that neither plugin
imports the other. `table.setCells` is the same fill with the container already made, which is the
shape a turn needs — `invoke_capability` requires a container whose type declares the capability, so
the table has to exist first, and `create_container` has always been able to make one.

It replaces rather than merges, and says so in its own description, for ADR 0057's reason: merging a
rectangle into a grid of a different shape has no answer anybody would predict. The service reads the
platform's copy, clears it, fills it, and sends the difference.

### A capability says where its code lives

`browserOnly: true` on a capability declaration. A statement about **where the code is**, not about
who may call it — which is why it is not `humanOnly`, whose effect here happens to be the same and
whose reason is not: `mail.send` is closed because sending is not the assistant's to do, and
`table.fromCells` is closed because the server has no page.

What it buys is that the capability is not in the list a turn is given, and that asking for it by name
answers _"implemented in the browser and a turn has no page, so it cannot be called from here"_ rather
than _"the service refused that action"_. The general form of the same fix is in `callBackend`, which
now tells a 404 `unknown_action` apart from a 500 and says "does not implement" — a sentence
`operations/plugins.ts` had claimed in a comment since ADR 0035 and never actually produced.

## Consequences

- `serveTextProjection` takes a `handlers` map, so a projection service can answer a second question
  without being rewritten around `serveRpc`. `container.toText` is merged over it, so one cannot
  accidentally stop being a projection service.
- `clearGrid` joins `fillFromCells` in the table model. The pair is "replace the contents", and it
  deletes rather than starting a fresh `LoroDoc` — a new document shares no history with the one on
  the server, so its "update" would merge as a second table rather than replace the first.
- The route is a new authority worth watching: a service token now writes bytes the platform cannot
  interpret into containers of its own types. The bound is the type list on the token, which is the
  same bound every other service call has had since ADR 0010.
- **`workflow@1` deliberately does not use it.** A graph is written by `write_workflow` (ADR 0057),
  which plans it, reports its problems and switches the workflow off. A door that wrote graph bytes
  straight past that would be a way around all three.

## What it looks like now

The same request, the same model:

|                  | before                                 | after                                     |
| ---------------- | -------------------------------------- | ----------------------------------------- |
| the table        | 4 × 2, empty                           | 4 × 2, filled                             |
| `fromCells`      | offered, called, "the service refused" | not offered                               |
| `edit_container` | "It accepts: nothing."                 | not reached                               |
| the last word    | "You can type those in manually"       | the table, in the document, with the data |
