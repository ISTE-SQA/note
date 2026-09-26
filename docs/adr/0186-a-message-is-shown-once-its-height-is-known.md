# 0186 — A message is shown once its height is known, and a page holds the reader by a row

- **Status:** superseded by [0179](0179-a-transcript-is-a-bounded-window-held-by-a-row.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-16
- **Amends:** [ADR 0179](0179-a-transcript-is-a-window-around-an-anchor.md) — decision 2, "scroll
  position is held by measuring from the end nothing is being inserted at"

## Context

Two reports about the RocketChat transcript, both about the window ADR 0179 introduced.

- **"When I reach the top and keep scrolling it does not realise, and scrolling back a bit fixes it."**
  A page was put in place by holding the distance to the far end. That is right only while nothing
  comes off the far end — and once the window is full every page drops as many rows as it adds. The
  view moved by the height of what was dropped, which put a reader who paged up straight back at
  `scrollTop` 0; a scroller already at 0 fires no scroll event however hard it is pushed, and the
  scroll event was the only thing that asked for a page. The same happened at the bottom going down.
  A scroll that arrived while a page was in flight was dropped and never asked about again.
- **"A lot of after-load scrolling."** A row is not its final height when it is rendered: its files
  are listed a request later, a picture decodes, an embed mounts a plugin in a shadow root, and a
  quoted message inside that embed reads its own text. Every page rearranged itself for a second after
  it appeared.

## Decision

1. **The reader's place is a row, not an end.** The first shown row reaching below the top of the pane,
   and its offset, is kept on every scroll and re-applied after a page lands and whenever the
   transcript changes height under a reader who is not pinned to the newest message. It is correct
   whichever end grew and whichever end was trimmed.
2. **Pushing at an edge asks for a page** — a wheel, a swipe or a scroll key towards an end that is
   within reach — whether or not anything scrolled, and every page that lands checks the edges again.
   The pin to the newest message is only taken when the window reaches the present, so the bottom of
   a window paged into the past no longer drags the reader onto each page as it arrives.
3. **A row that enters the transcript is drawn `invisible` until it has settled** (`lib/settle.ts`): it
   takes its real space, so pinning and anchoring work on true heights, and it is shown once nothing
   in it is known to be pending — an unfinished `<img>`, an embed not yet mounted or showing the shell's
   skeleton or "Loading…", `data-chat-pending` from `MessageBody` and `MessageView` — and a row that can
   grow has held its height for 200 ms. A plain line of text is shown on the next frame. **Capped at
   2.5 s**, so a picture whose bytes never come cannot hide a message. A page keeps "Loading earlier
   messages…" up, and refuses the next page, until its own rows have settled. The indicator is an
   overlay rather than a line in the transcript, which moved everything under the reader twice a page.

## Consequences

- Opening a room shows "Loading…" over an empty pane for as long as its first page takes to settle —
  about 0.3 s locally with seven embedded documents and six quotes on the page, about 0.6 s at 300 ms
  of added latency — and then the room at its newest message, with no movement afterwards.
- A reader flinging faster than a page settles scrolls through the rows that are still hidden, and sees
  blank space there for that long. That was chosen over the rows moving under them.
- The pending markers are a contract between the settle check and what it looks into. Anything new that
  loads late inside a message should either mark itself with `data-chat-pending` or be caught by the
  quiet period; the cap is the backstop, not the mechanism.
