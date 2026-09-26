# 0208 — A tab has a history, and a narrow view reads in one column

- **Status:** superseded by [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), which absorbed it on 2026-09-26; before that partially superseded by [0209](0209-a-click-inside-a-view-opens-a-temporary-tab.md) — the
  tab history, its arrows and in-place wiki links are gone; the one-column mail and chat panes stay
- **Date:** 2026-09-21
- **Amends:** Note.md §6.3 (a tab gains back and forward), §7.6 and §7.7 (a pane too narrow to split
  no longer opens a tab), §7.8 (a wiki link is followed in place), §7.9 (a phone opens the event,
  not the card)

## Context

Every way out of a view led to a new tab. Four places showed the cost:

- **The wiki.** A link to a mirrored page called `ui.open`, which opens a tab. Reading a wiki means
  going from page to page, so ten minutes of reading left ten tabs and no way back to where you
  started except finding its tab.
- **Mail and chat in a narrow pane.** Below the split width, a mail folder opened a thread in a tab
  of its own, and a chat server did the same with a room. On a phone that was a tab per mail.
- **The mail account on a phone.** Below 420px the account drew its icon rail and nothing else, and
  picking a folder opened it in a tab. The account opened on an empty screen with a column of icons
  beside it: the report was "only the rail is rendered, not the current folder".
- **The calendar on a phone.** An event opens as a 26rem card beside its chip. A pane narrower than
  the card got a popup covering the whole grid with its edges cut off.

The shell had no idea of "back". The URL is replaced, not pushed (`ShellView`), so the browser's back
button leaves the application.

## Decision

**A tab keeps a history** (`state/tab-history.ts`), in memory, the way a browser tab does. The strip
draws ← → at its head once the tab in front has somewhere to go. `Alt+←`/`Alt+→` and a mouse's back and
forward buttons do the same. The chords are not taken while the caret is in text, because on a Mac
`Alt+←` moves a word.

Two kinds of step. Back takes the nearer one first:

1. **A view's own step: `ui.backStep(label, go)`.** A view that rearranges itself by the room it has
   tells the shell it went somewhere inside itself. It gets back a function to withdraw the step. Steps
   stack, and back runs the newest. The shell cannot see these moves, because the same container stays
   on screen.
2. **A visit: `ui.open(id, { navigate: true })`.** The container replaces the view in its tab, and
   the page it replaced is remembered. So is that page's **view state** (`ctx.view`: scroll offset,
   open thread, the calendar's mode and day). `detachViews` sets it aside and `attachViews` puts it
   back, so back lands where the reader left rather than at the top of a fresh mount. A view scope now
   keeps the map it first found, so what the outgoing instance writes in its dispose hooks lands in the
   state that was set aside. Otherwise it would leak into the next page, which has the same view key.

Where each surface lands:

- **Wiki:** a link, a category chip or a list row is followed in place (`navigate`). `Ctrl`/`⌘`-click
  and middle-click open a new tab. A link inside an _embedded_ page still opens a tab, because
  following it would carry the page around it away.
- **Mail folder and chat server below their split width:** one column. The thread or room is drawn
  **over** the list, not in place of it, so the list keeps its scroll and its window of rows. It has a
  back arrow where back always is, and it offers a `backStep`. Widening the pane brings the two columns
  back with the same thing open. This is why these are view steps and not visits: a visit would leave
  you in a thread tab after the pane grew.
- **Mail account below 420px:** no rail. The folder's list fills the pane, and the rail becomes a menu
  at the head of it: the current folder, which changes it, and "Write a new mail" first.
- **Calendar below 480px:** an event click is a visit (`navigate`, `exact`). Back returns to the
  calendar on the day it was left on.

## Consequences

- The stored layout schema did not change. History is per session and a reload drops it, which is also
  all a browser promises.
- `navigateTab` goes through `setTabContainer`, which closes any other tab in the same pane already
  showing the target. The alternative is two tabs with the same title in one strip.
- A history entry holds its page's view state until the tab closes or 50 visits push it out. The cap is
  per tab. The shell's scope backstop (`MAX_SCOPES`) still applies to what is live.
- A container that is deleted is removed from every history (`forgetVisitsTo`).
- **Not done here:** the shell itself has no phone layout. The sidebar keeps its width and pushes the
  panes aside, leaving about 78px at 390px unless it is closed. A drawer that overlays the panes on a
  narrow window is the next step, and the fixes above assume the sidebar is closed.
