# ADR 0170 — The shell loads the tree on demand again

- Status: superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26; before that accepted; a connected desktop window's tree reads amended by
  [ADR 0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md) (copy first, then the server)
- Date: 2026-09-15
- Supersedes: [ADR 0141](0141-the-shell-reads-its-own-copy.md) for the shell (the browser tab and the
  desktop window); ADR 0169's desktop-window half with it
- Keeps: [ADR 0137](0137-containers-are-pushed.md) (live rows over the socket), ADR 0135 (the desktop
  answers container reads from its copy)

## Context

ADR 0141 made the shell ask for **every container the account can read** on connect and answer every
read out of memory. On a production account that was 21,847 rows — 11,749 RocketChat messages and
2,342 mails among them — about 11 MB over the socket, on every page load, to draw a sidebar whose top
level is seven folders. The sidebar filled in over about four seconds, a plugin listing waited for the
whole copy, and a spinner on every open row reported "the copy is not finished" rather than anything
about that row.

The person using the product asked for none of it. What they had asked for was that one spinner — the
desktop app showed it constantly — to go away; loading a level when it is opened, with a spinner when
that takes a while, was the behaviour they wanted.

## Decision

**The shell loads on demand, as it did before ADR 0141.**

- `GET /api/containers/roots`, and the one level under this account's own root, when the sidebar
  mounts. Every other level when it is opened, 500 at a time, with the next page asked for as the
  level is scrolled.
- A container reached by id is fetched when somebody asks; a lookup that may find nothing — an
  ancestor of something shared, an embed, a shortlist — goes through the **batch** route, so "not
  yours" is an absence rather than a 404 in the console. The start page asks for its shortlist in one
  batch, not sixteen `GET`s.
- A plugin's `children` and the pane's listing are the server's own page, filter, order and cursor.
- Pushed rows (ADR 0137) are kept when the window already holds the row, when its level is open, or
  when something on screen is **waiting for that id** — an embed drawn before its row arrived
  (`/table` seen from a second window). Everything else is ignored, and a known parent grows a chevron.
- A reconnect lists again only the levels that are open; a level listed earlier and since collapsed is
  marked stale and listed when it is next opened. Containers held without a listing behind them are
  re-asked in one batch. The first `open` of a socket is not a reconnect.
- **The shell no longer sends `containersSince`.**

**A loading indicator appears only after 200 ms** (`lib/slow.ts`). A row whose level is being listed
shows a spinner, and an open level with nothing in it yet shows a placeholder line — each only once the
wait has lasted long enough to notice. A listing that lands sooner draws nothing in between; that is
every listing the desktop answers from its copy and most on a good connection.

## What stays

- **The desktop main process still keeps its copy** (ADR 0135–0140) and still asks for it with
  `containersSince`; offline needs it. A desktop window's reads go to the local origin, which forwards
  them to the server while it is reachable and answers roots, children, by-id and batch from that copy
  only when it is not (`answerWithoutServer`). Connected, a desktop window waits for the server like a
  browser tab does; it does not draw from the copy first.
- The server's top-of-tree prefix on a first copy (ADR 0169) still serves that copy.
- **Removed with it**: the desktop gateway's answer to a _window's_ `containersSince` (ADR 0141's
  local answer, ADR 0169's account-bound watermark), the `want` hint on `containersSince`, and the
  embed edges a first copy carried (ADR 0142), which had no reader left. A window's `containersSince`
  is now dropped rather than forwarded, so a shell cached from before this cannot have the server
  scan the workspace onto the app's socket. `references` stays on the wire, always empty, because
  installed desktop apps validate frames with a schema that requires it.

## Consequences

- A page load costs the roots and one listing, whatever the size of the account.
- A level that has never been opened costs a request when it is, which is the wait the 200 ms rule is
  about.
- The ordering and filtering reimplemented in the client for listings (`listChildrenPage` over the
  map, with its collation caveat) is gone; the server's order is the only one.
