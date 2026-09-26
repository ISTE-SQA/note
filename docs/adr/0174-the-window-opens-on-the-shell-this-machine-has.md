# ADR 0174 — The window opens on what this machine has

- Status: superseded by [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), which absorbed it on 2026-09-26
- Date: 2026-09-16
- Extends: [ADR 0172](0172-a-desktop-window-draws-the-tree-from-its-copy-first.md) and
  [ADR 0173](0173-a-plugin-view-may-be-drawn-twice.md) to the launch itself
- Amends: [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) on when the shell check runs

## Context

ADR 0172 and 0173 took the network out of drawing the tree and a plugin view on a machine holding a
complete copy. Neither touches what happens first: **starting the application**. An audit of a
connected launch against a slow server found this chain, and every link of it is a round trip to be
told something this machine already knows:

1. `main.ts` awaited `shellSource.refresh()` **before the window was created** — `native-contract.json`
   with a four-second timeout, and, when the build has moved, `index.html` with another four.
2. `ShellSource.sources()` asked the **server first** for every name that is not content-hashed
   (`/index.html`, `/theme.js`, an icon), each with a ten-second first-byte deadline, unless that
   launch's check had already confirmed the build. `/theme.js` is a blocking head script.
3. `POST /api/auth/refresh`, awaited by the router guard before any route renders — a blank window
   until it answers.
4. `GET /api/plugins/runtime`: no pane can mount without it.
5. `GET /api/view-groups`: the pane area is a skeleton until it lands. Then `/api/container-types`,
   `/api/container-shares`, `/api/notifications`.
6. Every avatar and inline picture: `GET /api/blobs/:id/content`.

The copy held an answer for all of it. It was consulted only when a request **failed**.

## Decision

**Nothing on the launch path waits for the server when this machine can answer.** Three mechanisms,
because the three kinds of thing differ in what "can answer" means.

### The shell's own bytes

- `sources()` asks the cache first whenever the cache is **stamped**, as well as for a content-hashed
  name. The stamp names the build every file in the cache came from, so what it answers with is one
  coherent shell — this machine's, possibly one deploy behind. With no stamp there is nothing coherent
  to serve and the server is asked first, exactly as before.
- `refresh()` is no longer awaited before `openWindow()`. It runs behind the window and answers
  `{ changed }`: a different build, or a shell needing a newer installer, reloads every window that is
  not on the first-run page. The server serving the build the cache holds — **nearly every launch** —
  changes nothing and costs one request nobody is waiting on.

### The launch reads

`pluginRuntime`, `viewGroups`, `containerTypes`, `containerShares`, `notifications` and
`notificationMutes` are answered early **out of the response cache**, on the `x-note-copy-first`
header, and the shell asks again behind them exactly as it does for the tree (ADR 0172's
`lib/copy-first.ts`, loop guard included). Every one of them is a route whose URL _is_ the question —
nothing assembled at render time — so the body the last online launch stored under that URL answers
the question this launch is asking. `store/offline.ts` has classified all of them `copy` for the
offline case all along; this is the same answer, given while the server is there.

### A blob's bytes

`GET /api/blobs/:id/content` is answered from the store whenever the store has it, like a
content-hashed plugin asset and for the same reason: a blob is **content-addressed**, its id names a
sha256, and the bytes behind an id cannot become different bytes. No header is involved, because an
`<img src>` cannot send one and there is nothing for the shell to opt into. The blob's **row** is not
this — `safety` is a decision a person makes later (§3.4) — and stays a read of the server.

## Consequences

- A launch with a warm cache paints at the speed of the disk on any connection: the shell, the
  registry, the workspaces, the types, the shares and every face and picture come off it, and the
  server is asked behind all of them.
- **A deploy costs one reload, once.** The launch after a server upgrade opens on the previous shell
  and replaces it when the check comes back. That is the bargain ADR 0039's ordering avoided, taken
  deliberately: a rare reload against a wait on every launch.
- The window can be open for a moment on a shell whose `nativeContract` this app does not meet,
  immediately after a server upgrade that raises it, until the check returns and reloads it onto the
  bundled one.
- A blob whose share was revoked keeps rendering from this machine's copy until the copy notices.
  That was already true offline; it is now true for as long as the bytes are on this disk.
- The origin half is main-process code: it reaches people with a new desktop installer (ADR 0101), not
  a deploy. The shell half deploys normally, and asks for nothing an older app will not ignore.

## What this does not do

**`POST /api/auth/refresh` still waits**, and it is the one thing left that holds a blank window. The
local origin answers it from its remembered session only when the server cannot be reached, and it
cannot answer early: the access token it would have to invent is not one the real server would
accept, and every request the copy does not answer carries it. Letting the window render on a session
this machine remembers while the token is still on its way is a change to how the app decides somebody
is signed in, and it needs its own decision.

— It got one the same day.
[ADR 0175](0175-the-window-is-let-in-on-the-session-this-machine-remembers.md) does exactly that, and
answers the objection above by never letting an invented token leave the machine: until the real
session lands, the window **is** offline.
