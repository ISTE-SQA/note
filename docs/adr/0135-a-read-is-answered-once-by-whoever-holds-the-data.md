# 0135 — A read is answered once, by whoever holds the data, and every change is pushed

- **Status:** accepted
- **Date:** 2026-09-07
- **Revised:** 2026-09-26
- **Absorbs:** 0141, 0142, 0170, 0172, 0173, 0219, 0220
- **Related:** [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)

## Context

Two clients read containers. A browser tab has a server and nothing else. A desktop or Android app
has a copy on disk ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)) that the push keeps level ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)). The question this
record settles is who answers a read, and how many times it is asked.

It took several turns to arrive here. The copy was first a map from URL to answer, which could not
answer the same level asked in a different order or page size, and a batch read was a permanent 503.
Then the browser was made to hold every row the account could read, which cost 11 MB and 31 MB of heap
per tab on a 21,847-container account to draw a sidebar of seven folders. Then a connected desktop
window drew from its copy first and asked the server the same question behind it: opening a RocketChat
server and a room was 12 distinct reads and 25 requests. It was asked why: "there should just be the
regular requests which do offline stuff when it is there, and then … the server would push this
automatically".

The second read existed because the copy could not prove it was current, and it could not because the
push did not cover everything a view shows: a document's content reached only sockets subscribed to
it, and the desktop gateway told windows about a change before its copy had applied it.

## Options

- **The browser holds a complete copy** (built 2026-09-08, reverted 2026-09-15). Every page load pays
  for the whole account, proportional to nothing on screen, twice for two tabs; a listing waits for the
  whole copy; and persisting it would put the workspace's titles on disk unencrypted.
- **Copy first, then the server again** (2026-09-15 to 09-26). Early, but every read twice, a 30-second
  loop guard to stop a view's re-read from re-reading the copy, and no byte saved.
- **Ship the embed graph with the copy so the client prefetches embeds.** Saved one wave (~85 ms); its
  reader went with the complete browser copy. `references` stays on the wire, always empty, because
  installed apps validate frames with a schema that requires it.

## Decision

**One read per question, answered by whoever holds the data; every change pushed; a view re-reads
only when a push touches what it shows.** In a browser, whoever holds the data is the server. In the
desktop and Android app it is the copy when it can answer in full, and the server otherwise.

### 1. The copy answers container reads as a query

Container reads are answered from the copy's `container` table (`store/model.ts`), classified `model`
in `store/offline.ts`, tried before the response cache. `ContainerModel.children` is the server's own
query: the same displayed-title `CASE` that reads a link's title through its target, the same
`ilike … escape`, the same keyset on `(sorted value, id)`, the same `limit + 1`. A level copied once
answers any paging, ordering and filtering of itself.

- **Nothing here decides.** No local ACL; `permission` is read off the row; an id not held is absent.
- **Only `complete` rows are served.** Search hits, embed cards and plugin payloads leave partial
  sightings in the table; serving one would invent a permission and a place among siblings.
- **A listing is served only for a `listed` parent** — one whose last page arrived with a null
  `nextCursor` and no filter. Half a level with a null cursor reads as a folder somebody emptied.
- **An empty batch is not an answer**; a partial one is.
- **The model declines** a cursor that is not a child of the level (the server answers 400) and
  `includeDeleted=true` (the copy keeps no trash). **Roots** put the home first — the oldest
  top-level directory the account owns — then the rest by sort key. **`hasChildren`** comes from the
  held children when a level is listed, and from the server's column otherwise.
- **The collation is load-bearing.** PGlite comes up in `C`; the platform is ICU `en_US`. `unicode`
  and `und-x-icu` reproduce the platform's order (PGlite's `en_US` does not — it behaves like `C`).
  It lives inside the sort expression, because the `order by` and the keyset must agree or the listing
  skips and repeats at every page edge. It is also right for German: ICU root gives DIN 5007-1.
