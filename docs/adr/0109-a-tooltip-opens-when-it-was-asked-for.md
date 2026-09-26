# ADR 0109 — A tooltip opens when it was asked for

- **Status:** superseded by [0018](0018-one-tooltip-opened-only-when-asked-for.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-01
- **Refines:** [ADR 0018](0018-one-tooltip-for-the-whole-product.md) — one tooltip for the
  whole product, `data-tip`

## Context

Reported by eye: open the settings dialog from the rail, close it, and "Settings and account ·
Connected" stays drawn over the sidebar. Nothing takes it away — moving the pointer across the
application does not, waiting does not — until the next click somewhere else.

Both of the product's tooltips open on **focus**, and the focus does not only move when somebody moves
it. Every overlay in the shell gives it back to the control that opened it as it closes: a dialog, a
menu, a popover, all of them, and correctly so — that is where a keyboard user must be left. A tooltip
looking at the focus event cannot tell that apart from a Tab, and one opened that way has nothing left
that would ever close it: the pointer is elsewhere, so no `pointerleave` is coming, and the focus
stays put, so no `blur` is either.

The `:focus-visible` guard both implementations already had is not that distinction. Measured in
Chromium on 2026-09-01: after Escape closes the settings dialog, the rail tile matches
`:focus-visible` — the key that closed the dialog is what makes the restored focus "keyboard" as far
as the browser is concerned. Closing the same dialog with the mouse does not match it, and reka's
tooltip opened anyway, because `ignoreNonKeyboardFocus` is off by default and any focus at all is an
open.

Nor is jsdom's answer the browser's: its `:focus-visible` is false for exactly this case, which is why
no unit test could have caught this and why the tests written with the fix stub the browser's answer
in rather than trusting the environment's.

## Decision

**A tooltip opens when the user asked for one.** Moving the pointer onto a control asks; walking the
focus onto it with Tab or an arrow asks. Nothing else does — not a press, and not a key that is not a
navigation key, which is what closes a dialog.

`@note/ui/lib/gesture` is the single reading of what the user did last: `hover`, `navigate`, `press`
or `type`, from three passive capture listeners on the document. It is one global answer rather than
something derived from the focus event, because the event says which element and never why, and the
two implementations that need the answer see completely different events:

- `components/ui/tooltip`'s root holds reka's open state instead of letting it run passively, and an
  open it does not want is one it does not forward. A tooltip a consumer drives with `v-model:open` is
  that consumer's business and is passed through untouched.
- `state/tooltip.ts` — the `data-tip` of ADR 0018, and `UiApi.tooltip` with it — keeps its
  `:focus-visible` check and requires the gesture as well.

## Consequences

- Closing an overlay leaves the focus on the control that opened it, as it did, and draws nothing.
  Tabbing away and back opens the label, which is the case `:focus-visible` was there for.
- A control the pointer is already resting on when an overlay above it closes is not re-labelled until
  the pointer moves, unless the browser sends a boundary event for the reveal. Chromium sends none for
  a popover closing over its own trigger — measured for the notification tray on 2026-09-01.
- Every boolean prop of `components/ui/tooltip`'s root now defaults to `undefined` rather than to
  Vue's `false`. Absent has to stay absent: `disabled`, `disableHoverableContent` and the rest fall
  back to the `TooltipProvider` when the root does not answer, and a wrapper answering `false` for all
  of them made the provider's settings unreachable. `open` was the one that mattered — `false` there
  is a controlled tooltip nobody controls, and the refusal above silently did nothing until it was
  fixed.
- The rule is stated once and read twice, so a third tooltip — a plugin's own, a future primitive —
  asks the same question rather than re-deriving it from `:focus-visible`.

## Alternatives considered

**`ignoreNonKeyboardFocus` on the provider.** One line, and it fixes closing the dialog with the
mouse. It does nothing for Escape, which is the way most people close a dialog and the case that was
reported, because the browser calls that focus keyboard-visible.

**Dismiss the tooltip when an overlay closes.** Each layer wrapper — dialog, menu, popover, context
menu, alert dialog — calls a "close any tooltip" on its way out. It needs a line per primitive that
nobody will remember to add to the sixth, and it races the focus restore: dismissing before the label
opens leaves the label open.

**Stop the `focus` event reaching the trigger during a restore.** A capture listener on the document
that calls `stopPropagation` for a tooltip trigger works, and it also silences every other handler on
that element for that focus. A rule about tooltips should not be enforced by breaking an event.
