# 0002 — The desktop app is Electron around a local origin, and a window opens on what this machine has

- **Status:** accepted
- **Date:** 2026-08-19
- **Revised:** 2026-10-15
- **Absorbs:** 0039, 0174, 0175
- **Related:** [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0101](0101-installers-and-updates-come-from-the-instance.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)

## Context

The desktop app has to run the shell that already exists, against a server the user names, hold a
local copy of the instance, keep working when that server is unreachable, and queue what cannot be
sent yet. Two choices shape everything else: which host runs the shell, and what origin the shell's
page has.

The page's origin matters because the plugin isolation claim (D4) is `connect-src 'self'`, constructed
stylesheets in shadow roots and `'wasm-unsafe-eval'` for Loro — a claim about one Chromium CSP, made
about one origin. Everything the shell fetches already goes through that origin: blobs, plugin assets
and the API are all `/api/...` on one host ([0005](0005-a-blob-is-content-addressed-and-goes-through-the-platform.md)). So there is exactly one thing to stand in
front of.

And a desktop app that holds a copy of everything should not start by waiting for a server to tell it
what it already knows.

## Options

1. **Tauri** — a Rust host around the system webview. Small, and `loro` is native in Rust. Rejected:
   the shell would run on WebView2 and WKWebView with different CSS, `ScrollArea`, shadow-DOM and WASM
   behaviour, and the e2e suite — the only gate this repository has — runs on neither; the isolation
   claim would need verifying twice; and the sync engine would be written a second time in a second
   language.
2. **Load the remote server directly.** No offline story: the shell itself comes off the network.
3. **A bundled shell on `file://` or a custom `note://` scheme.** The page's origin is not the
   server's, so `connect-src` must name an external origin, the refresh cookie is third-party and CORS
   becomes a deployment concern. A custom scheme also cannot carry `ws:`, and a client that cannot open
   a socket cannot sync.

## Decision

### 1. Electron, with a Node main process

**Electron.** The webview is the product: Electron ships the engine the product is already tested in.
The main process is Node, so it reuses `@note/protocol` and `@note/container-model` directly and runs
the local Loro peer and store as a straight reuse of what the server does. The renderer runs with
`webviewTag: false` (`packages/desktop/src/window.ts`).

### 2. The window loads a loopback HTTP origin

**The main process runs an HTTP server on `127.0.0.1`, and the window loads that**
(`packages/desktop/src/origin.ts`). It serves the shell and answers `/api/*` — the socket included —
by proxying to the configured server, or out of the local copy.

- **The renderer is the browser's, unchanged.** It talks to `/api` on its own origin, so
  `connect-src 'self'` is literally true and no plugin learns that a remote server exists.
- **The main process owns the session.** The refresh cookie is stripped from every response and
  injected on the requests that need it; the refresh token lives in the OS keyring through
  `safeStorage` (`session.ts`). No keyring, no remembered session. The one credential that outlives a
  reload never reaches a page that runs plugin code, and a background pass can run with no window open.
- **Offline is this server answering out of the local store** ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)), not a mode the
  client knows about. With a local copy the origin also terminates `/api/ws` and is a peer in its own
  right ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)); without one the socket is forwarded byte for byte.
- **Who else can reach it:** anything running as the same user. So it binds `127.0.0.1` only, and
  **every request must carry a per-launch secret** (`randomBytes(24)`) — as a header the preload adds,
  or as the `HttpOnly; SameSite=Strict` cookie the first navigation earns so subresources and lazy
  chunks carry it too. A page that guesses the port gets 403 before the proxy has looked at the path.
- **The port is remembered per installation** (`Session.originPort`), because the port is part of the
  origin and everything the shell keeps in `localStorage` — the workspace arrangement, the open rail,
  seen plugin updates — is keyed by it. A remembered port that is taken falls back to a fresh one,
  which is then remembered. The secret, not the port, is the guard.

