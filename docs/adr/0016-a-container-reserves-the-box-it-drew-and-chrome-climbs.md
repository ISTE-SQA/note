# 0016 — A container reserves the box it drew, and the shell's floating chrome climbs over it

- **Status:** accepted
- **Date:** 2026-08-13
- **Revised:** 2026-08-13
- **Absorbs:** 0017
- **Related:** [0052](0052-a-platform-type-can-have-a-plugins-face.md)

## Context

The shell floats buttons over the bottom right corner of the pane area — the agent's, and any other a
plugin registers with `ctx.ui.corner` ([0052](0052-a-platform-type-can-have-a-plugins-face.md)). Inside a pane, that corner belongs to whatever
plugin is rendering there, and plugins put things in it: a composer's Send button, Excalidraw's help
button, a calendar's or mailbox's floating action button. A floating control on top of another control
is not cosmetic; the one underneath cannot be clicked at all.

The first answer was `--note-inset-bottom-end`, a custom property every plugin added to its own
padding. It was backwards: every plugin paid for a button it could not see, the reservation was a guess
(a capped composer does not reach the corner at all), and one number cannot describe a set of boxes.

## Decision

**The container declares what must stay clear, as an element; the shell measures it and moves its own
chrome.**

`ctx.ui.reserve(element)` registers one of the plugin's own elements and returns the release.
`packages/client/src/state/reserved.ts` keeps the registry and measures every reservation with
`getBoundingClientRect()`; `clearanceAbove()` decides where a floating control may sit, and
`ShellView.vue` applies it to the corner column.

- **A rectangle, not a height.** `clearanceAbove` intersects the control's own box with the
  reservations and climbs only over what it actually overlaps, so a composer capped at 40rem in a
  90rem pane leaves the corner free without anybody special-casing it.
- **Measured, not declared.** A reservation is a live element, so a box that grows as somebody types, a
  control that moves when the sidebar is dragged and a panel that appears with a selection are one code
  path. A `ResizeObserver` on every reserved element catches size changes; `observeLayout` watches the
  pane area and the window for moves that resize nothing, and `remeasureReserved()` re-measures on the
  next frame for callers that changed the layout themselves.
- **The control climbs; it does not slide.** When the corner is taken the button moves straight up,
  over the highest box it touches, and asks again, because clearing one box can move it into another.
  The corner is where the button lives; one that wanders along the bottom edge is harder to find. The
  move is a CSS transition on `bottom`.
- **Reserve the box you drew, not the strip that positions it.** A reservation names what a person can
  see and click — the composer's card, the row holding the editor and Send, the library's island.
  Padding, margins and the full-width bar that carries them are not reserved. A full-width bar has no
  corner to leave free, so reserving it strands the button above a composer that stopped hundreds of
  pixels short of it.
- **The shell keeps one distance from every reservation.** `CORNER_BUTTON.gap` (20 px, in
  `ShellView.vue`) is a single constant, deliberately larger than its `inset` (16 px) from the window
  edge: against content the same distance reads as touching, against the frame as a margin.
- **Visibility, not layout.** A pane hides inactive tabs with `visibility: hidden`, not `display: none`,
  so their scroll offsets survive — and their boxes stay measurable. `checkVisibility()` (with
  `visibilityProperty` and `opacityProperty`) decides whether a reservation counts; unlike
  `closest("[inert]")` it sees through shadow roots. A background tab keeps its reservation registered
  and is simply not measured.
- **Registering is a write and must not also be a read.** The registry is a plain array and the
  reactivity is a `generation` ref _set_ from a plain counter. Held in a `shallowRef` read by every
  registration, two reserving effects (two agent chats side by side) invalidated each other for ever and
  the window died with a `RangeError` out of `flushJobs`.

## Consequences

- A plugin with nothing in the corner writes no code, which is the common case, and the shell can add
  floating chrome without touching a plugin.
- Current reservations: the agent's `ChatComposer` (its card), RocketChat's `Composer` (the
  `chat-composer-row`), mail's `MailDraft` (its content box) and `MailAccount`'s floating button, the
  calendar's floating button, event card and quick-create card, and Excalidraw's islands.
- Reserving library DOM — Excalidraw's footer, which the plugin does not own — means selecting it by
  class and rescanning, because it mounts after the editor's API arrives and is rebuilt when the pane
  turns narrow. A class that disappears in a future version costs a reservation, which is the state
  before this existed.
- The button may sit over a bar's own padding, border or background. That is intended: chrome may
  overlap chrome, and only a control must stay clear.
- "The box you drew" is a convention, not enforced — `reserve` takes any element. Getting it wrong is
  cosmetic and visible. The shell must not subtract padding itself instead: Excalidraw's islands are
  filled boxes whose padding is what you see, and where a thing ends visually is the author's knowledge.
- The shell must not scan panes for obstacles either: no rule tells "a control that must stay
  clickable" from "the last paragraph of a document".
- `--note-inset-bottom-end` is gone. Nothing reads it.

## History

- 2026-08-13 — `ctx.ui.reserve` and `state/reserved.ts` replace `--note-inset-bottom-end`; the agent
  button climbs over measured reservations (was ADR 0016).
- 2026-08-13 — A reservation is the visible content box, not its bar; one gap constant above every
  reservation (was ADR 0017).
- 2026-08-20 — The agent's button became one of the plugin-registered corner buttons, and
  `AGENT_BUTTON` became `CORNER_BUTTON` ([0052](0052-a-platform-type-can-have-a-plugins-face.md)).
