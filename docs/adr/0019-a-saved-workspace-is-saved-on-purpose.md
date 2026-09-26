# 0019 — A saved workspace is saved on purpose

- **Status:** superseded by [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-14
- **Refines:** [0008](0008-the-shell-layout-document.md)

## Context

ADR 0008 settled what a layout is and where it lives: one flat document per workspace, per user,
written back on a debounce. Pinning decided the destination — a saved workspace to the server, an
unpinned one to local storage — and everything else was the same code path.

That makes "saved" mean nothing. A workspace whose layout is rewritten every time a tab is opened is
not a saved arrangement; it is a record of wherever you were last, and the record is shared by every
machine the account is signed in on. Open three documents on a laptop to answer a question and the
desktop you left running has three documents in it. The one thing a person keeps a saved workspace
_for_ — "these four panes, arranged like this, for this piece of work" — is the thing that could not
survive contact with using it.

Two smaller versions of the same confusion sat next to it. An empty workspace could be saved, which
produced a tile indistinguishable from the fresh one the `+` button hands out; and `+` made a new one
every time it was pressed, so a morning of reaching for a clean pane left a column of identical
letters, none of which could be told from the others.

## Decision

**A layout goes to the server when somebody asks, and at no other time.** "Save workspace" in the
tile's context menu is the only writer. It is also what makes an unpinned workspace saved, so there is
one gesture rather than two ("pin", then "save").

**What is on screen is still kept, in this browser, as a draft.** Every arrangement change is written
to local storage against the workspace's id, and read back before the server's listing on load, so a
reload finds the window exactly as it was left. The server's copy is authoritative about everything
except the panes; the browser's draft is authoritative about the panes, for as long as the workspace is
open.

**Closing a saved workspace throws the draft away.** Opening it again is asking for the arrangement
that was kept, not for the four tabs somebody was halfway through when they shut it — and it is what
makes closing the way out of a working copy you did not want, which otherwise could only be undone by
editing local storage. A reload is not a close: the window comes back as it was.

**There are no empty workspaces at all**, which is the other half of this. A workspace is the set of
things you have open, so one with nothing in it is not a workspace with no tabs — it is nothing.
Closing the last tab closes the workspace, including the last one open, and the rail's `+` becomes a
_place_: it shows the start page with nothing behind it, and the first thing opened from there is what
creates the workspace it lands in. Saving still refuses an empty one, as a backstop rather than as a
case anybody can reach.

A saved workspace holding a draft says so, with a dot in the corner of its tile — and _holding a
draft_ means the **arrangement** differs, not the document. Which tab is in front, which pane has
focus and whether a tab is still a preview all live in the same layout document and all change as a
person reads; a mark that came on for those would be on permanently and would mean nothing
(`sameArrangement`).

## Consequences

- The debounce, the flush on `pagehide`, and the `keepalive` machinery stay, and now write to local
  storage only. `keepalive` is meaningless for a synchronous write; the code says so rather than
  pretending there is a request to outlive the page.
- Closing a saved workspace no longer pushes its arrangement, and no longer keeps it either: the
  account's layout is what comes back. The client therefore holds each saved layout as the server sent
  it, alongside the working one, so that closing does not need a request to know what to restore.
- Two browsers can hold different drafts of one saved workspace. That is the point — a draft is what
  _this window_ is doing — and whichever saves last wins, which is the same last-write-wins the rest of
  the shell's metadata has.
- A user who wants the old behaviour has to press something. This is a real cost, paid once per
  arrangement worth keeping, and it is what makes the arrangement mean anything.

## Alternatives considered

**Save automatically but keep a "restore saved layout" command.** The arrangement would still travel
between machines the moment it changed, which is the complaint; restoring is a second gesture on top,
and a person would have to know they needed it before their tabs were rearranged.

**Ask on close.** A dialog every time a workspace closes, for something most closes do not care about.
Interruption in exchange for a decision that a dot in the corner conveys for free.

**Only auto-save when the workspace has not been touched on another machine.** A synchronisation
protocol, complete with a conflict, for a feature whose entire value is that it does not change unless
asked. §1 D3 rules out conflict UI in the product; inventing one here for pane sizes would be worse
than the problem.