- **Natural numeric ordering is deliberately not adopted.** PGlite accepts `-u-kn-true` and silently
  ignores it; taking it server-side alone would reopen the divergence. Both move or neither.
- An offline answer flushes the projection's pending writes first; a whole answer while connected
  does not, because the rows that keep the copy level are written as they arrive.

### 2. The copy answers whole reads while connected

`origin.ts`: roots (only if they include this account's own root), a container, a listed level, a
batch holding **every** id, and the content of **every** document asked about are answered from the
copy with **no second read and no network**. What the copy cannot answer whole goes to the server and
is written down on the way back.

- **Only this copy's own session is answered** (`carriesThisSession`): a bearer naming the signed-in
  account and not yet expired, or the token this app invented offline. Anything else is the server's,
  so a revoked or foreign credential still meets its 401.
- **A whole answer is marked `x-note-offline` exactly when the origin believes the server is
  unreachable**, because the shell reads every response as a report on that.
- **An answer given while the sync socket is down sends one probe behind it**, at most every five
  seconds (`keepTheCopyLevel`). Reads reaching the server used to be what cut the socket's reconnect
  backoff short, and the copy answers those reads now.
- A shell that still sends `x-note-copy-first` is answered the old way — early, marked
  `x-note-from-copy`, so it asks again — so an old shell in a new app keeps working.

### 3. The launch reads are reads like the others

The plugin registry, the container types, the saved workspaces and the shares — `launchReads` in
`@note/protocol`, because the shell, the copy and the gateway must agree on the paths to the byte —
are answered whole from what the copy stored under the exact path. A path with a query is a different
question and goes to the server.

- **The server says what nothing else said**: `notify/readChanged { read }`, to one person through
  `NotifyHub`, across instances on the bus, for a saved-workspace write and for this person's plugin
  settings. Coalesced per person and read, 1 s trailing, because a workspace is written on a debounce
  while a splitter is dragged. `pluginChanged` speaks for the registry and container types;
  `aclChanged` for the shares.
- **On every welcome the gateway asks all four as "has this changed?"** — four `304`s on an ordinary
  connection ([0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md)) — and tells the windows of any that moved. Nothing else would reveal a
  change made while this machine was away.
- **The shell asks each once**, and again on the push or on a _re_connect of its own socket — a
  browser tab's is the one that drops. A first connection does not re-ask what the window asked a
  second earlier.
- **The early session does not queue.** The window's first refresh, answered from the remembered
  session, is answered ahead of the one-refresh-at-a-time queue; it presents no cookie and rotates
  nothing, so only the real refresh behind it waits there ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)).
- The plugins' code is not a launch read and is already fetched once ([0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)): a warm launch
  fetches no plugin files. A measurement taken while plugins are rebuilding, or before the first copy
  finished, shows hundreds and is not a fault.

### 4. The server announces every change a view can show

- **Rows** are pushed live, the row before the nudge ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md) §7–8).
- **A settled content document is announced** (`ContainerPush.announceDocument`): 400 ms after its
  last update, once per burst, on the instance that accepted it, each reader who may see the container
  is sent a live frame with their row and `documents: [{ containerId, kind: "content" }]`. Another
  instance's settle crosses the bus. A service's write and somebody typing are the same event.
- **A catch-up the settle window cut short is finished** (`followUpOnTheTail`): once the window has
  passed, the connection is caught up again from where it stopped. Without it, a folder made just
  before the app connected was missing from a level the copy now answered whole. It repeats, at most
  ten windows, until the connection's watermark reaches the newest number drawn when it asked, since
  a writer held open keeps the feed below it ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md) §3).
- **Notification mutes and a file's safety flag reach a person's other windows**:
  `notify/notificationMutesChanged` (the whole set, coalesced 1 s) and `notify/blobSafetyChanged` (to
  the person who changed it). The shell adopts the mutes and re-emits `blob.safetyChanged` to plugins.
  Everybody else who may read a container holding the file through a verified reference is told
  too: each instance asks the ACL guard (`AclService.filterReadable`, via `BlobService.readersAmong`)
  about the people connected to it, over at most the file's 500 newest homes; a reader reached only
  through an older home sees the flag on their next read.

