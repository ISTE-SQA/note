# 0018 — One tooltip for the whole product, `data-tip`

- **Status:** accepted
- **Date:** 2026-08-14

## Context

The shell labels its controls with reka-ui's tooltip (`components/ui/tooltip`), which renders a trigger
component around the element it describes. A plugin cannot use it: its buttons are inside a shadow root
mounted by an app of its own, and there is no element out in the shell's tree to wrap. So plugins used
`title`, and the product had two kinds of tooltip — a designed one on the shell's chrome, and the
operating system's on a mail's timestamp, a chat's reaction, a wiki link, a message's Send button. The
native one is slow, unstyled, unplaceable, and instantly recognisable as a control somebody forgot
about.

`UiApi.tooltip` already existed for this: the plugin hands the shell an element and the shell draws the
same label above it. Nineteen `title` attributes across three plugins had not been converted, and it is
easy to see why — an imperative call needing a template ref per control is a lot of ceremony next to an
attribute, so the attribute kept winning.

There is also markup nobody here writes: a mirrored wiki page arrives as HTML with `title` attributes
in it, a bundled editor draws its own toolbar, and a markdown link may carry a title of its own.

## Decision

**`data-tip="…"` on any element, anywhere, is a tooltip.** One listener on the document, installed once
by `App.vue`, reads `event.composedPath()` — which still names the real element after a pointer event
from inside a shadow root has been retargeted to its host — and draws the shell's label above it.
`data-tip-side` moves it. A plugin needs no wiring, no ref, no import, and no context object; new
plugins get it for free, which is what makes this the version that stays converted.

**A `title` the shell finds under the pointer is borrowed.** For markup that is not ours to change, the
listener holds the attribute for as long as the pointer is on the element and puts it back when it
leaves, so the browser never draws its own. The document keeps saying what its author wrote — a screen
reader is not hovering — and `<iframe>` is exempt, where `title` is the frame's name and no browser
draws a tooltip anyway.

`components/ui/tooltip` stays as it is for the shell's own components, and `UiApi.tooltip` /
`v-tooltip` stay for elements built by hand and labels that change. All of them draw the same label
through `state/tooltip.ts`; there is one tooltip on screen at a time and one place that decides how it
looks.

## Consequences

- A control labelled _only_ by its tip still needs an `aria-label`. The label is drawn in the shell's
  DOM and the element it describes may be behind a shadow boundary, which `aria-describedby` cannot
  cross. This was already true of `UiApi.tooltip` and is now true in more places.
- `title` in the _markup_ stays where it is meaningful as data rather than as chrome: `astToHtml` keeps
  writing it for markdown link titles, because that markup is the interchange format and is read back
  as one. It is the renderer (`render/nodes.ts`) that draws them as `data-tip`.
- A disabled control fires no pointer events in Chromium, so it shows no tip. That was true of `title`
  too, and a control that must explain why it is disabled needs a wrapper that is not disabled.
- The borrowing is a mutation of somebody else's DOM during a pointer event. It is one attribute, on one
  element at a time, restored on the way out; a framework that re-renders the element in between simply
  gets its own `title` back.

## Alternatives considered

**Export the shell's tooltip to plugins as a component.** Plugins share the shell's Vue runtime (ADR
0004), so a component could in principle be handed over — but reka's tooltip positions itself against a
trigger in the same tree, and the plugin's tree is a shadow root the shell's portal cannot reach into.
The label would be clipped by the plugin's own scrollers, which is the problem `UiApi.tooltip` was
written to avoid.

**A directive each plugin registers on its own app.** `app.directive("tooltip", …)` is one line per
plugin, and one line per plugin is one line a plugin can forget. An attribute cannot be forgotten
because there is nothing to remember.

**Leave `title` for plugins and style nothing.** Cheapest, and the reason the product looked
half-finished on exactly the screens a person spends the most time in.
