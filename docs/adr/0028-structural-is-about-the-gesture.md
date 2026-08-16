# 0028 — `structural` is a claim about the gesture, not about whether there is a view

- **Status:** accepted
- **Date:** 2026-08-16

## Context

A container type declares `structural: true` when it is a _place_: a directory, a calendar's month, a
wiki's file drawer. The flag was introduced so that clicking a directory in the sidebar would expand
it rather than open a tab showing an empty pane titled after the folder — which is the right rule, and
still is.

Three separate pieces of code then read the flag as meaning something larger, that such a type has no
view **at all**:

- `ContainerRow.openPermanently` returned early for a structural row, so double-clicking a folder did
  nothing.
- `openContainer` (`search/navigate.ts`) revealed a structural container in the tree instead of
  opening it, whatever door it arrived through — a search hit, the palette, a plugin's `ui.open`.
- `ContainerHost` never even asked the plugin: a structural type in `full` mode got a sentence saying
  "a directory holds other containers and has no view of its own", and `render(mode)` was documented
  as never being called for one.

The directory plugin's own comments said the same, and while it drew only an embed they were true.

They stopped being true the moment somebody wanted to _look at_ a folder. A folder is not only a place
in a hierarchy; it is also a thing you point at and ask "what is in here" — a listing, sortable, wide,
in a pane of its own. The directory plugin already draws exactly that listing for an embed. Refusing
to mount it in a pane was the shell overruling a plugin about the plugin's own type, on the strength
of a flag that was about a **click in the sidebar**.

The distinction matters because the flag is genuinely load-bearing elsewhere and must not be removed:
it decides that a single click expands rather than opens, that a paste lands _inside_ a row rather
than beside it, and that the tree's chevron sits in its own column instead of on the row's glyph.

## Decision

**`structural` says what a single click on the row does. It says nothing about whether the type can be
drawn.** Whether there is a view is the plugin's answer, given the way it was always given: `render`.

- `ContainerHost` asks `render(mode)` for every registered type, structural or not. A type that
  answers with nothing lands on a `noView` state — the same sentence as before, now shown because the
  plugin declined rather than because of a manifest flag.
- `openContainer` opens a structural container as a tab when its plugin draws one, and otherwise
  reveals it in the tree exactly as it did. The test is `hasView(type)` — a property check on the
  registered impl, never a call, because it is asked while deciding what a click means.
- The sidebar keeps both gestures, which is the point: **single click expands, double click opens.**
  That is the same pair as everywhere else in the tree (§6.3's preview tab), and it is why a directory
  can be a place and a page at once without either meaning stealing the other's gesture.
- The directory plugin renders the same listing in both modes; only its padding differs.

## Consequences

- A folder is openable from every door: double-click, a search hit on it, `ui.open` from inside
  another folder's listing. Clicking a subfolder in a folder pane therefore walks into it, which is
  what makes the pane usable at all.
- A structural type whose plugin draws nothing behaves exactly as before, because `hasView` is false
  for it: a calendar period and a wiki's media drawer still reveal in the tree.
- `hasView` is false until the plugin's bundle has loaded, and the fallback is the old behaviour, so
  the failure mode of a slow registry is "it revealed instead of opening", never a broken pane.
- The e2e assertion that a single click on a directory opens no tab still holds, and is now the _only_
  thing `structural` promises about opening.
