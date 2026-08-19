# Proposal — the desktop app, and the local copy

- **Status:** proposed
- **Date:** 2026-08-19
- **Closes:** PLAN Milestone 11 item 4 (desktop apps), open work item 8 (a lost offline edit),
  ADR 0002 (unwritten, Tauri vs Electron)
- **Requires closing:** ADR 0003 (SQL-authoritative tree) — for offline _structural_ edits only

## What was asked for

An Electron build of the shell. Windows now, macOS later. A Docker image that builds it. It asks for
the server address on first run. No menu bar and no title bar: the window controls live in the tab
strip of the rightmost pane, because a strip of chrome across the top is vertical space spent on
nothing. And **partial offline** — a setting with three values (nothing, most recent up to a size
limit, everything), CRDT editing while disconnected, queued sending of mail and chat messages, and
the "everything" setting doubling as a backup of the instance on the local machine.

## What is there now

Most of this is already built, in a shape that happens to be exactly right.

- **Every byte already goes through the platform's own origin** (ADR 0007). No presigned URLs, no
  bucket origin, no plugin origin in the browser — blobs, plugin assets and the API are all
  `/api/...` on one origin. `connect-src 'self'` (D4) is literally true.
- **The server is a full Loro peer**, not a relay (`packages/server/src/crdt/service.ts`): snapshot
  plus an append-only update log, debounced snapshots, compaction, idle eviction, per-document
  locking. That is a design a second peer can reuse almost verbatim.
- **The sync protocol already tolerates disconnection.** `sync/subscribe` carries the client's version
  vector and the server answers with a delta (`packages/protocol/src/sync.ts`); the client
  reconciles against the server's vector rather than replaying a queue it kept
  (`packages/client/src/lib/document.ts`).
- **A draft is already a container** with its own `document@1` CRDT (ADR 0025) — for both mail and
  RocketChat. Composing offline is therefore not a new storage problem, only a new _sending_ problem.
- **Every plugin→backend call goes through one seam**, `ctx.rpc` (`packages/plugin-api/src/context.ts`),
  which is 22 call sites across the plugins and one route on the server. An outbox has exactly one
  place to sit.
- **A manifest already classifies what an action is** — `risk`, `humanOnly`, and a test that fails on
  an unclassified capability. Adding "and this one may be queued" is one field on a schema that
  already exists for this kind of question.