### 5. A window hears of a change only once the copy has it

The desktop gateway (`sync/gateway.ts`) forwards pushed batches and `containerChanged` nudges only
after the batch ahead of them is applied. It does not forward a frame's `documents`; it announces them
itself, batched 150 ms, when this machine's copy of a content document changes — from upstream, a
walk's snapshot, or another window. `pluginChanged`, `aclChanged` and `readChanged` are passed on only
once the launch read they name is refreshed in the copy, outside the batch chain so rows behind do not
wait for the round trip. A window's own `containersSince` is dropped, not forwarded: this process asks
for the copy once per connection.

### 6. The shell asks once, and loads on demand

- **The tree loads on demand** (`state/containers.ts`): the roots and the level under the account's own
  root on mount; every other level when opened, 500 at a time, the next page as it scrolls.
- **A lookup that may find nothing goes through the batch route**, so "not yours" is an absence rather
  than a 404 in the console. The start page asks for its shortlist in one batch.
- **A plugin's `children` and the pane's listing are the server's page, filter, order and cursor.**
- **A pushed row is kept** when the window holds it, its level is open, or something on screen is
  waiting for that id (an embed drawn before its row arrived); otherwise ignored, and a known parent
  grows a chevron. An `unreadable` id is forgotten with its descendants.
- **A reconnect relists only open levels**; a collapsed one is marked stale. Held rows with no listing
  behind them are re-asked in one batch. The first `open` of a socket is not a reconnect.
- **A browser tab catches up after its socket drops** (2026-12-14). `welcome` and each `pong` carry
  `position`, the feed's settled position (`ChangeFeed.now()`, cached 5 s server-wide). After a
  reconnect the tab sends `containersSince` from the last position its previous socket heard. The
  answer is a catch-up like the desktop's: applied by `applyPushed`, and turned into `onChanged` for
  the plugins by `catchUpNudges` and `contentNudges`. Before this, relisting the open levels kept the
  sidebar right and told no plugin anything. A mail read on the phone while a laptop slept stayed bold
  in the open folder, and an open chat room had a hole where the gap's messages should be. The tab
  never sends one on its first connection. The desktop app's process sends no `position`, and drops a
  window's `containersSince`, so its windows are unchanged.
- **A plugin service catches up too** (2026-12-14). `serviceWelcome` and a service's `pong` carry
  `position`. The SDK (`plugin-sdk-server/src/catch-up.ts`) sends `serviceCatchUp {since, ageMs}` on
  its next socket, from the last position it heard; after a `resync` (4005) close, from the newest one
  heard before the gap began. The gateway answers once per socket with `serviceChanges`
  (`ws/service-catch-up.ts`): one `containerChanged` per row of the service's types (or a child type
  both manifests name) changed past `since`, oldest first, at most 2,000. The kind is read off the
  row: `deleted` in the trash, `created` when younger than `ageMs` plus the settle window, `updated`
  otherwise. They reach the handlers marked `replayed`, one at a time; delivery is at least once. A
  container destroyed outright is not replayed, as it is never pushed to a service live. A bus gap
  therefore closes service sockets with `resync` as well. Before this, mail's Drafts index and the
  upstream drafts mailbox, kept by events alone, missed every draft made or discarded in a gap.
- **The same question at the same moment is one request** (`lib/shared-read.ts`); nothing is kept once
  answered. `refreshLevel`, `refreshRoots`, `refreshRows`, `lib/copy-first.ts` and the plugin API's
  `onUpdate` are gone; a plugin passing `onUpdate` is answered once.
- **Content changes reach plugins as `onChanged` with `change: "content"`** (`contentNudges`). Views
  that draw text re-read then; views drawn from rows ignore it. RocketChat's settle-window polling is
  gone; a timer is left only for a read that failed.
