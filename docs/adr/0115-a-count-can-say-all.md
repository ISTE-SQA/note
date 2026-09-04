# 0115 — A count can say All, and there is one number box

- **Status:** accepted
- **Date:** 2026-09-04

## Context

Three things came out of one look at the MediaWiki site dialog, and they are the same thing at three
depths.

**A window has no way to say "everything".** `pages` and `categories` are counts — how many of the
wiki's pages appear in the tree, how many of its categories become folders — and a mirror of somebody
else's system is exactly where "all of it" is a thing people want. The form could only offer a number,
so the way to ask for the whole wiki was to know today's scan ceiling and type it. `0` was not
available as the sentinel either: on `categories` it already means _no_ categories, which is the
opposite answer, so the two fields would have had to disagree about what zero means.

**The number box was a native one, and native number inputs are worse than they look.** Three faults,
all of them invisible until a form has several:

- **The wheel edits the value.** A focused `<input type="number">` takes the wheel from the page, so
  scrolling `ConfigureContainerDialog` — a scrolling dialog full of numbers — with the pointer resting
  over a field silently changed the setting under it.
- **The spinner is drawn on hover.** Chrome shows its arrows only while the pointer or the focus is on
  the field, so exactly one control in a column of them looked unlike the rest, whichever one that was.
- **`minimum` and `maximum` were decoration.** The parser never read them, and the native attributes
  constrain the arrows and not a typed value: a schema saying `maximum: 5000` accepted 90000 and stored
  it.

**And the ring was cut off.** Every control paints its focus ring 3px _outside_ its border box, and
the dialog's fields are the full width of the scroll container, so the ring was flat down both sides.
That is the report this began as, and it reads as the field being cropped rather than as a ring being
clipped. The same shape was in the icon picker's grid, whose first row and left column sit on the
scroll box's edge.

## Decision

**`x-note-unlimited` on a `number` or `integer` property means an empty box is an answer.** The form
draws an **All** toggle beside the box; pressing it empties the box, and emptying the box by hand is
the same state. There is one piece of state — whether the box is empty — so the toggle and the value
cannot drift apart, and neither has to be kept in step with the other.

What is stored for All is **`null`**, not an absent key. Absent already means "no opinion, use the
plugin's default", which is what a site added before the field existed says; `null` is very much an
opinion. A field carrying the annotation is never reported as missing, whatever `required` says.

What "no limit" _means_ stays with whoever reads the setting. For the wiki it is the listing ceiling
in `service/source.ts`, and that is deliberately not the same as typing 5000: a pass walks up to
`MAX_SCAN` titles whatever the setting says, so All keeps meaning "everything a pass reaches" if the
ceiling ever moves, and nobody has to know today's number to ask for the whole wiki.

**`NumberInput` (`@note/ui/number-input`) is the one number box**, over shadcn-vue's `number-field`
(reka's `NumberField`), which the CLI installed as usual. It wears `Input`'s own classes so a form of
mixed fields is one design, draws its stepper itself so it is there whether or not a pointer is,
clamps to the schema's `minimum`/`maximum` on commit, and sets `disableWheelChange` — the arrow keys
still step, which is the half anybody wanted. The schema form and the three hand-written number inputs
in the product (an expiry in days, an offline limit in GB, a recurrence interval) all use it.

**A scroll container that holds controls carries 4px of padding**, and the fields keep their place
through a matching negative margin. A pixel more than the ring because a dialog centred by a translate
lands on a fractional pixel: 3px measured 2.9.

## Consequences

- A plugin can offer All on any count by adding one line to its `configSchema`. Nothing else in the
  form changed, and a schema without the annotation behaves exactly as before — an emptied optional
  field is still a removal.
- A setting that already stores a number keeps storing one; only All writes `null`. `readSettings` in
  the wiki's service tells `null` from absent, and a test holds that apart.
- `NumberFieldInput` renders `type="text"` with `role="spinbutton"`, so a test looking for
  `input[type=number]` finds nothing. The value is formatted for the locale, so `5000` reads `5,000`.
- The number box now commits **on blur and on Enter** rather than on every keystroke — reka's design.
  That is right for the two callers with a save button, and for the workflow node panel it means a
  numeric property is written when the field is left instead of half-typed.
