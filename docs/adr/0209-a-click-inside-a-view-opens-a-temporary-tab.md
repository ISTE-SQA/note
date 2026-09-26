# 0209 — A click inside a view opens a temporary tab

- **Status:** superseded by [0028](0028-opening-is-a-gesture-and-an-application-captures-its-subtree.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-21
- **Supersedes:** part of [ADR 0208](0208-a-tab-has-a-history.md): the tab history, the ← → arrows in the tab
  strip and following a wiki link in place
- **Amends:** Note.md §6.3 (what `ui.open` opens), §7.8, §7.9

## Context

ADR 0208 gave a tab a browser-style history: a wiki link replaced the page in the same tab, and the tab
strip grew ← → arrows to go back. The user tried it the same evening and rejected both parts. Following
a link in place did not feel right, and arrows in the tab area felt out of place.

The problem underneath was still real. Every click on something inside a page opened a **permanent**
tab. `ui.open` said so on purpose: "a plugin asking for a container is an intent, not a glance". So
reading through a wiki, or following the references in a document, left a strip of tabs to close by
hand.

## Decision

**A click on something inside a view opens a temporary tab**: the italic preview tab that a single click
in the sidebar opens. The next such click replaces it instead of adding another tab. Double-clicking the
tab, or dragging it, keeps it, as before.

- `ui.open` opens a temporary tab by default. `ui.open(id, { permanent: true })` is for opens that are not
  a glance:
  - the explicit **"Open in a tab"** actions (the mail reader's button, the folder, row and room menus,
    the chat rail's section button, the calendar card's button and its chip menu);
  - a container the plugin **has just created** for the reader to work in (a new calendar event, the
    tail of a split series, a new directory, a forked chat).

  `replace` keeps its own meaning: the same tab with a moved subject is not a glance.

- The shell's own clicks follow the same rule: an embed's caption, a reference badge, and a row in the
  platform's listing of a place.
- A wiki link opens a tab again, now a temporary one, so reading from page to page reuses one tab.
- The calendar below 480px opens a clicked event in a temporary tab instead of the card.

**What stays from ADR 0208**: a mail folder or chat server too narrow for two columns shows one column,
the thread or room over the list with its own back arrow. The mail account below 420px shows a folder
menu instead of the rail. `ui.backStep` still tells the shell about that inner step, so `Alt+←` and a
mouse's back button can take it. There is no button for it in the tab strip, and no history of
containers.

## Consequences

- Editing does not keep a temporary tab. Only double-clicking or dragging it does. So a page opened
  from a link and then edited is still replaced by the next link clicked. Nothing is lost, because every
  edit is saved, but the tab goes away. That is why a just-created container opens as a permanent tab.
  Keeping a temporary tab on its first edit, as VS Code does, is the obvious follow-up if this bites.
- The view-state swap and in-place navigation (`navigateTab`, `detachViews`) are removed rather than
  left unused.
