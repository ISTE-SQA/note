# ADR 0077 — One page, many editors, one selected card

- **Status:** superseded by [0072](0072-a-table-cell-is-the-document-editor-in-a-box.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0072](0072-a-table-cell-is-a-page.md) — which turned one editor per page into a
  dozen, and is why the assumption below stopped holding
- **Follows:** [ADR 0076](0076-a-cell-is-a-box.md) — the same report, the other half of it

## Context

A block embed is one object, and `embed-select.ts` is the state that says which one is selected: a
ring round the card, no caret, arrow keys off it, Backspace to remove it. It is a `StateField` on an
`EditorView`, which was the whole answer when a document was one editor.

It is not one editor any more. Since ADR 0072 every table cell is an editor; a document embedded in a
cell is another; a table in _that_ is another again — nested through shadow roots, and mounted from
different plugin bundles. Each has its own copy of the field, and none of them has ever heard of the
others.

So the ring did not move, it accumulated. Reported on 2026-08-26 from a screenshot with three
highlights in it: a file card ringed in the page, a document card ringed in a table cell, and a third
cell filled as the focused one — "it seems like these are separate documents with no selection sync".
They are separate documents, and text selection between them is meaningless. The _ring_ is not text.
It means **this is the object you are acting on**, and there is exactly one of those on a page.

## Options

### What coordinates them

**A module-level variable in `embed-select.ts`.** Rejected, and it is the first thing anybody would
write. Each plugin builds its own bundle, so the table plugin's copy of this module has its own copy
of that variable; two editors in two plugins would each be sure they were the only one.

**A registry on the shell (`window.note…`, a plugin API call).** Rejected as too much machinery for
one bit, and it puts a cross-plugin contract in the platform for something the editors can settle
between themselves. It would also need every editor to deregister reliably.

**An event on `document`.** Chosen. It crosses shadow roots and bundles because it is just a DOM
event, it needs no registry to keep in step, and the `detail` — the claiming `contentDOM` — is
identity enough for every listener to tell "me" from "somebody else".

Bubbling would not do: an event dispatched from an editor reaches its ancestors, and a cell's editor
is a _descendant_ of the page's. Both directions have to work, and `document` is the one place all of
them can meet.

### Focus, or blur

**Clear on blur.** Rejected. "Nothing has focus" is not "nothing is selected": a card's ⋯ button, its
resize grip and a confirmation dialog all take focus off the editor, and every one of them is a thing
being done _to the selected card_. Clearing on blur takes the ring away exactly when the menu that
acts on it opens.

**Claim on focus.** Chosen. An editor that takes focus says so, and the others drop their rings.
Focus is single by construction, so "at most one" falls out of the browser rather than out of our
bookkeeping — and a click that lands on no editor at all leaves the ring where it was, which is what
the ⋯ button needs.

### Why containment is the wrong test

It is worth naming because it is the obvious implementation and it silently does nothing. A cell's
editor is _inside_ the page editor's `contentDOM`, so "is the focus still within me" is true for the
page editor while the caret is in a cell. The check reads correctly and describes the bug.

## Decision

1. `onlySelectionOnThePage()` in `embed-select.ts`, part of `embedSelection()`. On `focus` of an
   editor's `contentDOM` it dispatches `note-embed-claim` on `document` with that element as
   `detail`; every editor listens, and one whose `detail` is not its own clears `selectedEmbedField`.
2. `showSelected` re-marks when **the field alone changes**. It watched `selectionSet`, `docChanged`
   and `viewportChanged`, which covered every way the field used to move; a claim carries none of
   them, so the state was right and the ring stayed on screen — the same bug one layer in.
3. Two e2e tests in `documents.spec.ts`, both checked by putting the bug back. The ring is counted
   **over the whole page**, because an assertion scoped to one editor passes either way.

## Consequences

- At most one card is ringed at a time, wherever it is, and moving the caret into a cell releases the
  page's.
- Editors coordinate through a DOM event with no registry, which means nothing to unregister and no
  way for a destroyed view to hold the claim. A view that is torn down simply stops listening.
- The event name is now a small piece of shared vocabulary between bundles, on the same footing as the
  `data-note-*` attributes the editor and the shell already agree on.
- **A second thing from the same screenshot, fixed with it and not an architectural decision:**
  `.note-markdown` is centred with `margin-inline: auto`, and an auto cross margin on a flex item
  turns off the stretch it would otherwise get. The box is then sized to its content — which excludes
  the thing that most needs the room, because a card carries `contain: inline-size` and contributes no
  width at all. A rendered document embedded in a table cell measured 132px inside the 238px it had
  been given, with the card inside it at 132 and every word broken one letter to a line. Stating
  `width: 100%` restores the stretch and keeps the centring, since the auto margins then have only the
  space past `--note-measure` to divide.
- **Not changed:** text selection still stops at an editor's edge. A cell and the page around it are
  different documents (different `LoroText`s, sometimes different containers), and a sweep across both
  has nothing to select.
