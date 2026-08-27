# ADR 0083 — An embedded document is a document, and can be typed in

- **Status:** accepted
- **Date:** 2026-08-27
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — a cell is an editor inside an editor, which
  is the same shape this gives an embed
- **Related:** [ADR 0001](0001-a-document-is-a-crdt.md) — the CRDT binding this changes one line of

## Context

Reported on 2026-08-27: "document embeds should be editable".

A document embedded in a page was a **rendering**. `DocumentView` showed its editor only in `full`
mode; everywhere else it drew read-only markdown, and the comment beside the rule gave the reason:

> an embedded document is read there and edited by opening it, which is also the rule that keeps two
> editors from binding the same CRDT text in one page.

That second clause is the real one, and it turned out to be half true. Binding two editors to one
`LoroText` does not corrupt anything — `ctx.document` is reference-counted, so both get the same
handle, and the CRDT merges what they write exactly as it merges two people. Measured with the same
document embedded twice in one page and typed into: the word landed **once**, and the document in its
own tab agreed.

What did go wrong is that the second editor **never saw it**. `SyncBinding` skipped every event whose
`by` was `local`, reasoning that this peer's edits are already on screen. That is true of one editor
and false of two: the other view is this peer too, so it skipped a change it had never drawn and sat
stale until something remounted it.

## Decision

1. `DocumentView` is editable in `embed` as well as `full`, permission allowing. `sidebar` and the
   export stay read-only: a sidebar entry is a two-line preview and an export is a snapshot.
2. Embedded, it mounts the editor **without a scroller of its own** — the page around it already
   scrolls, which is what `paned` has always meant here.
3. `SyncBinding` asks "did _I_ write it" instead of "did this peer write it": each binding stamps its
   own origin on `doc.commit` and skips only that. Another view here, a colleague, an import from the
   server, the agent writing through a capability — all changes to draw.
4. An undo is the one case the origin cannot separate, because Loro fixes it: the undo binding puts
   its changes into its own view so the caret can travel with them, so that view is named in
   `undoingIn` while it runs and stands back, and every other view draws the undo as the remote edit
   it is to them.

## Consequences

- A document embedded in a page is typed in where it stands, and what is typed reaches the document
  itself — verified in a browser, including the same document embedded twice, where both editors now
  show the same text and the word lands once.
- Undo and redo still work in a single editor, checked in the same run: two bursts, undo takes the
  last one, redo puts it back, a second undo empties the document.
- **Found, not fixed:** `Ctrl+Shift+Z` does not redo — it undoes again, emptying a document that had
  one burst left. `Ctrl+Y` redoes correctly, so the bug is in the keymap and not in the undo manager.
  It predates this and is unrelated to it.
- **Still one stack per container.** A page, a table on it and that table's cells are three CRDT
  documents with three undo managers, so `Ctrl+Z` in one does not take back an edit made in another.
  That is the subject of its own piece of work.
