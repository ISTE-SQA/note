# ADR 0088 — A search finds the page, and lands on the words

- **Status:** superseded by [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-28
- **Follows:** [ADR 0084](0084-a-block-of-a-page-belongs-to-the-page.md) (what a block of a page is),
  [ADR 0087](0087-opening-is-a-gesture-a-container-can-capture.md) (the capture and the `reveal` this
  extends), [ADR 0059](0059-search-is-a-question-a-container-answers.md) (the seam itself),
  [ADR 0064](0064-a-hit-row-says-what-the-reader-cannot-see.md) (what a result row is for)

## Context

Search for a word that somebody typed into a table on a page, and this is what the product did:

- The result was called **"Table"**, under a document that was often not in the list at all, because
  the page's own text did not contain the word — the table's did, and a table is a container with a
  `search_document` row of its own.
- Clicking it opened the **page** (ADR 0087: the document captures its blocks) and scrolled to the
  card, where it stopped. The word was somewhere in the grid, to be found by eye, in something the
  reader had just searched for by name.

Both halves are the same mistake, from the two ends. A table made on a page is a container so that two
people can edit one grid and so that its cells can hold what a cell can hold — not because anybody
thinks of it as a thing filed beside the page (ADR 0084 says exactly this, about undo and drags). The
index does not know that, the result list did not either, and `reveal` stopped at the boundary between
the page and the container in it.

The stopping point is the interesting one. `reveal` is asked of **one** instance: the view in the tab
(ADR 0059, ADR 0087). A page that captures answers it by scrolling to the block, which is all a page
can do — the block is a `!embed[…]` line to the page, and everything inside it belongs to a plugin the
page has never heard of. The container mounted in that card is the only thing that knows where in
itself the words are, and nothing ever asked it.

There is a second gap behind that one: even asked, it could not answer. The platform's index holds one
row per container, so a hit on a table carries **no position** — no cell, no offset, nothing but the
container id. The thing that knows where to look is the search box, and what it holds is the words.

## Options

**Index a block's text into its page.** Then a search for the word returns the page, with no second
row and no second step. It also returns the same words twice for a reader who searches inside the
table, doubles what a page's projection costs on every edit of every block, and makes a table's ACL a
lie — the row is stored under the page's id, so a table nobody may read is text everybody can search.
Rejected: `toText` deliberately excludes embeds for this reason.

**Give the hit a locator on the server.** The indexer would have to understand each type's coordinate
system — cells, pages, message ids — which is precisely the knowledge ADR 0059 moved into the plugins.
Rejected.

**Carry the words, and let each type find them in itself.** Chosen. The type already has the code: a
container that implements `search` for `Ctrl+F` can find a word in itself by definition, and that is
the same walk. What was missing was the words.

## Decision

**`RevealTarget` carries `query`** — what was typed, when the target came from a search box. It sits
beside `locator` and says the other half of the sentence: a `locator` says _where_ and is written by
the provider that found it; a `query` says _what_ and is written by whoever typed it. Every search
surface fills it in (the palette, the start page, a container's own panel); every type may ignore it,
and must tolerate it not matching — the index stems words and matches prefixes, so the words are not
always literally in the text they found.

**A reveal into a page carries on into the container the page embeds.** After the view's own `reveal`
answers, the shell looks for an instance of the _target_ mounted inside that view — `<hostKey>/<id>`,
or deeper — and asks it the same question. Two things make this safe to do by default:

- It only happens when the view showed something **other than the target itself**, which is the
  capture case and no other.
- Every way it can miss ends in what the page already did. A page that does not embed the target, a
  type with no `reveal`, a `reveal` that answers `false`: the reader is on the page, at the block,
  which was a correct answer before this ADR and still is.

The wait for the card to fill is **bounded**, unlike the queue capture uses (`whenContainerShown`).
That queue waits for "the thing you asked to open" and the honest end of waiting is the tab closing;
this one waits for something _inside_ it that may never exist, and a request that waited for ever
would fire whenever that container was next embedded in that view — an hour later, three screens away.

**A block of a page is drawn as its page in a result list, and a list holds one row per place.** The
row shows the page's name, the page's icon and the page's path, with the block's snippet, which was
always the only part of the row that was about the block. Three conditions, and each is the difference
between this and a wrong guess: the type says it is part of a page (`partOfPage`), its parent is what a
click would open (`openCapture`), and that parent is not the container being searched — inside a page's
own panel the page is the subject of every row and the block's name is the only thing left that tells
one row from another.

## Consequences

- A word in a cell is one result, named after the page, and clicking it puts the caret in that cell
  with the word selected. A word in a page and in its table is still one result.
- The first match, in reading order, is where a reveal lands — the same rule every other "go to it" in
  this product follows. Asking for the next one is what a container's own `Ctrl+F` is for.
- A type that wants this does nothing to get the row; it implements `reveal` for a target with no
  locator, which is a few lines beside the `search` it already has. The table does it by walking its
  grid; the document does it by looking in its source, which also gives a hit on a page — rather than
  on a block of one — a caret on the words instead of the top of the page.
- `partOfPage` is read from the loaded bundle, so a row drawn before its plugin has loaded is drawn as
  itself. It is the same fact `isAPage` reads for undo, and moving it into the manifest — where
  `openCapture` and `structural` live — would let the shell answer without the bundle. Not done: it
  would be a second declaration of one fact, and the window is one boot.
