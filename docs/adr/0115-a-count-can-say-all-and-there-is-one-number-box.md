# 0115 — A count can say All, and there is one number box

- **Status:** accepted
- **Date:** 2026-09-04
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

One look at the MediaWiki site dialog found three faults, the same thing at three depths.

**A count had no way to say "everything".** `pages` and `categories` are counts, and a mirror of
somebody else's system is exactly where "all of it" is wanted. The form offered only a number, so
asking for the whole wiki meant knowing today's scan ceiling. `0` could not be the sentinel: on
`categories` it already means _no_ categories.

**The native number box was worse than it looked.** A focused `<input type="number">` takes the wheel
from the page, so scrolling `ConfigureContainerDialog` with the pointer over a field silently changed
the setting. Chrome draws the spinner only on hover or focus, so one control in a column looked unlike
the rest. And `minimum`/`maximum` were decoration: the native attributes constrain the arrows, not a
typed value, so `maximum: 5000` stored 90000.

**The focus ring was cut off.** Controls paint their ring 3px outside the border box, and the dialog's
fields are the scroll container's full width, so the ring was flat down both sides — which reads as a
cropped field. The icon picker's grid had the same shape.

## Decision

**`x-note-unlimited` on a `number` or `integer` property means an empty box is an answer.**
(`UNLIMITED_ANNOTATION` in `packages/ui/src/components/schema-form/schema.ts`.) The box gets an **All**
toggle; pressing it empties the box, and emptying the box by hand is the same state. There is one piece
of state — whether the box is empty — so the toggle and the value cannot drift.

**All is stored as `null`, not an absent key.** Absent means "no opinion, use the plugin's default";
`null` is an opinion. A field carrying the annotation is never reported as missing, whatever `required`
says.

**What "no limit" means belongs to whoever reads the setting.** For the wiki it is `MAX_SCAN` in
`plugins/mediawiki/service/source.ts`, deliberately not the same as typing 5000: All keeps meaning
"everything a pass reaches" if the ceiling moves.

**`NumberInput` (`@note/ui/number-input`) is the one number box**, over reka's `NumberField`
(`@note/ui/number-field`, installed by the shadcn-vue CLI). It:

- wears `Input`'s own classes, so a form of mixed fields is one design;
- draws its stepper itself, always, inside the border so the focus ring is unbroken;
- clamps to `min`/`max` on commit;
- sets `disableWheelChange` — the arrow keys still step, which is the half anybody wanted;
- draws the All toggle itself when given `allowAll`, with `fallback` (usually the schema default) as
  what switching All off puts back.

The schema form and the hand-written number inputs — token expiry in days (`TokensSection.vue`), the
offline limit in GB (`OfflineSection.vue`), a recurrence interval (`RepeatField.vue`) — all use it. Do
not add a native number input.

**A scroll container that holds controls carries 4px of padding**, and the fields keep their place with
a matching negative margin. One pixel more than the ring, because a dialog centred by a translate lands
on a fractional pixel: 3px measured 2.9.

## Consequences

- A plugin offers All on any count with one line in its `configSchema`. A schema without the
  annotation behaves as before: an emptied optional field is still a removal.
- A setting that already stores a number keeps it; only All writes `null`. The wiki's `readSettings`
  tells `null` from absent, and a test holds them apart.
- `NumberFieldInput` renders `type="text"` with `role="spinbutton"`, so a test looking for
  `input[type=number]` finds nothing. The value is formatted for the locale: `5000` reads `5,000`.
- The box commits **on blur and on Enter**, not per keystroke — reka's design. Right for forms with a
  save button; in the workflow node panel a numeric property is written when the field is left rather
  than half-typed.
