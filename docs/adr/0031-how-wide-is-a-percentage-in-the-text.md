# 0031 — How wide something is belongs in the text, as a percentage

- **Status:** accepted
- **Date:** 2026-08-17

## Context

Everything embedded in a document was the width of the page. That is one rule, it is simple, and it
is wrong three times over.

- A **calendar event** drawn in a chat message became a card the width of the room with a date block
  in its far-left corner and two short lines beside it. There is no width at which an appointment
  becomes more informative.
- A **table** three short columns wide sat at the left of a card the width of the page. Everything the
  editor drew against that card — the ⋯ button, the selection ring — had to be taught to measure the
  container's own extent through two shadow roots in order to find the thing it was decorating
  (`traceExtent`). The frame and the content had simply parted company.
- A **drawing** or an embedded document filled a maximised window, because there is no width at which
  those are finished either. Prose has a measure for exactly this reason; the things in the document
  that are not prose had none.

And underneath all three: whatever default is picked, it will be wrong for some particular embed in
some particular page, and there was no way for the person reading the page to say so.

## Decision

**Three answers, in order of who knows best.**

1. **A type that knows how wide it is says so.** `ContainerTypeImpl.embedSize: "natural"` — the card is
   sized to what the container drew (`inline-size: fit-content`) and no wider. A calendar event and a
   table are the two that say it today. It costs the card its `contain: inline-size`, which is the
   trade being made: containment means _there is no intrinsic size to fit to_, so declaring `natural`
   is a promise that the type's minimum width is modest. Everything else keeps the containment and
   the guarantee that goes with it.
2. **Everything else is capped at a measure**, `embedSize: "measure"` and `--note-embed-measure`,
   32rem — the same idea as the 56rem measure prose already had, and a cap rather than a size, so a
   small thing stays small. It is the default because it is the safe answer.
3. **A type that is _part of the page_ takes the page's width**, `embedSize: "page"`. This is the
   answer for what also refuses the card because it is prose — a wiki page rendered as the document
   around it, a citation in the sentence quoting it. Capping those would draw a column of text
   narrower than the column of text containing it, with nothing on screen to explain the narrowing.
4. **A width written on one embed beats all three.** `!embed[…]{mode=embed,width=45}` and, for a
   picture, `![alt](src){width=45}`, set by dragging the handle on the trailing edge and removed by
   double-clicking it.

**The width lives in the document text.** It is the same decision ADR 0001 made about the embed
itself, for the same reasons: it moves with the text under a CRDT splice, undoes as one operation,
copies when the text is copied, syncs to everybody reading, and needs no second store that could fall
out of step with the document. A width kept in view state would be a fact about one person's session;
a width kept in a side table would be a fact somebody has to garbage-collect.

**It is a percentage, and there is deliberately no pixel form.** The same document is read in a pane,
in a split pane, in a chat message, in a mail and on a page of a PDF. `640px` is a number that was
true of the window somebody happened to have open; "half the width of whatever this is in" is a
statement about the layout, and survives all five.

## Consequences

- The chrome the editor draws is simpler where it was hardest. `traceExtent` now falls back to the
  **card's** box rather than the frame's, so a type that marks no extent gets its ⋯ button in its own
  corner and its ring around its own edges without marking anything.
- A picture can carry an option list, which markdown has no syntax for. The addition is as narrow as
  it can be made: the tail is claimed only when it parses as an option list _and_ names a width, so
  `![a](b){citation needed}` is still a picture followed by two words. It is stripped from anything
  leaving the product (ADR 0030's rule, applied again): `{width=45}` under a photograph in somebody's
  mail client is noise from a dialect they do not have.
- Resizing must not remount. `EmbedWidget.eq` deliberately ignores the width and a view plugin applies
  it to the DOM instead — the same bargain `embed-select.ts` makes for the selection ring, and for the
  same reason: a widget that is not `eq` to its replacement is destroyed, and destroying an embed
  destroys the container mounted in it, CRDT subscription and all. Sixty times a second, during a drag.
- Two hosts that mount an event themselves rather than through the renderer — the chat invitation card
  and the mail reader's — read `data-note-embed-size` off their own mount point and shrink to fit. A
  host that draws its own border around an embed has to, or the border is the only thing left that is
  the width of the page.
- The floor is 10% and the ceiling is 100%. Under the floor a handle cannot be grabbed to undo what it
  did, and there is no such thing as wider than the page.