- **A loading indicator appears only after 200 ms** (`lib/slow.ts`), so a listing the desktop answers
  from its copy draws nothing in between.

### Only this copy's own session reads it

An offline token counts only if this process minted it under its current key and a refresh cookie is
held ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)); anything else offline-shaped is a 401 and never forwarded. A shell from before this
record that asks copy-first is answered container reads only on its own session too; its stored launch
reads are answered before it holds any token, as before (security review 2026-12-14, M11).

## Consequences

- A page load costs the roots and one listing, whatever the size of the account.
- **A warm desktop launch asks the server nothing it needs to draw the window.** What is left is the
  health probe, the real session behind the early one ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)), the agent's model list, a
  chat-rail search and RocketChat's `rpc` calls. A connected window opens what its copy holds with no
  network round trip; the server sees each read at most once.
- **Correctness rests on the push.** A write the platform does not announce is a view that stays
  behind until something else moves it. A container destroyed outright (a link, a section, a purge)
  is announced too, to readers of its parent: the nudge, and a live frame naming it in `removed`
  (2026-12-14). Its own ACL walk finds no row, so before this it reached nobody. **A new kind of write must announce itself** — a row change, a
  settled document, or `readChanged` for a launch read.
- The copy is as fresh as its catch-up; between a launch and the catch-up a window can show what the
  copy held, and the catch-up's changes then arrive as changes.
- One frame per settled document to every reader who may see it; one extra `GET` per burst of
  workspace writes for the window that made them.
- **Not built:** deleting a saved workspace is seen elsewhere only at the next launch — `adopt` only
  adds and updates, because a window's unsaved workspaces share the map.
- **Not built:** `containerText` is not answered whole; it is the server's composition, stale offline
  ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)).
- An installed app keeps its old origin until a desktop release ([0101](0101-installers-and-updates-come-from-the-instance.md)): a new shell on an old
  main process asks once without the header and is answered by the server — correct, not early.

## History

- 2026-09-07 — Container reads leave the response cache and are answered as queries over the copy's rows; `model` added to the route classes.
- 2026-09-08 — The browser holds a complete copy and reads become lookups over it (was ADR 0141).
- 2026-09-08 — Embed edges ride the copy; plugins declare `prefetch` in the manifest (was ADR 0142).
- 2026-09-15 — The shell loads the tree on demand again; the embed edges and `prefetch` are removed (was ADR 0170).
- 2026-09-15 — A connected desktop window draws the tree from its copy first, then from the server (was ADR 0172).
- 2026-09-16 — Plugin views may be drawn twice through `onUpdate` (was ADR 0173).
- 2026-09-26 — A read is answered once; settled documents are announced; the gateway forwards after applying; `onUpdate` removed (was ADR 0219).
- 2026-09-26 — The launch reads are answered once and kept level by `readChanged`; the early session does not queue (was ADR 0220).
- 2026-09-29 — A blob's source is answered from the kept server answer while connected, while the copy still holds the container it names; kept `null`s are let go of when a share appears.
- 2026-12-14 — A browser tab catches up after a dropped socket from the `position` its `welcome`/`pong` named; destroyed containers are announced to readers of their parent.
- 2026-12-14 — A browser tab re-asks the rows held beneath a container on `aclChanged` or `moved`, through the batch route; a `resync` close (4005) rewinds the tab's resume position to before the gap and reconnects at once.
- 2026-12-14 — Plugin services catch up after a reconnect or a bus gap (`serviceCatchUp`/`serviceChanges`), and get `resync` closes too. Mutes and blob safety reach a person's other windows. The tail follow-up repeats until it reaches where the feed stood.
- 2026-12-14 — A blob's safety change reaches every connected reader of a container holding it (bus topic `notify.blobSafetyReaders`), not only the person who made it.
- 2026-12-15 — Offline tokens are verified, and copy-first container reads need the copy's session (security review 2026-12-14, M11).