- **A service worker already caches plugin assets** (`packages/client/public/sw.js`) and refuses, on
  purpose, to cache anything else under `/api/`. Its reasoning ("a cache outlives the session and is
  readable by the next person to use this profile") is a browser argument. It does not apply to a
  desktop app with its own encrypted store, which is why the desktop copy is not built on it.
- **The client keeps no durable state** beyond three `localStorage` keys. There is no IndexedDB, no
  local database, nothing to migrate away from.

And two things that are in the way, both already written down as debts:

- **The containment tree is SQL-authoritative** (ADR 0003). `parent_id` and `sort_key` are columns,
  not a Loro movable tree. The ADR says in its own consequences: _"What is genuinely missing is
  offline structural edits… This must be closed before the offline work."_ It is still open.
- **An offline edit is lost** if the last holder of a document releases it before the socket returns
  (PLAN, open work item 8). Nothing persists a document the renderer is no longer showing.

## The shape of the answer

Two ideas carry the whole design.

### 1. The desktop app is a local origin

The main process runs an HTTP server on `127.0.0.1:<random port>` and the window loads **that**. It
serves three things:

- the bundled shell (`@note/client`'s `dist`), with the same CSP the nginx image sets;
- `/api/*`, proxied to the configured remote server with the access token injected;
- `/api/plugins/:id/assets/*`, from the local asset cache first.

Everything follows from it:

- **The renderer needs almost no changes.** It still talks to `/api` on its own origin. `connect-src
'self'` is still true, so plugins are isolated exactly as they are in the browser, and no plugin
  learns that a remote server exists. There is no second code path through the client for "desktop".
- **Cookies and CORS stop being a problem.** The refresh token never reaches the renderer at all: the
  **main process owns the session** and keeps the refresh token in the OS keychain
  (`safeStorage`). That is also what lets a background resync run with no window open.
- **The offline layer has one place to live.** Offline is not a mode the client knows about; it is the
  local origin answering out of the local store instead of the network. Adding it changes no view.
- **Custom protocols are not an option**, for the record: the sync channel is a WebSocket and `ws://`
  does not exist over a custom scheme. A loopback HTTP origin is the only thing that keeps the
  socket, the cookies and the CSP all working at once. It is bound to `127.0.0.1`, on a random port,
  and every request must carry a per-launch secret header injected by the preload script, so another
  process on the machine cannot talk to it.

### 2. The local peer sits in the middle

The renderer's Loro peer talks to the local peer; the local peer talks to the server's. Three peers
in a chain, which is a thing CRDTs are for.

```
  renderer (Loro, WASM)  ──ws──▶  main process (Loro, node) ──ws──▶  server (Loro, node)
        volatile                    SQLite, durable                  Postgres, authoritative
```

- Offline, the local peer answers `subscribe` from its own store and accepts updates into it. The
  window behaves as though the server were there, because as far as it can tell one is.
- Online, the local peer relays in both directions and reconciles by version vector — the same
  mechanism the client already uses, run once more, one hop earlier.
- **Open work item 8 dies here.** An edit is durable the moment it reaches the main process, whether
  or not any window still holds the document.
- Presence and the `notify` and `agent` channels are relayed unchanged when online and simply absent
  when offline.

## The window chrome

- `frame: false`, `titleBarStyle: "hidden"`, plus **`titleBarOverlay`** on Windows. The controls are
  drawn by Chromium, natively, at the top right — which keeps Windows 11's snap-layouts flyout on
  hover over Maximize, something hand-drawn buttons do not get. Height and colours are set from the
  theme, and re-set when the theme changes.
- The renderer reserves the space with `navigator.windowControlsOverlay.getTitlebarAreaRect()` and a
  `resize` listener on it, published as a CSS variable. **The rightmost leaf of the top row of the
  pane tree** gets `padding-right: var(--window-controls-width)` on its `TabStrip`. There is already
  a helper for finding it (`lib/layout-tree.ts`), and there is already a precedent for the shell
  reserving space around furniture (ADR 0016/0017).
- **Dragging the window** is `-webkit-app-region: drag` on the strip's _empty filler_ only — never on
  a tab, never on the `+` button. A tab is HTML5-draggable today and an app-region drag would eat the
  `dragstart`. This is the one place the two features collide and it is avoided by geometry.
- **No menu.** `Menu.setApplicationMenu(null)` on Windows. What the menu silently provided has to be
  re-registered as accelerators in the main process — reload, hard reload, zoom in/out/reset, full
  screen, devtools, quit — because the shell's own keybindings (`lib/keybindings.ts`) never claimed
  them. Copy/cut/paste keep working through the standard `Edit` role only on macOS, so macOS keeps a
  minimal application menu; on Windows they are handled by Chromium regardless.
- **macOS, when it comes:** the traffic lights are on the _left_, so the reservation moves to the top
  of the `SideRail`, not the tab strip. `titleBarStyle: "hiddenInset"` and
  `trafficLightPosition` place them; the rail is 48px wide and the lights are ~70px, so the rail
  gains a top inset rather than a right one. It is the same mechanism pointed at a different edge.

## The build container

One image, `infra/docker/Dockerfile.desktop`, reusing the existing `deps`/`build` stages by pattern
rather than by inheritance (the current file has no BuildKit syntax and must keep none — the tofu
provider builds through the classic endpoint).

- Base: `electronuserland/builder:wine` — Node plus Wine, which is what `electron-builder` needs to
  produce an NSIS installer from Linux.
- Inputs: the repo. Outputs: `dist/desktop/` bind-mounted out — `Note Setup <version>.exe` (per-user
  NSIS, no admin rights), a portable `.exe`, and the unpacked directory for debugging.
- `npm run desktop:build` wraps `docker build` + `docker run -v`, so nobody has to remember the
  invocation. It is not part of `npm run check`; it is minutes long and has no bearing on whether the
  tree is correct.
- **macOS cannot be cross-built** and will not be attempted. `electron-builder --mac` needs macOS
  itself for `codesign` and notarisation. The plan for macOS is a second, tiny script that runs on a
  Mac against the same repo; the Docker image builds Windows and Linux only. Saying otherwise would
  produce an unsigned `.app` that Gatekeeper refuses to open, which is worse than no artefact.
- Electron's own download (~100 MB per platform) is cached in a Docker volume, not re-fetched per
  build.

## First run

A small window before the shell: **server address**, validated by `GET /api/healthz` and then by
`GET /api/auth/...`, and a clear failure for each of "no such host", "not a Note server", "certificate
not trusted". Then the ordinary login view, in the shell, on the local origin.

- The address is stored in the app's config; the session goes to the keychain.
- **One server per profile.** Switching servers is an explicit action in settings that names what it
  discards. Local stores are keyed by server origin plus user id, so switching back finds its copy
  intact and two accounts never share one cache.
- **Self-signed certificates**: an internal instance is likely to have one. The app shows the
  fingerprint and asks once, pinning the answer per host. It does not disable verification globally.

## The shell updates itself

Only the native part of the app is in the installer. **The shell is fetched from the configured
server and cached**, the same way plugin assets already are, so upgrading the server upgrades every
desktop client without anyone reinstalling anything.

This falls straight out of the local origin. When the window asks for `/`, the local origin answers
from its cache and revalidates against the remote in the background; `index.html` is network-first
with a cache fallback, and `/assets/*` is cache-first forever, which is safe because Vite
content-hashes every file it emits and the nginx image already marks them `immutable`. It is the
policy `public/sw.js` describes in its own comments, moved into the main process and made durable.

Four things this needs to be true rather than merely nice:

- **A bundled shell ships as the floor.** The installer carries a build of `@note/client` so a fresh
  install has something to draw before it has ever reached a server, and so a server that is down
  does not mean a window that is blank. The newest of "bundled" and "cached from the server" wins.
- **The native contract is versioned.** The preload script exposes an API (window controls, the
  offline settings, the outbox, the local session) and a shell from a newer server may want more of
  it than an old installer has. So the main process declares a contract version, the shell declares
  the minimum it needs, and a shell that needs more than this installer offers is **not loaded** —
  the app falls back to its bundled build and says, once, that a new installer is available. Without
  that, upgrading the server bricks every desktop client that has not been reinstalled.
- **What genuinely needs a reinstall is named.** Chromium itself, Electron, the local store's
  schema, the proxy and the sync engine. Security fixes to Chromium arrive only with a new installer;
  that is the honest cost of not running an update feed, and the app should show its own version and
  the shell version it is running side by side in settings.
- **The server is already trusted with this code.** Fetching and running the shell from the
  configured server is not a new trust relationship — it is the same code the same server serves to
  the same person's browser. The pinned certificate from first run is what makes "the configured
  server" mean something.

Auto-update of the native part is deliberately out of scope: it would mean an update feed to host and
signed artefacts for it to verify, which is more infrastructure than the rest of this has.

## What is copied, and the setting that decides

`Settings → Offline`, three values, exactly as asked:

| Setting                  | What is stored locally                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------- |
| **Nothing**              | Session and preferences only. Behaves like the web app. Plugin assets still cached.     |
| **Recent, up to _N_ GB** | Everything you have opened, newest first, evicted by least-recently-used until it fits. |
| **Everything**           | Every container the account can read, every blob, no eviction.                          |

What "everything" means concretely, per container: its row (title, type, parent, sort key, ACL
summary), its CRDT snapshot and update tail, its text projection, and the blobs it references. Plus
the plugin registry and every plugin's assets.

- **Blobs dominate the budget.** A CRDT snapshot for a long document is tens of kilobytes; one PDF is
  ten megabytes. The size limit is enforced against blobs first — a "recent" copy keeps a container's
  text long after it has evicted its attachments, and says so in the file's placeholder.
- **Eviction is by container, not by row**, and never evicts anything with unsynced local changes or
  anything pinned. A pin is a right-click on a sidebar row: "Keep offline".
- **Backfill is background and interruptible**, rate-limited so that switching to "everything" on a
  large instance does not saturate the server or the laptop's disk. Progress is a line in settings.
- **The local store is encrypted at rest** with a key held in the OS keychain (`safeStorage`, i.e.
  DPAPI on Windows, Keychain on macOS). D3 says the server can read your data; it does not say a
  stolen laptop can. SQLCipher via `better-sqlite3-multiple-ciphers`, and blobs as encrypted files in
  a content-addressed directory.
- **Signing in offline**: the shell needs a session to draw anything. The main process keeps the last
  successful login and grants a local session for a configurable grace period (default 30 days)
  without contacting the server, then requires a real login. The access token it mints for the
  renderer in that state is local-only and is never accepted by anything but the local origin.

## Offline search

Server search is Postgres `tsvector` (D6) behind a `SearchIndex` interface. Offline, the local origin
answers `/api/search` from **SQLite FTS5** over the text projections it has copied. Two honest
differences, both shown in the result list: it searches only what is stored locally, and its ranking
is not Postgres's. When online, search goes to the server as it does today.

## What works offline, and what does not

The user asked for the limitations. These are all of them I can find.

**Works, fully:**

- Reading anything in the local copy — documents, tables, drawings, files, mail and chat that were
  mirrored before the disconnect.
- Editing the _content_ of anything: documents, tables, Excalidraw drawings, sections, mail and chat
  drafts. All of it is Loro, all of it merges, and there is no conflict UI by rule (CLAUDE.md §4.3).
- Composing a mail reply or a chat message, including embeds and attachments.
- Local search, view state, workspaces, tabs and layout.

**Works, with a caveat:**

1. **Sending is queued, not immediate.** A queued mail carries the `Date` of when it is actually
   sent, not when it was written — this is SMTP's semantics, not ours, and the outbox shows the write
   time so the difference is visible. A recipient may receive an answer to a three-day-old message
   with today's date.
2. **Attachments uploaded offline are re-checked on arrival.** The quota and the digest are the
   server's to enforce; an upload can be refused on reconnect for quota even though it succeeded
   locally. The outbox surfaces that as a failed item with the draft intact.
3. **An edit to something you lost access to is dropped.** ACLs are the server's (CLAUDE.md §4.2) and
   a revoked permission is discovered at reconnect. The update cannot be applied, so the local copy
   is kept as a plain-text file in the app's data directory and a notification says where. It is not
   silently discarded and it is not merged.
4. **An edit to something that was deleted while you were away** re-applies onto a soft-deleted
   container. The container is restored if you had `edit` on it, because you demonstrably meant to
   keep it; a hard-deleted one takes the same path as item 3.
5. **Two devices offline on one document merge, but they merge as CRDTs do.** Two people rewriting
   the same paragraph get both rewrites interleaved by position, not one winner. This is the existing
   product rule ("no conflict-resolution UI, ever"), it is simply much more reachable when a device
   can be away for a week.
6. **Derived state is stale until reconnect.** Document sections (ADR 0011), the search index, the
   denormalised title and the server-side text projection are computed by the server on settle.
   Offline, titles and local search update from the local peer; sections of _newly typed_ headings do
   not materialise as containers until the server sees the document.

**Does not work offline, and cannot:**

7. **The agent.** It is an LLM behind a gateway. Chats can be read; a turn cannot be taken. Queuing a
   question to be answered later is possible and is deliberately _not_ proposed: an answer to a
   question you asked three days ago, arriving unread, is not useful.
8. **Anything a mirror has not already fetched.** Mail, RocketChat and MediaWiki are one-way mirrors
   that fetch on demand (ADR 0023). New mail does not arrive offline; a room's older history cannot
   be pulled; a wiki page that was never opened is not there.
9. **Reactions, read receipts, marking a mail read** and every other _upstream_ write that is not a
   send. These are deliberately not queued: they are cheap, they are ambiguous days later, and the
   agent rule (ADR 0035) already treats them as pushes. They are disabled offline with a tooltip.
10. **Export and render.** D13 puts headless Chromium on the server. An export queued offline would
    be a job we cannot run; export is disabled offline rather than queued.
11. **Sharing, invites, plugin installation, plugin configuration and any secret.** All are server
    authority or write-once credentials (ADR 0010). None are queued; a secret sitting in an outbox is
    a secret in one more place.
12. **Presence and live collaboration.** Obviously — but worth stating, because a document that shows
    no cursors is not broken.
13. **Nothing structural, until the tree is a CRDT** — and it is being made one first, so this is a
    sequencing note rather than a limitation of the finished app. Until that lands there is no
    offline create, rename, move or delete. See below.

## The tree, and why it goes first

ADR 0003 made `parent_id` and `sort_key` authoritative in SQL and deferred the Loro movable tree they
were supposed to denormalise. Offline that means there is nothing to merge: two machines that both
move the same folder while disconnected have two intents and no arbiter. Its own consequences say it
must be closed before the offline work, and **the decision is to close it first** rather than ship a
desktop app whose sidebar is read-only whenever the network is.

That means, as its own milestone, before the local store exists:

- A **Loro movable tree document per root** (`crdt_doc_kind` already has a `tree` value, and the
  storage and loading for it are already written).
- The `tree` sync channel, which is the existing `sync` channel with `kind: "tree"` — the protocol
  already carries a kind and the client already subscribes by container.
- **A mirror into `parent_id` and `sort_key`**, which stay as denormalisations because the sidebar,
  every ACL walk and every search join read structure without loading a CRDT. `ContainerService`
  remains the only writer of the columns; what changes is that it writes them _from_ the tree
  document instead of from the request.
- **Drift reconciliation**: a pass that detects a column disagreeing with the document and rebuilds
  the column, plus a test that concurrent moves from two peers converge and never produce a cycle.
  The cycle check that today runs inside the move transaction becomes a check on apply.

The risk is real and worth naming: this changes the authority for the structure of an instance that
is already in use. It wants its own ADR (superseding 0003), a migration that builds the tree
documents from the existing columns, and a period where the mirror is verified before anything
depends on it. The phases below put it first because everything offline is easier once it is true —
and because retrofitting a CRDT under a live tree later is exactly what ADR 0003 said would be worse.

## The outbox

- One new manifest field on an action and on a capability: `deferrable: boolean` (default `false`).
  `mail.send`, `mail.sendInvitation` and `rocketchat.send` are the three that get it. The manifest
  test already fails on unclassified declarations and gains this question.
- The local origin intercepts `POST /api/plugins/:id/rpc` when disconnected: a deferrable action is
  appended to the outbox and answered `202` with an id; anything else fails as it does today.
- The queue is durable, ordered per container, and replayed on reconnect with the same idempotency
  key it was written with — which is the point at which `Idempotency-Key` stops being ignored by the
  platform (open work item 6). Without it, a reconnect that dies mid-replay sends a mail twice.
- **The user can see it.** An "Outbox" entry in the rail's overflow with a count, listing what is
  waiting, what failed and why, with "send now" and "discard". A silent queue is how a message is
  lost for a week.
- A send that fails permanently (rejected by SMTP, room gone) leaves the draft container exactly as
  it was, because the draft is a container and was never consumed.

## "Everything" as survival

The setting is not there to recover a file you deleted — a deletion is a deletion, and it propagates
to the local copy like everything else. It is there for two situations that have nothing to do with
mistakes:

- **The server is down for days.** Everything you can read is on the machine, so you keep working:
  read it, edit it, search it, write the replies. When the server comes back, the middle peer
  reconciles and nothing was lost. This is phases 4 and 5 doing their job, not a separate feature —
  the only thing "everything" adds is that it is _all_ there rather than the recent slice. Two
  details make it hold for days rather than hours: the offline session grace period (default 30 days;
  the local session is minted by the main process and never leaves it), and the fact that eviction
  never touches anything with unsynced local changes.
- **The server is not coming back.** A local copy can seed a new one.

### Restoring into a new server

`Settings → Offline → Restore into a server` points a full local copy at a freshly seeded, empty
installation and pushes it up through the ordinary API — no direct database access, no special route,
the same guard as everything else (CLAUDE.md §4.2).

- **Container ids are preserved.** Every embed, reference and link in the product is an id; a restore
  that renumbered them would come back as a tree full of broken cards. The create route learns to
  accept a client-chosen id, which the outbox needs anyway for containers made offline.
- **Order is derived, not guessed:** the tree documents first (phase 0 made structure a CRDT, so the
  structure restores as a document rather than as a replayed sequence of moves), then container rows,
  then blobs by digest, then the CRDT snapshots.
- **It is resumable and idempotent.** Restoring tens of gigabytes over a home connection will be
  interrupted; starting again skips what is already there, by id and by digest.
- **What does not come back, and why:** accounts, sessions and invites (not container data — the new
  instance seeds its own admin); ACL grants to _other_ people (the copy holds what this account could
  read, and a grant is a fact about a pair rather than about a container); plugin credentials and
  every other secret (write-once, server-held, deliberately never in the local copy — ADR 0010);
  installed plugins (re-installed by URL; the registry is small); mail and RocketChat mirror state (it
  re-mirrors from IMAP and from the room, which is what a mirror is for); and other people's
  containers, which were never on this machine to begin with.

  Put plainly: **your own notes, documents, tables, drawings, files, chats and drafts come back, in
  their folders, with their embeds intact. The instance around them is rebuilt, not restored.**

### Making the copy trustworthy

- **A verifiable snapshot.** `Settings → Offline → Export a snapshot` writes a directory of the whole
  local copy — containers as JSON, documents as their Loro snapshots _and_ as their text projection,
  blobs by digest, plus a manifest with counts and hashes. Loro snapshots are the exact bytes; the
  text projection is what survives if this software does not. It is also the format the restore
  reads, so restoring does not require a working app on the machine that made the copy.
- **An integrity check** that walks the store, verifies every blob digest and that every snapshot
  loads, and reports. Scheduled weekly, runnable on demand. A backup nobody has ever read is a
  hypothesis.

None of this replaces backing up Postgres and rustfs (PLAN M11 item 3, still unstarted) — that is
what restores an instance _with_ its accounts, its grants and its secrets, and it is a server
concern. The local copy is what means a person is not stopped by the server being gone.

## The plan

Eleven phases. Each ends with something demonstrable. Phase 0 is platform work with no desktop in it
at all; phases 1–3 depend on nothing and could be built alongside it if it is convenient.

**0. The tree becomes a CRDT.** A movable tree document per root, the `tree` sync channel, the mirror
into `parent_id`/`sort_key`, drift reconciliation, a migration that builds the documents from the
columns, an ADR superseding 0003, and convergence tests for concurrent moves. _Done when:_ two
browsers moving the same folder at the same time converge with no cycle and no lost move, the columns
agree with the documents, and nothing in the sidebar behaves differently from today.

**1. `packages/desktop` — the shell in a window.** Electron main + preload, the local origin server
as a pure passthrough proxy, the session in the keychain, first-run server address, the
fetched-and-cached shell with its bundled floor and its contract version, `npm run desktop:dev`
pointing the window at Vite. No offline anything. _Done when:_ the product runs as a Windows
application against the development server — plugins, uploads and sync included — and rebuilding the
server's client bundle updates the running app on the next launch with no reinstall.

**2. The build image.** `infra/docker/Dockerfile.desktop` and `npm run desktop:build`. _Done when:_ a
clean checkout produces an installer `.exe` on a machine with only Docker.

**3. The chrome.** Frameless, `titleBarOverlay`, the reservation in the rightmost top strip, the drag
region on the filler, no menu, accelerators for what the menu did. _Done when:_ the window has no
horizontal band above the tabs, the controls sit at the end of the rightmost strip, dragging a tab
still drags a tab, and dragging the strip still moves the window.

**4. The local store.** Encrypted SQLite, the schema for container rows, CRDT snapshots and update
tails, blobs and plugin assets; the policy setting and its three values; backfill and LRU eviction;
the offline read path in the local origin; offline app start. Read-only offline. _Done when:_ pulling
the network cable leaves the tree, the documents and the files readable, and the setting visibly
governs how much of it survives.

**5. Offline editing.** The local peer in the middle — for content documents and for the tree
documents phase 0 built — durable pending updates, reconnect reconciliation, the blob upload queue,
and the "lost access" and "deleted while away" paths. _Done when:_ edits made across a disconnect of
any length converge on reconnect, including with the window closed in between, structure included,
and the amplified-race test for the reconnect path holds.

**6. Offline search.** FTS5 over the local text projections behind the same `/api/search` shape.

**7. The outbox.** The manifest field, the interception, the durable queue, `Idempotency-Key` on the
platform, the outbox UI, and the three deferrable actions. _Done when:_ a mail written and sent with
no network goes out on reconnect, exactly once, and a rejected one is visible and recoverable.

**8. Survival.** Snapshot export, the integrity check, and the restore path into a fresh
installation — including the create route accepting a client-chosen id, which phase 5 needs anyway.
_Done when:_ a full local copy restores into an empty server and the tree, the embeds and the files
are all there, with the ids they had.

**9. macOS.** Traffic lights on the rail, the minimal application menu, the `--mac` build script for a
Mac, and a note in the README about signing.

**10. The Website plugin's real webview** (D10), which has been waiting for a desktop app since the
decision table was written.

Plus, throughout: ADR 0002 (Electron, and why), an ADR superseding 0003, an ADR for the local origin,
an ADR for the middle peer, an ADR for what may be queued. And Playwright's `_electron` fixture for
the desktop e2e suite, which is a second suite and not an extension of the browser one — the existing
one hijacks a running stack and must not learn to hijack a running app too.

## Why Electron and not Tauri

PLAN M11 item 4 guesses "Tauri fits the CSP/webview model better". Having read the tree, I do not
think it does, and the ADR should say so:

- **The webview is the product.** Tauri uses the system webview — WebView2 on Windows, WKWebView on
  macOS — so the shell would run on two engines with different CSS, different `ScrollArea` behaviour,
  different shadow-DOM quirks and different WASM performance, and the e2e suite runs on neither.
  Electron ships one Chromium, which is the engine the product is already tested in.
- **The plugin isolation claim is a Chromium claim.** D4 rests on a specific CSP implementation, on
  constructed stylesheets in shadow roots, and on `'wasm-unsafe-eval'`. Two engines mean two
  behaviours to verify and one of them cannot be tested in CI that does not exist.
- **The local peer needs Node.** The middle peer runs `loro-crdt` (the Node build), SQLite and the
  proxy. In Electron that is the main process. In Tauri it would be Rust — where `loro` is in fact
  native, which is the one real argument for Tauri, at the cost of writing the sync engine a second
  time in a second language rather than reusing `CrdtService`'s design.
- **The Website plugin's webview** (D10) is a `<webview>`/`BrowserView` in Electron and a second
  window in Tauri.

The cost is honest: ~150 MB per install and more memory. For an internal instance on desktop machines
that is the cheaper side of the trade.

## Decisions taken

Asked and answered on 2026-08-19, before any of this was built:

1. **The tree CRDT comes first.** ADR 0003 is closed before the offline work rather than after, so
   the desktop app never ships a sidebar that is read-only whenever the network is. Phase 0.
2. **The local copy is encrypted at rest**, with the key in the OS keychain via Electron's
   `safeStorage`. D3 lets the server read your data; it does not let a stolen laptop.
3. **No auto-update of the native app** — but as much as possible is served from the server and
   cached, so it updates itself the way plugins already do. Only Chromium, the sync engine and the
   local store's schema need a new installer. See "The shell updates itself".
