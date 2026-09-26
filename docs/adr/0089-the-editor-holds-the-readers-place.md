# ADR 0089 — The editor holds the reader's place

- **Status:** superseded by [0083](0083-an-embed-is-the-thing-itself.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-28
- **Follows:** [ADR 0083](0083-an-embedded-document-is-a-document.md) (what a card holds),
  [ADR 0020](0020-an-embedded-container-belongs-to-the-section-that-shows-it.md) (an embed is a line
  of the page)

## Context

Scrolling up a page of embeds, from the bottom, the reader is thrown back down: they arrive
somewhere, and a beat later the page has put them a screen lower. Reported 2026-08-28 — "I am further
up before being reset back a bit again" — and measured the same day on a page with nine embeds in it:
one throw of about a thousand pixels per pass, every pass.

Two mechanisms, and they compound.

**A card that is not drawn has no height.** CodeMirror draws what is near the viewport and gives
everything else the height its `estimatedHeight` claims, which for a widget that does not implement
it is one line of text. Every card in this document therefore _shrank to 56px_ the moment it left the
drawn range and grew back when it returned, so how long the document is depends on where in it the
reader is standing. Scrolling up took a thousand pixels out of the part above them, the browser
clamped the scroll position to what was left, and the reader landed somewhere they had not asked for.

**A card that is drawn is empty for the first hundred milliseconds.** The container inside it mounts
asynchronously; the widget is redrawn, measured while it is a strip, and the same collapse happens
from the other side — with the extra sting that the _measured_ height is now the wrong one.

Underneath both is a third fact, which is why nothing in CodeMirror caught this. It anchors the
scroll itself — it remembers the block at the top of the window and puts it back after a measure pass
— but only when the scroller is its own, when the editor has focus, or within 100ms of a wheel. This
editor scrolls in the pane's `ScrollArea` rather than in `.cm-scroller` (CLAUDE.md §3), a reader who
is reading has clicked nothing, and a container that mounts a beat after the wheel misses the window.
So the shrink was corrected, being simultaneous with the wheel, and the growth that undid it a moment
later was not.

## Decision

**An embed remembers how tall it was drawn, and says so.** `EmbedWidget.estimatedHeight` answers with
the height that container was last measured at, at that width, so a card outside the drawn range
holds its place in the height map. The number is only written down once the card has _settled_ —
300ms without changing size — because a card climbs to its height over several frames and remembering
one of the steps is remembering the collapse this is meant to prevent.

**A redrawn card holds its old size while its container comes back**, as a floor on the host, given up
after the same 300ms. The alternative to giving it up is a hole in the page that nothing closes:
a container that is genuinely shorter now, or one whose plugin never answers, would keep its seat for
the rest of the session.

**The editor anchors its own scrolling** (`scroll-anchor.ts`), because the scroller belongs to the
pane. It marks what is at the top of the window on every scroll and puts it back whenever the content
changes height — from a card's own resize observer, so the correction rides the same frame, and from
one on the content as a catch-all.

Two details are load-bearing:

- **The anchor is a drawn element, found by document position, not a line block.** Where a line _is_
  may only be asked inside a `requestMeasure` read, and those run _after_ the pass that re-read the
  heights — so the answer is always the layout as it is after whatever moved the page, and every
  correction measured zero. A position resolves to whatever is drawn there now, which survives the
  redraw a scroll causes; identity alone does not, and holding it that way skipped precisely the
  corrections that mattered.
- **The correction is a position, not a delta**: it asks where the anchor is against where it was, so
  when the editor does have focus and CodeMirror has already put the page back, the answer is zero.
  Two mechanisms doing the same arithmetic cannot double it.

An editor that scrolls itself — the composer — is left alone entirely, because CodeMirror covers that
case and an anchor taken in a draft must not be applied to the conversation around it.

## Consequences

- Scrolling a page of embeds moves the reader by exactly what they asked for, in both directions,
  measured per frame over a full pass: one throw per pass before, none after.
- Everything late gets the same treatment for free: a picture that loads above the reader, a
  collaborator's paragraph two screens up, a container that finishes mounting.
- What is _inside_ a card is still the card's own business. An embedded page virtualises its own text,
  so its card settles by a couple of hundred pixels the first time it is read; if the reader is inside
  that card at the time, the text under them moves. The anchor holds the top of the window, which is
  where it is drawn, and a nested view holding its own reader's place is that view's to do.
- The height memory is keyed by what the source says — container, mode, width — and lives for the
  page's session. The same embed at the same width in two panes of different widths can hand the
  other one a stale first guess, which the first measurement corrects.
