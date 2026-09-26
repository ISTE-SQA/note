# 0017 — A reservation is the box you drew, and the shell keeps one distance from it

- **Status:** superseded by [0016](0016-a-container-reserves-the-box-it-drew-and-chrome-climbs.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-13
- **Refines:** [0016](0016-a-container-reserves-the-space-it-uses.md)

## Context

ADR 0016 settled the mechanism: a container points at one of its own elements with `ctx.ui.reserve`,
the shell measures it, and floating chrome climbs over what it overlaps. It did not say _which_
element, and every composer in the product answered differently.

Three of them are the same design — an editor and a Send button, inside a full-width bar with a top
border, a background and a little padding — and each reserved a different part of it:

| view                  | reserved              | what the button ends up clearing          |
| --------------------- | --------------------- | ----------------------------------------- |
| the agent's composer  | the bar               | the bar, full width, in every pane        |
| RocketChat's composer | the bar               | the bar, plus its `0.6rem` of top padding |
| Excalidraw            | the library's islands | the islands themselves                    |

Two consequences, both visible on screen.

**The distance was not one distance.** The shell keeps a fixed gap above whatever it clears, so a
reservation drawn around the padding pushes the button that much further out. RocketChat's button sat
noticeably higher above its editor than the agent's did above its own — the same gap, measured from
two different places, which reads as one of them being wrong rather than as a difference in padding.

**A full-width bar has no corner to leave free.** This is the case ADR 0016 explicitly wanted to avoid
and reintroduced by the choice of element: a composer capped at `max-inline-size` leaves both corners
of a wide pane free, but the _bar_ it sits in never does. The button therefore always climbed, and in
a wide pane it climbed above a bar whose content stopped hundreds of pixels short of it — floating in
the middle of the conversation, pointing at nothing. It became visible when the shell stopped hiding
its button over the agent's own pane: what had been an invisible mismeasurement became a control
stranded in open space.

## Decision

**Reserve the box you drew, not the strip that positions it.** A reservation names the thing a person
can see and click — the composer's card, the row holding the editor and Send, the library's island.
Padding, margins and the full-width chrome that carries them are not reserved: nothing is drawn there,
nothing can be clicked there, and space the shell may not use is space taken from the person using it.

**The shell keeps one distance from every reservation.** `AGENT_BUTTON.gap` is that distance and it is
a single constant, so "how far is the button from the thing below it" has one answer across the
product. It is deliberately larger than the button's `inset` from the window edge: resting in the
corner the button has a frame below it, and sitting above a composer it has content below it, and the
same measurement reads as smaller against content than against an edge.

Together these give the property ADR 0016 was after and did not reach: in a wide pane the button stays
in its corner, because a capped composer genuinely does not reach it, and in a narrow one it climbs
exactly as far as it must.

## Consequences

- `ChatComposer` (the agent), RocketChat's `Composer` and `MailComposer` all reserve their content
  rather than their bar. Mail grew a `.mail-compose-body` element to have a content box to point at —
  the bar keeps the padding, the border and the background; the body keeps the layout.
- A plugin that has nothing in the corner still writes no code. Unchanged, and still the common case.
- Reserving _less_ than before means the button may now sit over a bar's own padding, on the same
  pixels as its border or background. That is intended: chrome may overlap chrome, and only a control
  must stay clear.
- The rule is a convention, not something the platform can enforce — `reserve` takes any element. The
  cost of getting it wrong is cosmetic and visible, which is the right kind of failure for a
  convention to have.

## Alternatives considered

**Measure the content box instead of the border box.** The shell could subtract each element's padding
itself and let plugins keep pointing at whatever they like. It is wrong for the case that motivated
ADR 0016: Excalidraw's islands are filled boxes whose padding is part of what you see, and subtracting
it would put the agent's button on top of them. "Where does this end, visually" is not derivable from
the box model; it is knowledge the author has.

**Give `reserve` an options bag** — `{ ignorePadding: true }`. A flag on every call site, describing
the same intent the element choice already carries, and one more thing to forget.

**Shrink the gap instead.** It would have made the two composers agree at one particular padding and
disagree at the next. The gap was not the difference; what it was measured from was.
