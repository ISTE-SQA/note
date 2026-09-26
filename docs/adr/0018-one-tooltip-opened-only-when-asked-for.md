# 0018 — One tooltip for the whole product, `data-tip`, and it opens only when the user asked

- **Status:** accepted
- **Date:** 2026-08-14
- **Revised:** 2026-09-01
- **Absorbs:** 0109
- **Related:** [0052](0052-a-platform-type-can-have-a-plugins-face.md), [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md)

## Context

The shell labels its own controls with reka-ui's tooltip (`@note/ui`'s `components/ui/tooltip`), which
wraps a trigger component around the element it describes. A plugin cannot use it: its buttons are in a
shadow root mounted by an app of its own, reka positions against a trigger in the same tree, and a
plugin bundles its own reka whose `TooltipProvider` injection key is a different `Symbol` from the
shell's ([0052](0052-a-platform-type-can-have-a-plugins-face.md)). So plugins used `title`, and the product had two kinds of tooltip — a
designed one on the shell's chrome and the operating system's everywhere a person spends time. There is
also markup nobody here writes: a mirrored wiki page with `title`s, a bundled editor's toolbar, a
markdown link title.

`UiApi.tooltip` existed but needed a template ref per control, so the attribute kept winning.

Separately, both tooltips opened on **focus**, and focus does not only move when somebody moves it.
Every overlay gives focus back to the control that opened it as it closes, and a tooltip opened that
way has nothing left to close it: no `pointerleave` is coming and no `blur` either. `:focus-visible` is
not the distinction — after Escape closes a dialog the restored focus matches it in Chromium, because
the key that closed the dialog counts as keyboard (measured 2026-09-01). jsdom answers differently, so
no unit test could catch it.

## Decision

**`data-tip="…"` on any element, anywhere, is a tooltip.** One listener on the document, installed
once by `App.vue` (`installTips` in `packages/client/src/state/tooltip.ts`), reads
`event.composedPath()` — which still names the real element after a pointer event from a shadow root
has been retargeted — and draws the shell's label. `data-tip-side` moves it. A plugin needs no wiring,
no ref and no import.

**A `title` under the pointer is borrowed.** The listener holds the attribute while the pointer is on
the element and restores it on the way out, so the browser never draws its own; the document keeps
saying what its author wrote. `<iframe>` is exempt: its `title` is the frame's name.

**One place draws.** `components/ui/tooltip` stays for the shell's own components, and `UiApi.tooltip`
and `v-tooltip` stay for elements built by hand and labels that change. All of them draw through
`state/tooltip.ts`; one tooltip is on screen at a time.

**A tooltip opens when the user asked for one.** Moving the pointer onto a control asks; walking focus
onto it with Tab or an arrow asks. Nothing else does — not a press, and not a non-navigation key, which
is what closes a dialog. `@note/ui/lib/gesture` is the single reading of the last gesture (`hover`,
`navigate`, `press`, `type`) from passive capture listeners on the document; it is global because the
focus event says which element and never why.

- `components/ui/tooltip`'s root holds reka's open state and refuses an open `tooltipMayOpen()` does not
  allow. A tooltip a consumer drives with `v-model:open` is passed through untouched.
- `state/tooltip.ts` opens on focus only when `focusWasWalkedHere()` **and** the element matches
  `:focus-visible`.

## Consequences

- A control labelled only by its tip still needs an `aria-label`. The label is drawn in the shell's DOM
  and `aria-describedby` cannot cross the shadow boundary.
- `title` stays in markup where it is data: `astToHtml` (`packages/editor-model/src/html.ts`) writes
  markdown link and image titles, because that markup is the interchange format. The renderer
  (`packages/editor-document/src/render/nodes.ts`) draws them as `data-tip`.
- A disabled control fires no pointer events in Chromium and shows no tip; one that must explain why it
  is disabled needs a wrapper that is not disabled.
- Borrowing mutates somebody else's DOM during a pointer event: one attribute, one element, restored on
  the way out. A framework that re-renders the element in between gets its own `title` back.
- Closing an overlay leaves focus on its opener and draws nothing; tabbing away and back labels it.
- A control the pointer is already resting on when an overlay above it closes is not labelled until the
  pointer moves, unless the browser sends a boundary event. Chromium sends none for a popover closing
  over its own trigger.
- **Every boolean prop of the tooltip root defaults to `undefined`, not Vue's `false`.** Absent must stay
  absent so `disabled`, `disableHoverableContent` and the rest fall back to the `TooltipProvider`;
  `open: false` in particular is a controlled tooltip nobody controls, and made the refusal a no-op.
- **Any shared component that uses a provider-based reka primitive breaks inside a plugin** for the
  `Symbol` reason above; such a component uses `data-tip`.
- Rejected and not to be re-proposed: `ignoreNonKeyboardFocus` on the provider (does nothing for
  Escape); a "close any tooltip" call in every overlay wrapper (one line per primitive nobody adds to
  the sixth, and it races the focus restore); a per-plugin `app.directive("tooltip")` (one line a plugin
  can forget).

## History

- 2026-08-14 — `data-tip` with one composed-path listener; `title` borrowed; all tooltips draw through
  `state/tooltip.ts` (was ADR 0018).
- 2026-09-01 — Tooltips open only on hover or keyboard navigation, read from `@note/ui/lib/gesture`;
  tooltip root booleans default to `undefined` (was ADR 0109).
