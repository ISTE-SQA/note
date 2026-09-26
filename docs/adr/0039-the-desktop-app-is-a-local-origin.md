# 0039 — The desktop app is a local origin

- **Status:** superseded by [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-19
- **Follows:** [ADR 0002](0002-desktop-shell-electron.md) (Electron), [ADR 0007](0007-every-byte-through-the-platform.md)

## Context

The desktop app has to run the shell that already exists, against a server the user names, and — later
— keep working when that server is unreachable. The obvious two arrangements both give something up:

1. **Load the remote server directly**, as a browser would. Everything works exactly as it does today,
   and there is no offline story at all: the app shell itself comes off the network.
2. **Load a bundled shell from `file://`** and let it call the remote server. Then the page's origin is
   not the server's, so `connect-src 'self'` (D4) has to name an external origin, the refresh cookie is
   third-party, CORS becomes a deployment concern, and every one of those is a change to the isolation
   claim the plugin system rests on.

There is a third arrangement, and ADR 0007 is what makes it cheap: **every byte already goes through
the platform's own origin**. Blobs, plugin assets and the API are all `/api/...` on one host. So there
is exactly one thing to stand in front of.

## Decision

**The main process runs an HTTP server on `127.0.0.1`, and the window loads that.** It serves the
shell, and it answers `/api/*` by proxying to the configured server.

- The renderer needs no changes. It still talks to `/api` on its own origin, so `connect-src 'self'`
  is literally true, plugins are isolated by the same CSP as in a browser, and no plugin learns that a
  remote server exists.
- **The main process owns the session.** The refresh cookie is stripped from every response and
  injected onto the requests that need it, so the one credential that outlives a reload never reaches
  a page that runs plugin code — and a background resync can run with no window open.
- **Offline is this server answering out of a local store** instead of the network
  ([ADR 0041](0041-the-local-copy.md)). It is not a mode the client knows about; no view changes.
- **The shell is fetched from the server and cached**, with the installer's copy as a floor. Upgrading
  a server upgrades every desktop client, which is why the native app needs no update feed.

### Why not a custom protocol

`note://` would be tidier and is what a lot of Electron applications do. The sync channel is a
WebSocket, and `ws:` does not exist over a custom scheme; a client that cannot open a socket cannot
sync. A loopback HTTP origin is the only shape that keeps the socket, the cookies and the CSP working
at once.

### Who else can reach it

Anything running as the same user. So: a random port, bound to `127.0.0.1`, and a per-launch secret
that every request must carry — as a header the preload adds, and as a cookie the first navigation
earns so that subresources and lazily imported chunks carry it too. A page in the user's browser that
guesses the port gets 403 before the proxy has looked at the path.

## Consequences

**What this makes easy.** One interception point for caching, for offline, for the outbox, and for the
local CRDT peer. A desktop app whose renderer is byte-for-byte the browser's. A session that can be
held in the OS keyring instead of in the page.

**What it costs.**

- Every request takes one more hop through Node. Streamed, so an attachment is not buffered — but it
  is a hop, and ADR 0007 already accepted one for the same reason.
- The proxy has to be careful about hop-by-hop headers, about `Set-Cookie`, and about not caching what
  must not be cached. Those rules live in one file rather than being spread through the client.
- A WebSocket upgrade is forwarded byte for byte, so nothing here understands the sync protocol — which
  is a feature until the local peer needs to terminate it, and that is where the next phase begins.