### 3. The shell comes from the server, with the installer's copy as the floor

`ShellSource` (`shell-source.ts`) prefers the shell the server is serving and caches it; the bundled
build is the floor, and a server shell whose `nativeContract` this app does not meet is refused in
favour of it. The cache is keyed by a **build stamp** in `native-contract.json` — a digest over every
file in `dist` ([0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md) has the plugin half of that rule). `/assets/` is content-hashed and
always answered from the cache.

### 4. Nothing on the launch path waits for the server when this machine can answer

- **The shell's bytes.** Whenever the cache is stamped, `sources()` answers from it — one coherent
  shell, possibly one deploy behind. With no stamp the server is asked first. `refresh()` is **not**
  awaited before `openWindow()`: `refreshShellBehindTheWindow()` in `core.ts` runs it behind the
  window, and a changed build, or one needing a newer installer, reloads every window not on the setup
  page.
- **The launch reads** are answered once from the copy and kept level by pushes, as every other read
  is ([0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- **A blob's bytes** (`GET /api/blobs/:id/content`) are answered from the store whenever it holds
  them, like a content-hashed plugin asset: a blob id names a sha256, so the bytes cannot change. No
  header is involved — an `<img src>` cannot send one. The blob's **row** is not this: `safety` is a
  decision made later, and stays a read of the server.
- **The session.** Where there is a local copy, the shell's first `POST /api/auth/refresh` is asked
  copy-first and the origin answers from the session it remembers (`answerRefreshOffline`) with a
  token carrying the `note-offline.` prefix (`isOfflineToken` in `@note/protocol`). This answer does
  not wait in the one-refresh-at-a-time queue. The shell opens the window on it and **immediately asks
  for the real session** without the header; a refused cookie is a genuine sign-out.
- **A token this process invented never leaves this machine.** A request carrying one is answered as
  it would be with no server: out of the copy, or with the 503 that says why. Until the real session
  lands, the window **is** offline — it draws from the copy and says so where offline is shown.

### What the local origin admits

A request is answered only when it says `Host: 127.0.0.1:<the origin's port>`, secret or not, and a
socket upgrade likewise; anything else is refused, which closes DNS rebinding (security review 2026-12-14, L31). The two
paths let in without the launch secret — `/sandbox/*` and a plugin's content-hashed assets — are answered
**anonymously**: the caller's `authorization` and cookies are stripped, the bearer the main process reads
with is never replaced from them, and nothing they are answered is kept.

The window navigates, redirects and receives the launch header only on the origin's exact address: `http`,
`127.0.0.1`, the origin's own port, no user name, decided by parsing the URL (`isOwnOrigin` in
`window.ts`), never by a prefix (L39).

An offline token is the prefix, a nonce and its HMAC under a key made at launch and made again when the
session ends, and it counts only while a refresh cookie is held (`mintedHere`). Any other offline-shaped
token is a 401 and is never forwarded (M11). **The server clearing the refresh cookie is a sign-out** the
main process acts on — logout, or a refresh refused with 401/403: the session forgets its user, the copy is
closed and detached (the disk is untouched), and it is opened again at the account's next sign-in. An app
launched with no network and a remembered session is let in exactly as before.

### 5. The window's buttons are the platform's, drawn over the shell

There is no title bar. Windows and Linux put the buttons top right, over the tab strip; macOS puts the
traffic lights top left, where they are wider than the side rail. The shell learns which, and how much,
from `navigator.windowControlsOverlay` (`lib/window-controls.ts`), and keeps clear of them:

- **`titleBarOverlay` is set on macOS too**, although it draws nothing there. Without it the API answers
  "no overlay", which reads as "no buttons", and the shell draws underneath them.
- **On macOS they get a 28 px row across the window** (`TitleRow.vue`). Nothing at that edge is as wide as
  they are, and keeping each column clear of them left them straddling the rail's border. The row says
  where the focused tab is — workspace, folders, title — and that the app is offline when it is; a
  folder shows itself in the sidebar, and the rest moves the window. In full screen macOS takes the
  lights away and the row goes with them. Split panes each have a tab strip, so the tabs could not
  move up into it.
- On macOS the window is named after the same place, for Mission Control and the Window menu.
- **macOS keeps a menu bar** (`menu.ts`), because ⌘C, ⌘V, ⌘Q and ⌘H are delivered through it. ⌘M opens a
  window, as Ctrl+M does elsewhere, so Minimize has no shortcut.
- **On macOS the app names itself `Note`** before anything asks for a path. Elsewhere it is still
  `@note/desktop`, from `package.json`, because `userData` follows from the name and changing it would
  leave every installed copy behind.

## Consequences

- One interception point for caching, offline answers, the outbox and the local peer, and a desktop
  renderer that is byte-for-byte the browser's.
- ~150 MB per install and more memory than Tauri would cost; the cheaper side of the trade for
  internal desktop machines. Chromium's fixes arrive with a new installer, which comes from the
  instance and installs itself ([0101](0101-installers-and-updates-come-from-the-instance.md)).
- Every request takes one more hop through Node, streamed. The proxy has to be careful about
  hop-by-hop headers, `Set-Cookie` and what must not be cached; those rules live in `origin.ts` alone.
- With a warm copy a launch reaches a drawn application without a single blocking round trip.
- **A deploy costs one reload, once**: the first launch after a server upgrade opens on the previous
  shell and replaces it when the check returns. Briefly, that shell may be one whose `nativeContract`
  this app does not meet, until the reload puts it on the bundled one.
- **The stamp is a promise the build keeps.** A hand-edited `dist` that does not move
  `native-contract.json` is served from the cache until something else moves.
- A window can be open for a moment on a session the server would refuse (a revoked device, an
  expired refresh family): it shows this machine's own copy, then the sign-in page.
- `offlineSessionFor` (fourteen days, `origin.ts`) governs how stale a remembered session may be at
  launch as well as with no network.
- A blob whose share was revoked keeps rendering from this machine's copy until the copy notices.
- The origin half of all this is main-process code and reaches people with a new installer; the shell
  half deploys normally and a browser never sees any of it.

## History

- 2026-08-19 — Electron chosen over Tauri (was ADR 0002).
- 2026-08-19 — The window loads a loopback origin that proxies `/api` and owns the session (was ADR 0039).
- 2026-08-30 — The native app gained an update feed from the instance; "no update feed" dropped (see [0101](0101-installers-and-updates-come-from-the-instance.md)).
- 2026-08-31 — Shell cache keyed by a build stamp instead of per-file revalidation (was ADR 0106, shell half).
- 2026-09-01 (undated in the records) — The origin port is remembered per installation instead of random per launch.
- 2026-09-16 — The window opens on the stamped cache and the check runs behind it; blob bytes answered from the store (was ADR 0174).
- 2026-09-16 — The window is let in on the remembered session with a `note-offline.` token (was ADR 0175).
- 2026-09-23 — The origin no longer waits for the VPN; only the shell check does (see [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md)).
- 2026-09-26 — Launch reads answered once from the copy; the early session skips the refresh queue (see [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md)).
- 2026-10-15 — The built-in VPN was removed; the shell check no longer waits for a tunnel's decision (see [0048](0048-the-vpn-is-a-tunnel-for-this-app-not-for-this-machine.md)).
- 2026-12-15 — After the security review 2026-12-14: the origin checks `Host`, answers secretless paths anonymously, holds navigation to its exact port, and signs offline tokens; a sign-out closes the copy.
- 2026-12-24 — macOS: the traffic lights, the menu bar and the app's name (section 5).
- 2026-12-24 — macOS: a title row holds the traffic lights and says where the focused tab is, instead of a gap over the rail and the sidebar.
