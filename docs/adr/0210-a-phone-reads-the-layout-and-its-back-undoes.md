# 0210 — A phone reads the layout without dividing it, and its back undoes the newest thing

- **Status:** accepted
- **Date:** 2026-09-22
- **Revised:** 2026-09-23
- **Absorbs:** 0213, 0214
- **Related:** [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md), [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), [0211](0211-the-phone-runs-the-desktops-core-and-a-push-is-sealed.md), [0053](0053-a-notification-is-something-you-asked-for.md)

## Context

The shell is a rail, a resizable sidebar and a tree of split panes with a tab strip on each. Below about
768 pixels none of it can be read: the rail and the sidebar leave no room for a pane, a split halves
what is left, and a tab strip shows two titles. Workspaces matter most on a phone — several
arrangements of work, switched between — and the rail was the only door to them. Note.md §12 lists a
mobile-first UI as a non-goal; this is not one either: the desktop shell is unchanged, and a narrow
window gets a second shell over the same state.

A desktop window dragged narrow — to sit beside an editor — still has a pointer, a keyboard and a
layout somebody arranged. The phone is the client that has none of them.

Android's back button asked the WebView whether it could go back. The shell only uses
`router.replace`, so the answer was almost always no and the app went to the background with a menu up
or a conversation open.

## Decision

### 1. `compact` decides the shell

**`compact` is width below 768px _and not a desktop window_** (`state/compact.ts`). A desktop window
is `note.desktop === true` and `note.platform !== "android"`; the Android app says `desktop: true` too
and keeps the phone shell. A browser window dragged narrow gets the phone's screens, which is how the
phone layout is tested.

**The shell publishes `compact` as `data-phone`** on `<html>` and on every plugin's mount element
(`ContainerHost`). CSS that has to know — rules on elements reka renders, which have no component to
pass a prop to — reads that, not a media query, because width alone is no longer the question.

### 2. One page over the unchanged layout

**When `compact`, `ShellView` draws `MobileShell` instead of the rail, the sidebar and the panes**
(`state/mobile.ts`, `components/mobile/`).

- **One page.** The tab in front fills the screen between a header and a bottom bar. Every pane of the
  workspace stays mounted and stacked; the others are hidden the way a background tab is (`EditorPane`
  in `bare` mode, without a tab strip).
- **The layout is read as one list, never divided or rearranged.** `lib/flat-tabs.ts` reads panes in
  `leaves` order, each pane's tabs in strip order. The phone opens, activates and closes tabs through
  the desktop's functions and never splits, moves or resizes, so a workspace comes back to the desktop
  as it was left. No second layout model ([0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md) is unchanged).
- **A phone has no preview tabs.** `openInLayout` opens everything kept when `compact`, and
  `MobileShell` promotes a preview tab left by the desktop once it is in front: with no strip to see
  italics in, a replaced tab reads as a vanished one.
- **The bottom bar** (`MobileBar.vue`): Browse (the tree), Search (the start page in the current
  workspace, or brought forward), the workspace in the middle (its tile and name), Activity (the
  notification tray, with the bell's count) and the corner button a plugin registered ([0052](0052-a-platform-type-can-have-a-plugins-face.md)),
  which is the agent today. With no corner button the bar has four places.
- **Two doors to tabs.** The tab count in the header opens this workspace's tabs. The middle of the bar
  opens the workspace screen: the rail on its side above the same tab list, with "All" behind it.
- **`Ctrl+F`** is the front tab's search panel over the whole screen (`MobileSearchDialog`), the same
  panel and state as the desktop's.
- **The bars hide when the page scrolls down and return when it scrolls up.** A view scrolls inside
  its own shadow root and `scroll` is not composed, so the page adopts the element a `touchstart` or
  `wheel` names in its composed path and listens there. The scroller is moved back by the header's
  height in the same frame, so the content under the finger does not jump (67px per frame without it).
- **Screens are built from `@note/ui`** on the shell's tokens, in both themes. No separate look.
- **Tree rows are 46px** on a phone (`rowHeight` in `components/sidebar/flatten.ts`), 34px elsewhere.

### 3. Touch

- **Long-press is the context menu.** reka's `ContextMenuTrigger` answers a held touch. A tooltip does
  not open for a touch pointer.
- **A menu held open on a row becomes a panel at the bottom edge**: `note-phone-sheet` on its
  content, and a rule in `@note/ui/base.css` takes the positioning off reka's popper wrapper. **Opt-in,
  one menu at a time**: a menu long-pressed on a row or on the tree's empty space (the tree's row menu,
  its background menu, a mail row, a chat room) is a panel; a menu behind a `⋯` button stays anchored to
  the button. The header's `⋯` never becomes a panel.
