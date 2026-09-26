# 0031 — How wide something is belongs in the text, as a percentage

- **Status:** superseded by [0001](0001-a-document-is-markdown-source-in-one-dialect.md), which absorbed it on 2026-09-26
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

**The handle is the outline of the thing, not a strip beside it.** The edge being dragged always has a
border already drawn on it by somebody — the card's, a table's own outer grid line — so the handle
carries no hairline of its own and what lights up under the pointer is that border. It is positioned
against the box the container _marked as what it drew_ rather than against the card, because a table's
grid ends where its last column's border is and the card around it is a centimetre wider: the row
grips stand out there.

**How the columns divide the table is the same gesture one level down.** A `table@1` column carries a
`width` — a percentage of the grid, with the same "either all of them or none" invariant that keeps it
a set of proportions — and the boundary between two columns is a handle drawn exactly like the outer
one. The two compose: the outer edge says how wide the grid is, an inner edge says how it is shared
out, and because both are proportions, narrowing the table afterwards keeps the arrangement.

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
- **Whether the card's chrome is up is one custom property, not a selector each side reproduces.** The
  handle and the ⋯ button are siblings of the card rather than children of it — they have to be, since
  the card is a shadow host — so reaching for either takes the pointer _off_ the card, and anything
  keyed on the card's own `:hover` puts itself away exactly as it is being aimed at. The caption inside
  the shadow root did that, sliding back under the button it had made room for.
  `--cm-note-embed-menu-shown` is set by one rule listing every way the chrome is up and read by
  everything that has to agree; a custom property is what crosses the boundary, and `:host(:hover)` is
  the only alternative a stylesheet in there has. It needs a declared default on every wrapper for the
  reason the measured extents do: the property inherits _into_ nested embeds otherwise.
- The floor is 10% and the ceiling is 100%. Under the floor a handle cannot be grabbed to undo what it
  did, and there is no such thing as wider than the page.
- **What a container marked is clipped to the card before anything is placed against it.** A container
  can be wider than the box it was given — a table whose narrowest column is an unbreakable id cannot
  shrink past it, so a card dragged to 215px still holds a grid 819 wide, scrolling inside its own
  scroller. Those cells have real rectangles a hundred pixels beyond the card, all of them behind the
  clip, and chrome placed against them floats in the middle of the page beside a table that visibly
  ends somewhere else. The visible edge is the answer to every question the host asks.
- A table's column shares are honoured under **automatic** table layout, which makes them a strong
  preference rather than a law: a column cannot be dragged narrower than the longest word in it.
  `table-layout: fixed` would make them exact and cannot be used — fixed layout takes the table's width
  from its columns, and a percentage has no width until the table has one, so a fixed-layout table
  inside a card that is sizing itself to the table collapses to its minimum content (429px measured,
  for a grid whose text needs 753). Automatic layout keeps the intrinsic width the content's, so
  arranging the columns changes how the grid is divided and never how wide it is.
- A share must be written as a plain percentage. `calc((100% - var(--note-table-grip)) * 0.6)` — the
  obvious way to keep the shares clear of the column the row grips stand in — is valid CSS that
  Chromium's table layout silently ignores, leaving every column exactly the width it already had. The
  gutter gets a length of its own instead and the browser scales what remains.
