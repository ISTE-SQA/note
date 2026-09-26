# ADR 0169 — The top of the tree comes first, and a connected copy is still a copy

- Status: superseded by [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), which absorbed it on 2026-09-26; before that accepted; the desktop-window half superseded by [ADR 0170](0170-the-shell-loads-the-tree-on-demand-again.md)
- Date: 2026-09-15
- Follows: [ADR 0141](0141-the-shell-reads-its-own-copy.md), [ADR 0137](0137-containers-are-pushed.md)

## Context

A production account of 21,847 containers (11,749 of them RocketChat messages, 2,342 mails) took
about four seconds to draw a sidebar whose top level is seven folders — in a browser, and in the
desktop app while connected. Offline, the desktop drew at once.

Two faults, neither of them the scan's speed. Measured on the development instance, a first copy of
10,057 rows is level about 400 ms after `welcome` over loopback.

**The copy is in id order, and an id is a creation time.** `firstCopy` pages the readable set sorted
by id, so a top-level folder made after the mail and the chat history were mirrored is at the end of
the copy. The admin account's sixteen top-level rows were at stream positions 2 … 714 and then
**8,984, 9,009 and 9,966** of 10,057. The sidebar draws rows as they land (ADR 0141), so its top level
filled in over the whole copy: on production, 22,000 rows, about 11 MB and 110 acknowledged frames
over a real network.

**A connected desktop asked for the whole workspace on every window load.** A window's store is in
memory and asks from `0`; this process's copy is on disk and has a watermark. `askForContainers`
sent the lower of the two upstream, and `0` is the ACL-scoped scan — so the rows already on disk were
downloaded again, relayed to the window, and applied to the copy a second time. The local answer
from the copy (the provisional one) was only given while the dial was in flight.

## Decision

**A first copy sends the top of every tree before its scan.** `ContainerPush.pushTop`: the reader's
roots and one page of each root's children, through `roots` and `children` and therefore the same ACL
as every other row, with `complete: false` and watermark `0` — a prefix, exactly as the `want` hint
already is. In frames of 200, each acknowledged before the next like the scan's (ADR 0137): at its
bounds, 50 roots and 500 children each, it is thousands of rows. Best-effort: a failure costs the head
start and not the copy. Only for `since: 0`; a catch-up from a watermark holds the top already.

**A connected desktop answers a window from its copy, and asks the server only from the copy's
watermark.**

- A window asking from below the copy's mark is sent the copy at once, provisionally — no `complete`,
  watermark `0` — and its question goes upstream from the copy's mark, not from `0`.
- A window answered provisionally while the dial was in flight likewise asks from the mark once the
  server welcomes this process.
- The window then holds exactly what this process holds, and the feed's answer is the difference for
  both. `complete` from the feed means what it says for the window, because the window holds the copy
  it is the difference to.
- **Only when the copy belongs to the account the server welcomed.** A copy is opened per account
  (ADR 0112) and swapped asynchronously when somebody else signs in. Handed another account's copy and
  a feed from that copy's watermark, a window would draw somebody else's rows and never be sent its
  own. `containers.account()` says whose copy it is; without it, or on a mismatch, the window's
  question goes up as it was asked and nothing is drawn from the disk while connected.
- **Never as the whole answer while connected.** A first version answered a window `complete` out of
  the copy, asking nothing, whenever this process's last catch-up had ended. It broke four offline
  specs: the copy is written behind the frames that fill it, so a catch-up can be `complete` on the
  socket and not yet on disk. The feed query from the mark is cheap and says the word properly.
- Frames from the server that arrive while the copy is being read for a window are held back
  (`Downstream.deferred`) and flushed behind the answer. Otherwise a row read from disk a moment
  earlier would overwrite the newer one the server had just relayed.
- The local answer is ordered like the server's: roots, their children, then the rest.

## What this does not do

**The browser keeps no copy between loads.** A tab still receives the whole readable set on every
load; only the order changed, so the sidebar's top level is drawn from the first frame while the rest
arrives. Resuming from a stored watermark is not safe as the feed stands: `container_removals`
records purges and not revoked grants, so a watermark catch-up cannot tell a tab that a share was
taken away. The desktop copy has `permission-refresh` for that; a browser copy would need the same, or
a full copy behind a provisional draw with a sweep at `complete`. And it would be the first time the
workspace's titles are written to disk **unencrypted** — the desktop's copy is sealed with the OS
keyring on purpose. That is a decision for its own ADR.

**A listing still waits for the copy to be level.** `listChildrenPage` answers "this level is complete"
only at `complete`, so a plugin view that lists (a RocketChat room list) waits for the whole copy in a
browser. On a connected desktop that is now immediate or a feed catch-up away.

## Consequences

- Development instance, admin account, three runs: the whole top level lands in the first frame of
  the copy (stream positions 1 … 16), 96–168 ms after `welcome`; `complete` unchanged at 400–450 ms.
- A desktop window reload on a connected, level machine sends nothing upstream for the tree.
- The top of the tree is sent twice in a first copy (prefix, then scan). A few dozen rows.