- **A plugin's modal surface stops above the bottom bar.** `ContainerHost`'s `isolate` keeps a
  plugin's layering inside the plugin; `--sheet-inset-bottom` tells its sheets where the shell's chrome
  starts.
- **`BottomSheet`** in `@note/ui/sheet` is for a sheet a view builds itself (RocketChat's message
  actions), as opposed to a menu restyled into one.

### 4. Back undoes the newest thing

`MainActivity` asks the shell first (`window.__noteBack()`, which `bridge.js` routes to the one
listener registered with `note.onBack`) and goes to the background only on `false`. The shell's answer
(`state/back.ts`), in order:

1. a layer over the page — dialog, menu, sheet, found by reka's `data-dismissable-layer` in the page and
   in plugin shadow roots — is closed as Escape closes it;
2. the notification centre or a phone screen goes back to the page ("All" goes back to the workspace
   screen);
3. a step the view in front offered with `backStep` (the one-column mail and chat) is taken;
4. the newest **move** is undone (`lib/back-trail.ts`): an opened tab is closed and the one before comes
   forward; a switch to an already-open tab or workspace switches back; a container replaced in its tab
   is put back.

Moves are recorded by watching the front tab. **A closed tab is not a move** — back does not reopen
what somebody just closed. Moves whose tabs have gone are skipped; `trailLimit` keeps fifty, in memory.
Only the Android bridge has `onBack`, so the desktop and the browser keep no tab history
([0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md)).

## Consequences

- **A second shell to keep in step.** Anything added to the rail or the sidebar needs a door on the
  phone as well, mostly in the Browse and Workspace screens' headers.
- **Every phone-menu rule is written twice**, `[data-phone] …` and `:host([data-phone]) …`. Inside a
  shadow tree the host is not an ancestor a combinator can reach, so the first form alone converted the
  shell's menus and none of a plugin's.
- A long press on a tree row opened **two** menus — the row's and the tree background's, whose trigger
  wraps every row — because reka times both from one `pointerdown`. The row stops a touch
  `pointerdown` from reaching the tree.
- A RocketChat room row carries `lastText`/`lastBy` in its mirrored config, capped at 140 characters
  because a map key carries its whole value in every op ([0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).
- Undoing the opening of a workspace's last tab empties the workspace, which closes it, as closing
  that tab by hand does.
- The back button needs the APK's `bridge.js` and `MainActivity`; a shell served to an older APK finds
  no `onBack` and changes nothing.
- Not built: dragging anything on a phone; phone-width layouts for each plugin's own views (per
  plugin); panels for the calendar's hand-rolled event menu, the table's grip menus (hover-only, so a
  finger cannot reach them) and the agent chat's toolbar menus.

## History

- 2026-09-22 — The phone shell: below 768px by width alone, one page over the unchanged layout, a
  five-place bottom bar (was ADR 0210).
- 2026-09-23 — A desktop window is never `compact`; `data-phone`; long row menus become bottom panels;
  plugin modals stop above the bar; taller tree rows (was ADR 0213).
- 2026-09-23 — Android's back asks the shell and undoes the newest layer, screen, view step or tab
  move (was ADR 0214). The same ADR's notification half — toast activation and reads reaching every
  device — lives in [0053](0053-a-notification-is-something-you-asked-for.md).
