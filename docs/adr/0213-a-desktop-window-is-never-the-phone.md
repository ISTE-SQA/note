# 0213 — A desktop window is never the phone, and a long menu is a panel on one

- **Status:** superseded by [0210](0210-a-phone-reads-the-layout-and-its-back-undoes.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-23
- **Amends:** [ADR 0210](0210-a-phone-reads-the-layout-it-does-not-divide-it.md), which decided the
  phone shell "by width only, so a desktop window dragged narrow gets the same screens"

## Context

ADR 0210 drew the phone shell below 768 pixels whatever was asking. In the desktop app that meant a
window dragged narrow — to sit beside an editor, say — lost its rail, its sidebar and the layout
somebody had arranged, and got a bottom bar in their place. A window made small on purpose still has
a pointer and a keyboard; the phone is the client that has neither.

Using the phone shell also showed four gaps ADR 0210 had either listed or not reached:

- the tree's rows were 32px, one of its own "not built yet" items;
- a RocketChat room was one line with no preview, in three sections, on a screen whose only job is
  choosing the conversation that just moved;
- holding a message selected its words, and reacting had no way in at all, because the smiley lives
  on a hover toolbar and a finger has no hover;
- the tree's row menu — twelve items and two generated groups — opened as a 224×106 box with 32px
  rows and most of it clipped.

## Decision

**`compact` is width _and not a desktop window_** (`state/compact.ts`). A desktop window is
`note.desktop === true` and `note.platform !== "android"`; the Android app says `desktop: true` too
and keeps the phone shell. Browser windows are unchanged, so the phone layout is still tested by
narrowing one.

**The shell publishes `compact` as `data-phone`**, on `<html>` and on every plugin's mount element
(`ContainerHost`). CSS that has to know — rules on elements reka renders, which have no component to
pass a prop to — reads that rather than a media query, because width alone is no longer the question.

**A menu that asks for it becomes a panel at the bottom edge on a phone**: `note-phone-sheet` on
its content, and a rule in `@note/ui/base.css` takes the positioning off reka's popper wrapper. The
items stay where they are declared. It is **opt-in, one menu at a time**, and the line is how the
menu is opened:

- held open on **a row in a list** — the tree's row menu, a mail row, a chat room — has no anchor
  the finger is not covering and tends to be long: a panel;
- behind a **`⋯` button** — the header's, a workspace's — is a deliberate tap on a known control
  with a short list: it stays where the button is. The header's `⋯` never becomes a panel;
- anything around **three items** — the tree's own background menu — stays as it is.

**A plugin's modal surface stops above the phone's bottom bar.** `ContainerHost`'s `isolate` keeps a
plugin's layering inside the plugin, which also means nothing a plugin draws can cover the shell's
bar. `--sheet-inset-bottom`, set beside the `isolate`, tells a sheet or a panel where the shell's
chrome starts.

`BottomSheet` in `@note/ui/sheet` is the component for a sheet a view builds itself — RocketChat's
message actions — as opposed to a menu restyled into one.

## Consequences

- **Every rule in the phone-menu block is written twice**, `[data-phone] …` and
  `:host([data-phone]) …`. Inside a shadow tree the host is not an ancestor a combinator can reach,
  so the first form alone converted the shell's menus and none of a plugin's.
- A long press on a tree row used to open **two** menus — the row's and the tree background's,
  whose trigger wraps every row — because reka times both from one `pointerdown`. Drawn at the same
  point they read as one. The row now stops a touch `pointerdown` from reaching the tree; the mouse
  never had the problem.
- A room's mirrored config carries `lastText`/`lastBy`, capped at 140 characters because a map key
  carries its whole value in every op (ADR 0110). Absent where the server has `Store_Last_Message`
  off, and the row reads fine without it.
- Not converted and not decided: the calendar's hand-rolled event menu, the table's grip menus
  (whose grips are hover-only, so a finger cannot reach them at all), and the agent chat's toolbar
  menus. Each is a case, not a sweep.
