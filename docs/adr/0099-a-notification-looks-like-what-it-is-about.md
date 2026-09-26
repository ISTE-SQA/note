# ADR 0099 — A notification looks like what it is about

- **Status:** superseded by [0053](0053-a-notification-is-something-you-asked-for.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Refines:** [ADR 0053](0053-a-notification-is-something-you-asked-for.md) — a notification is
  something you asked for

## Context

Every row in the notification centre carried a line under its title reading
`Note itself · workflow.notify`.

That line is the **mute key** of `Note.md` §9 — the `source` and `kind` pair a mute rule matches
against — and it was put on the row when a notification could plausibly come from several places: a
mailbox, a chat, an export. ADR 0053 then settled that nothing in this product notifies on its own
initiative. What is left is one emitter, the workflow `notify` node, and one attribution: the runner
emits through a **user** actor, whose source is always `shell` (`NotificationService.authorise`), so
every row in a real centre says the same fourteen characters. A label repeated under every item is not
a label; it is furniture the eye has to step over on the way to the title, and it was the second thing
read on every row.

Removing it leaves a gap, and the gap is the interesting part. Rows in that list were distinguished by
their **text alone** — same brand-coloured dot, same layout, twelve of them from the same workflow.
Nothing on a row said what kind of thing it was or how much it mattered, and the platform is in no
position to say: it does not know that this invoice is late and that one is not.

The workflow's author does know. They drew the graph, and by the time the `notify` node runs, a branch
or a model or a transform upstream has usually already worked out which case this is.

## Options

**A hard-coded severity enum** (`info` / `warning` / `error`) on the notification, drawn by the shell.
Familiar, and wrong for this product: it makes the platform the authority on what "warning" means,
when the only thing that knows is the graph. It also fixes the vocabulary — a workflow that wants to
distinguish "three people replied" from "nobody replied" has no severity to express that with.

**Free-form appearance** — a hex colour, an SVG, a badge string. Rejected on the same grounds as a
container's colour: a hex chosen in daylight is illegible at night, and markup from an emitter is
markup in the DOM.

**A name and a palette colour, chosen by the emitter.** Taken.

## Decision

A notification carries an **`icon`** (a lucide name) and a **`color`** (one of the eight
`labelColors`), both nullable, both the emitter's to choose. The `source · kind` line is gone from the
row; the mute key still lives in the settings dialog, which is where somebody acts on it.

Four things follow, and each is a rule rather than a detail:

1. **Names, never values.** The colour is a palette name resolved through `--note-label-*`, which the
   shell redefines per theme — the same mechanism, and the same eight colours, a container or a
   workspace is tagged with. The icon is a lucide name resolved through `sidebar/icons.ts`. Nothing
   an emitter sends reaches the DOM as anything but a class or a CSS variable name.
2. **The platform assigns no meaning to any of them.** Red is not "error". A workflow that draws red
   for "this needs you today" and slate for "for the record" is stating its author's priority scheme,
   which is the only kind that survives contact with somebody else's centre.
3. **The fallback is the shell's, and it is by `kind`.** `workflow.*` gets the `workflow` glyph and
   anything else gets `bell`, in `notifications/appearance.ts` — one place, so the row and the hover
   preview cannot disagree. An icon name this browser's lucide build does not know falls back the same
   way, which is what makes an unknown name harmless rather than an empty box. There is no way to ask
   for _no_ glyph: a row with a hole where every other row has a mark is worse than either.
4. **Both are input ports on the notify node, not plain configuration.** That is the whole point —
   how much something matters is usually what the step above just worked out, so a branch can wire
   `"red"` into one notify node and `"green"` into another, and a transform can compute either. They
   are answerable in the properties panel too, as bindings, drawn as a glyph button and eight swatches
   rather than as the text boxes the generic binding section would give them. A colour that arrives
   outside the palette is **dropped, not failed on**: losing a notification over `"grean"` would hide
   the thing somebody asked to be told about.

The unread mark moves from a dot to the **left edge of the row**, in the brand colour, because the dot
and the glyph were two marks competing to be looked at first and only one of them says what the
notification is. The timestamp moves to the top right, where it costs no line of its own.

`UiApi.pickIcon` is new and is what makes point 4 usable from the workflow plugin: the shell's icon
grid, as a promise, mounted once in `App.vue` beside the container picker's host. It resolves to a
name, `null` for "no icon", or `undefined` for a cancel — three outcomes, because a caller that
cannot tell "clear it" from "leave it alone" wipes an icon every time somebody presses Escape.

## Consequences

- Two nullable columns on `notification`, folded into `0000_init.sql` as every schema change here is.
- The icon grid is a plugin capability now. It was already the only place that knows which of lucide's
  seventeen hundred names resolve; a plugin that shipped its own would bundle them a second time or
  offer a shortlist that the wanted icon is not on.
- `notifications/source.ts` is deleted. `sourceName` existed to turn `dev.note.document` into a
  readable name for that line, and nothing else called it.
- A plugin service emitting a notification may set both fields as well. Nothing in this product does —
  ADR 0053 still holds — but the mechanism is general because the route is.
- To reverse this: the columns can stay null and the row falls back to one glyph for everything, which
  is what it looked like before. The `source · kind` line does not come back with them.
