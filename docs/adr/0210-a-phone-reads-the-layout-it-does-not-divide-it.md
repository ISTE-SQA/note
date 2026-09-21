# 0210 — A phone reads the layout; it does not divide it

- **Status:** accepted
- **Date:** 2026-09-22
- **Amends:** Note.md §12, which lists a mobile-first UI as a non-goal. This is not one either: the
  desktop shell is unchanged, and a narrow window gets a second shell over the same state.
- **Follows:** [ADR 0008](0008-the-shell-layout-document.md) — the layout document is unchanged

## Context

The shell is a rail, a resizable sidebar and a tree of split panes with a tab strip on each (§6). Below
about 768 pixels none of it can be read: the rail and the sidebar leave no room for a pane, a split
halves what is left, and a tab strip shows two titles. Workspaces are the concept that matters most on a
phone — several arrangements of work, switched between — and the rail is the only door to them.

## Decision

**Below 768 pixels wide, `ShellView` draws `MobileShell` instead of the rail, the sidebar and the
panes** (`state/mobile.ts`, `components/mobile/`). The decision is by width only, so a desktop window
dragged narrow gets the same screens. That is also how the phone layout is tested in a browser.

- **One page.** The tab in front fills the screen between a header and a bottom bar. Every pane of the
  workspace stays mounted and stacked. The pane holding the front tab is shown, and the others are hidden
  the way a background tab is (`EditorPane`, now with a `bare` mode that drops the tab strip).
- **The layout is read as one list, never divided or rearranged.** `lib/flat-tabs.ts` reads a layout
  pane by pane in `leaves` order, each pane's tabs in strip order. The phone opens, activates and closes
  tabs through the same functions as the desktop. It never splits, moves or resizes, so a workspace
  arranged on a desktop comes back to the desktop exactly as it was left. No second layout model, no
  migration.
- **The bottom bar has five places.** Browse (the sidebar's tree), Search (a start tab in the current
  workspace), the workspace in the middle (its tile and name), Activity (the notification tray) and the
  corner button a plugin registered (ADR 0052), which is the agent today.
- **Two doors to tabs.** The tab count in the top right corner opens this workspace's tabs, and nothing
  else. The middle of the bar opens the workspace screen: the rail turned on its side (saved, then open,
  then `+`, folders as their box) above the same tab list. "All" behind it is every workspace as a list,
  with the rail's menu behind each row.
- **The bars hide when the page scrolls down and come back when it scrolls up.** A view scrolls inside
  its own shadow root, and `scroll` is not composed. The page therefore adopts the element that a
  `touchstart` or `wheel` names in its composed path, and listens to that element directly. The page
  grows into the room the bars leave. It moves the scroller back by the header's height in the same
  frame, so the content under the finger does not jump. Measured: a row's per-frame movement stays at
  the swipe's 15px through both flips, and is 67px at the flip without the compensation.
- **Screens are built from `@note/ui`** (buttons, dropdown menus, badges, separators) on the shell's
  own tokens, in both themes. There is no separate look for the phone.
- **Long-press is the context menu.** reka's `ContextMenuTrigger` already answers a touch held down, so
  the tree's rows keep their whole menu. A tooltip no longer opens for a touch pointer: a finger has no
  hover, and a tap used to leave a label standing over what it opened.

## Consequences

- A second shell to keep in step. Anything added to the rail or the sidebar needs a door on the phone as
  well, and most of those doors are in the Browse and Workspace screens' headers.
- Not built yet: the Android back gesture as navigation between screens (history entries or
  `CloseWatcher`), 44px rows in the tree (its virtual list has one fixed stride, `ROW_HEIGHT`), dragging
  anything, and the plugins' own views at phone width. The last one is per plugin.
- The desktop is untouched except for three extractions: the workspace settings dialog
  (`WorkspaceSettingsDialog`, used by the rail tile and the phone's menus), the notification centre's
  `screen` mode, and the tooltip's touch guard.
