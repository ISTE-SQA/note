# 0024 — The prose of a record is a document under it

- **Status:** superseded by [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-15
- **Amends:** [0021](0021-an-event-is-configuration-not-a-document.md)

## Context

ADR 0021 decided that a calendar event and a literature source are **configuration**: a start, an end,
a citation key — short structured values one person sets and everything reads. That is still right,
and the month grid that draws forty events out of one `children` page is the proof.

But each of those types has exactly one field that is not configuration. An event has **notes**; a
source has the thing you actually wanted to write down about it. 0021 stored both as characters in
`config`, and drew both as a `<textarea>`, on the grounds that such a field is "usually empty and
never longer than a line".

That turned out to be a statement about the box rather than about the field. A textarea can hold
characters and nothing else, so:

- an agenda is a paragraph rather than a list, because there are no lists;
- the paper being discussed cannot be **embedded** in the notes of the meeting about it, and neither
  can the table of what everybody is bringing — the one thing this product is for;
- the server does not index it (`SearchService.body` knows `document@1`), so the sentence you wrote is
  not findable;
- and both plugins were about to grow their own second-rate editor, separately.

0021 did consider this. Its third option was "fields in `config`, prose in a `document@1` sibling",
and it was turned down for splitting one container's storage across two mechanisms with two write
paths. That objection stands. The option this ADR takes is a different one, which 0021 did not
consider: not a second schema inside the record, but **a separate container beside it**.

## Decision

**The prose of a record is an ordinary `document` container, filed under the record, created the
first time somebody writes any.**

- The record's `config` holds a pointer — `notesId`, `commentId` — and nothing of the prose itself.
  A pointer rather than "the first document under here", because a record may end up holding more
  than one page and picking one at random is not a behaviour worth having.
- The record's view mounts it with `ui.embed(id, element, { mode: "full" })`. What appears is the
  document plugin: its slash commands, its drag-and-drop, its embeds, its collaborative cursors. The
  shared `ProseField` in `@note/editor-document/prose` is the whole of the code, for both plugins.
- **It exists only when it is not empty.** No page until the button is pressed; the page is removed
  again when the view closes if nothing was typed and nothing was filed under it. So the tree shows a
  row exactly when there is something to read — which is the behaviour asked for, and what keeps a
  calendar of two hundred appointments from being two hundred empty pages as well.
- The old inline field is **carried over, not abandoned**. Anything still in `config.notes` — an
  event made from a mail invitation, one written before this, one the agent wrote through its `edit`
  schema — is moved into the document the next time the record is opened, and the field cleared.
- `toText()` reads the record and then the page, so the agent is told what somebody wrote.

`document.creatableIn` becomes `["*"]` to allow it, which is the answer the `file` type already gives
and widens nothing on its own: placement needs **both** ends to agree, so a type holds a document only
by naming `document` in its own `contains`.

## Consequences

**What this makes easy.** Everything a document can do, the notes of an appointment can do, with no
code in the calendar plugin that knows what an embed is. The page is searched, versioned, exported and
readable by the agent because it is a document and for no other reason. A third record type that wants
prose costs one `ProseField` and one pointer.

**What this costs.**

- **A record's prose is a second container**, so reading it is a second request. Every caller that
  wants it is already `async` — `toText`, the export view — and no listing needs it, so this is paid
  where it is asked for and nowhere else.
- **The tree grows a row per written note.** That is the point, and it is also the thing to watch: a
  record type with prose that is _usually_ written would be a type whose children are mostly noise.
  Neither of these two is that.
- **An emptied page is deleted when the view closes.** Soft-deleted, like everything else, so it is
  recoverable; but it is a deletion nobody asked for by name, and it is the one line of this decision
  that would be worth revisiting if it ever surprises anybody.
- **The pointer can dangle.** A page deleted from the tree leaves `notesId` naming nothing;
  `findProse` treats a missing or reparented target as absent, and the record offers the button again.

0021 is amended, not superseded: an event's _fields_ are still configuration, and everything that ADR
says about the month view, about last-write-wins and about the search index being title-only for those
fields is unchanged.
