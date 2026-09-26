# ADR 0175 — The window is let in on the session this machine remembers

- Status: superseded by [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), which absorbed it on 2026-09-26
- Date: 2026-09-16
- Finishes: [ADR 0174](0174-the-window-opens-on-the-shell-this-machine-has.md), which left this one wait
- Keeps: [ADR 0043](0043-an-unsendable-message-waits.md) — this is that session, asked for earlier

## Context

ADR 0174 took the network out of everything on the launch path except one thing, and named it: the
router awaits `restoreSession()` before it renders any route, `restoreSession` awaits
`POST /api/auth/refresh`, and the local origin answers that from the session it is holding **only when
the server cannot be reached**. So on a slow-but-reachable connection the window is blank — not a
skeleton, blank, because `App.vue` is a bare `<RouterView />` — for as long as one round trip takes,
in front of a machine holding a copy of everything it was about to draw.

It could not simply be answered early. The access token would have to be one this process invented,
and the shell puts its bearer on every request; the server answers a made-up bearer with 401, the
client refreshes and retries, and a second 401 is `clearSession()` and the sign-in page. A launch that
painted quickly would sign the user out for it.

## Decision

**The desktop app answers the first refresh with the session it remembers, and the window behaves as
it does offline until the real one arrives.**

- The shell asks its first refresh **copy-first**. The local origin answers from the session it holds
  — the same answer `answerRefreshOffline` has always given with no server, offline header and all —
  and hands over a token with the `note-offline.` prefix. Only where there is a copy to be offline
  with: an installation without a local store falls through and waits for the server, as before.
- The shell recognises that prefix (`isOfflineToken`, moved into `@note/protocol` so both ends can
  read it), opens the window on that session, and **immediately asks for the real one** without the
  header. When it arrives it is adopted, and the app is ordinarily online. If the server refuses the
  cookie, that is a genuine sign-out and the router puts up the sign-in page.
- **A token this process invented never leaves this machine.** A request carrying one is answered the
  way it would be with no server at all: out of the copy, or with the 503 that says which of the two
  things went wrong. That is what makes the window between the two answers safe, and it is also true
  of the offline case that has always existed — where, until now, such a request was forwarded and
  refused the moment the server came back.

The result is exactly what it says: for the second or two before the real session lands, the app **is**
offline. It draws the tree, the panes, the transcripts and the pictures out of the copy, it says so in
the places that show offline, and anything that genuinely needs the server waits — which on a slow
connection it was going to do anyway.

## Consequences

- With a warm copy, a desktop launch reaches a drawn application without a single blocking round trip.
  Together with ADR 0174 that is the whole launch path.
- A window can be open, briefly, on a session the server would refuse — a revoked device, an expired
  refresh family. It shows the app and then the sign-in page a moment later. The data it drew in
  between is this machine's own copy of this account's work, which is on its disk either way.
- The offline grace period (`offlineSessionFor`, fourteen days) now governs how stale a remembered
  session may be **at launch**, not only with no network. That is the same claim it always made.
- The socket is unaffected: with a local copy the window's `/api/ws` is terminated by the app's own
  gateway, so an invented token never goes near the server there either.
- Main-process code, so it reaches people with a new desktop installer (ADR 0101). The shell half
  deploys normally: a browser gets a server-issued session from the first call and never sees any of
  this.
