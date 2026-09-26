# 0021 — A record's fields are configuration, and its prose is a page under it

- **Status:** accepted
- **Date:** 2026-08-14
- **Revised:** 2026-08-15
- **Absorbs:** 0024
- **Related:** [0036](0036-a-containers-text-is-its-plugins-answer.md), [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md)

## Context

A calendar event (`Note.md` §7.9) and a literature source (§7.10) are **records**: a handful of short,
structured values — a start, an end, an all-day flag, a location; a citation key and BibTeX fields. They
are neither of the two shapes the platform already served:

- **a document** — `document@1`, a `LoroText` the server can read, index and merge;
- **a place** — a directory, a mail account: rows in the tree with `container.config` holding what
  configured them.

Both are read far more often than written: a month view draws forty events at once, a bibliography fifty
citations. And each has exactly one field that is not configuration — an event's **notes**, a source's
**comment** — which is where a person writes _about_ the thing. As a `<textarea>` it could hold
characters and nothing else: no lists, no embed of the paper discussed at the meeting, not indexed, and
each plugin was about to grow its own second-rate editor.

## Options

- **A CRDT document per record (`event@1`).** Drawing a month would open forty documents to find out
  _when_ they are, since the row would say only the title.
- **Fields in `config`, prose in a second schema inside the record.** Splits one container's storage
  across two mechanisms with two write paths and two failure modes. Rejected, and the objection stands.
- **Fields in `config`, prose in a separate `document` container beside it.** Taken.

## Decision

**A record's fields are `container.config`**: short, structured, set by one person, read constantly.

- The **plugin** owns the shape (`src/lib/model.ts` in each package). Every reader goes through one
  `readEvent` / `readSource` that tolerates no config, half a config, or one written by a newer version.
  Nothing outside those modules knows where the bytes live.
- **Conflicts do not exist**: the later write wins, silently — the platform's rule for configuration
  (CLAUDE.md §4.3). Two people editing one event do not merge; `EventView.vue` says so where the
  debounced write is.

**A record's prose is an ordinary `document` container filed under the record, created the first time
somebody writes any** (`packages/plugin-api/src/prose.ts`).

- `config` holds a pointer — `notesId` (event), `commentId` (source) — and none of the prose. A pointer,
  not "the first document under here", because a record may hold more than one page.
- The view mounts it with `ui.embed(id, element, { mode: "full" })` through the shared `ProseField` in
  `@note/editor-document/prose`: the whole document editor, embeds and cursors included, with no code in
  the calendar that knows what an embed is.
- **It exists only when it is not empty.** No page until "Add notes" is pressed, and `dropEmptyProse`
  removes it when the view closes if nothing was typed and nothing filed under it. The tree shows a row
  exactly when there is something to read; two hundred appointments are not also two hundred empty pages.
- **Old inline prose is carried over.** Anything still in `config.notes` — written by the invitation
  reader, by the agent's `edit` schema, or before this — is moved into the page on the next open and the
  field cleared (`carryOldNotes` in `EventView.vue`). The write lands before the clear, so a failure
  leaves both halves and the next open tries again.
- `toText()` reads the record and then the page.

`document.creatableIn` is `["*"]`. That widens nothing on its own: placement needs **both** ends to agree,
so a type holds a document only by naming `document` in its own `contains`.

## Consequences

- **A month view is one paginated `children` read.** A record made by a mail, the agent or a workflow is
  one `POST /api/containers` with a `config` — no CRDT session — which is what lets `calendar.createEvent`
  and `literature.fromBibtex` be capabilities with no platform changes behind them.
- **The server reads the fields through the plugin's service projection** ([0036](0036-a-containers-text-is-its-plugins-answer.md)), so the agent
  and the index see more than the title; the prose is a document and is searched, versioned, exported
  and read for that reason alone.
- **The prose is a second container**, so reading it is a second request — paid by `toText` and the
  export view, which are already async, and by no listing.
- **The tree grows a row per written note.** A record type whose prose is _usually_ written would have
  children that are mostly noise; neither of these is.
- **An emptied page is deleted when the view closes** — soft-deleted and recoverable, but a deletion
  nobody asked for by name. Revisit it if it ever surprises anybody.
- **The pointer can dangle.** A page deleted from the tree leaves `notesId` naming nothing; `findProse`
  treats a missing or reparented target as absent and the record offers the button again.
- A third record type that wants prose costs one `ProseField` and one pointer.

## History

- 2026-08-14 — An event's and a source's fields are `container.config`, last-write-wins, read through one
  tolerant reader; notes a config string (was ADR 0021).
- 2026-08-15 — The prose becomes a `document` container under the record, pointed at from config,
  created on first write and dropped when empty (was ADR 0024).
- 2026-08-19 — Title-only indexing and browser-only reading closed by the service-side projection
  ([0036](0036-a-containers-text-is-its-plugins-answer.md)).
