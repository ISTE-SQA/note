# 0138 — Container operations travel as frames on the socket, and an error frame means nothing ran

- **Status:** accepted
- **Date:** 2026-09-07
- **Revised:** 2026-11-19
- **Related:** [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0002](0002-the-desktop-app-is-electron-around-a-local-origin.md), [0216](0216-what-the-wire-carries-is-compressed-and-sent-once.md), [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)

## Context

Everything the server says already arrives on one multiplexed socket: container rows (ADR 0103),
documents, presence, notifications, the assistant's turns, and the "ask again" signals for the launch
reads (ADR 0135). What a person does to a container went the other way, as a `fetch` — except four
writes, which this record first moved onto the socket on 2026-09-07. A browser therefore still held
two transports for one conversation, with two credentials in play, two answers to "is there a
server", and two rate-limit buckets for one account.

Measured on the development stack on 2026-11-19, a browser session (sign in, three reloads, open a
folder, a RocketChat server and a mail account) still made **57 container requests over HTTP**. The
question asked was whether container work could go over the socket "exclusively, as much as
feasible". There is only one deployment, so no older client or server has to keep working.

## Options

- **Carry any method and path, dispatched with `fastify.inject`.** Built first and withdrawn. It
  could not drift from the routes, but it made every route on the instance reachable over a second
  transport, and it kept needing HTTP patched in. `inject` reports loopback, so the rate limiter had to
  be handed the socket's address by hand or one account got two budgets. Request ids, audit lines and
  tracing were the same problem, waiting.
- **Move everything to the socket**, sign-in and files included. Refused. Sign-in sets and rotates an
  httpOnly cookie, which only HTTP can do. A file is read by URL (`<img>`, `<video>` with ranges, a
  download) and leans on the HTTP cache. Plugin services, the render service and CI are not browsers
  and have no socket. Administration and settings are rare enough that moving them buys nothing.
- **Keep reads on HTTP, writes on the socket** (this record until 2026-11-19). Leaves the busiest
  half of the traffic on the other transport.

## Decision

### 1. The socket carries every container operation, and HTTP carries the rest

`socketOps` in `@note/protocol` (`ws.ts`) is the list: **18 reads and 14 writes**, named exactly as
the route catalogue names them (`routes.ts`).

- **Reads:** `container`, `containerBatch`, `containerBlobs`, `containerCanEmbed`,
  `containerChildren`, `containerContent`, `containerContents`, `containerRoots`,
  `containerSecretsStatus`, `containerShares`, `containerSharing`, `containerTrash`.
- **The desktop copy's walk** (ADR 0103): `containerFirstCopy`, `containerChanges`,
  `containerChildrenBatch`, `containerTexts`, `containerBlobsBatch`, `containerCrdtBatch`.
- **Writes:** `containerAclLeave`, `containerAclSet`, `containerCopyCreate`, `containerCreate`,
  `containerDelete`, `containerExportCreate`, `containerMirrorCreate`, `containerMoveCreate`,
  `containerPurgeCreate`, `containerRestoreCreate`, `containerSearchCreate`, `containerTrashEmpty`,
  `containerUpdate`, `pluginRpcCreate`.

A `GET` route is a read; everything else is a write. **What stays on HTTP, on purpose:** sign-in and
sessions, files' bytes and uploads, plugin assets, desktop updates, exports' results, administration
and settings, search, the view groups, notifications, chats, and every call made by a plugin service,
the render service or a script. Adding an operation is a deliberate act: an entry in the server's
registry and in the list.

### 2. One handler, two transports

`packages/server/src/http/operations.ts` holds each operation **once**: its params, query and body
schemas (the route's own objects), its response schemas by status, and a `run` that calls the service.
The HTTP routes for these 32 are registered from that table (`registerOperationRoutes`), and the socket
dispatcher (`ws/requests.ts`) calls the same `run`. Neither transport can accept what the other refuses.

- **The ACL is in the services, never in `run`.** A handler there that checked nothing would be
  checked by nothing on either transport (CLAUDE.md §4.2).
- **A successful answer is encoded through the route's response schema on both.**
  `fastify-type-provider-zod` encodes for HTTP and `ws/requests.ts` encodes for the socket, so the
  socket's JSON is the HTTP route's JSON byte for byte. The integration test compares them, entity tag
  included.
- `packages/server/test/routes.integration.test.ts` still checks the registrations against the
  catalogue, guard for guard.

### 3. An `error` frame means nothing ran; a `response` means it ran

The frame is `request { id, op, params?, query?, body?, ifNoneMatch?, idempotencyKey? }`. `params`
and `query` are strings, exactly as a URL carries them, so the route's schema coerces them identically.

- Every check happens before `run`: budget, credential expiry, the render scope, and validation.
  `run` is the only thing that touches state.
- So a call answered by an `error` may be made again. A **read** whose socket died under it is sent
  again on the next one, up to three times. A **write** whose socket died with the frame sent is
  reported as "Cannot reach the server" and never made again: it may have committed.
- `cancel` is cooperative. The answer is dropped and an operation that ran stays run — exactly what
  happens to a handler behind an abandoned `fetch`.

### 4. What is the transport's own

- **A budget per account, not per connection,** with HTTP's sizes and split: reads spend
  `API_READ_RATE_LIMIT`, everything else `API_RATE_LIMIT`. It is kept per instance, so at more than one
  replica an account whose tabs land on two instances can spend twice — the same bound HTTP has with a
  local store. **Every `response` says what is left** (`rate`: limit, remaining, seconds to reset), and
  so does a `rate_limited` refusal: the socket's `x-ratelimit-*` headers, which the walk paces by.
- **Entity tags (ADR 0216).** A read's answer carries the same weak tag HTTP would give it, and
  `ifNoneMatch` naming it is answered `304` with no body. The browser keeps the last 100 read answers
  per tab (`api.ts`, `answers`) because its HTTP cache does nothing for a socket.
- **Pieces, and one window per socket.** An answer over 64 KiB of JSON goes as `responsePart` frames
  and a closing `response`. Every answer frame over 8 KiB, whole or piece, counts against **one window
  of 256 KiB per socket**, released by the peer's pong to a ping carrying random bytes
  (`ws/pacing.ts`). So no more than that can sit ahead of a keystroke's update however many answers
  are open — the bound ADR 0103 found for the container push. It was four pieces per answer until the
  walk moved here, which bounded one answer and not the dozen the walk keeps in flight. An answer of
  8 KiB or less is what a person is waiting for and goes at once.
- **A read may ride behind the hello.** The server holds a frame that arrives while the hello is still
  being verified, rather than refusing it. The browser sends its first reads in the same flight as its
  hello, so the tree's listing is not a round trip behind the welcome. Writes wait for `welcome`:
  if the hello were refused, it would be unclear whether a write behind it ran.
- **The render token (ADR 0006).** A scoped socket may _read_, and only operations whose every id —
  in params or query — is its container. HTTP's rule (`enforceScope`) is applied to a frame's ids. The
  export page reads its container this way; `containersSince` and `blobFetch` stay refused outright.
- **A log line per operation** (`socket request completed`, with op, status and time), so a socket
  call appears where an HTTP one did.

### 5. The browser

Every container method in `lib/api.ts` goes through `operate`, which uses the socket. There is no
fallback to `fetch`. A call made before the socket is up is held until it is: up to ten seconds, and
less if the connection already looks offline. A refusal becomes the same `ApiRequestError` the HTTP
call produced. An expired credential (`unauthorized`) is refreshed once and the call asked again.

### 6. The desktop and Android app

A window still asks the app's `LocalOrigin` over HTTP on loopback. That leg never touches the network,
and the offline machinery is built on it: the copy's answers, the outbox, and `store/offline.ts`'s
exhaustive per-route decisions (ADR 0042, 0107). **What changes is the leg behind it.**

- When the origin has to ask the server for a catalogued operation — in `forward`, in `forwardJson`
  (structural writes and plugin calls) — it sends a frame on the gateway's own upstream socket
  (`sync/upstream-calls.ts`, `SyncGateway.request`). It no longer makes a `fetch`.
- So does the courier replaying the outbox, with the item's key as `idempotencyKey`.
- So does the **copy's walk** (`backfill.ts`) and everything else that reads through the origin's
  `warm` and `peek`: the launch reads, the permission refresh. The answer comes back as the
  `Response` a fetch gives, with `etag` and `x-ratelimit-*` from the frame's `rate`, so the walk's
  pacing, its `304`s and its size ceiling are unchanged. Each arriving piece resets the walk's
  silence deadline, as a streaming body did. Files' bytes and plugin code are still fetched.
- A call for an account other than the socket's, or one the socket does not carry, is fetched as before.
- **Only a welcomed socket carries a call.** While it is down, dialling, or refused, the call is
  fetched as before — a socket that is not up is not the same as no network, and a fetch that comes
  back tells the gateway to dial at once. Only a socket held down on purpose (the Android app away on
  a metered connection, ADR 0211) fails the call at once, so the origin's offline path answers it.

The window keeps `socket` absent in `lib/api.ts` (`state/auth.ts`), because its HTTP ends in this
process, and the gateway still refuses a window's `request` frame.

### What a frame may cost

A text frame is measured before it is parsed (`ws/frame-guard.ts`). Before a hello it may be 16 KiB, and
anything that is not a valid message closes the socket; after it, 1 MiB, HTTP's body limit, with
`too_large` naming the request. More than eight unusable frames a minute close a signed-in socket. `ws`'s
`maxPayload` stays 8 MiB for binary updates; it cannot be set per connection (security review 2026-12-14, H1).

A render token is held to HTTP's rule: reads only, and the operation's parameters must name the scoped
container; a cursor in the query never counts as naming it (M6). A call holds its in-flight slot until its
answer is sent, and a socket with 16 Mi characters waiting answers `busy` (M7). A presence state is at most
64 KiB serialised, and a socket may send 40 a second and 512 KiB a second; more is dropped.

## Consequences

- **Container operations no longer cross the network as HTTP.** Measured on the development stack
  on 2026-11-19, with the same probe (`.measure/ws-baseline.mjs`):

  | Browser session: sign in, 3 reloads, 3 opens | before | after |
  | -------------------------------------------- | ------ | ----- |
  | container requests over HTTP                 | 57     | 0     |
  | HTTP requests in a reload                    | ~21    | ~13   |

  On the desktop core, `packages/desktop/test/upstream-calls.test.ts` shows a window's writes, its reads
  the copy cannot answer, the outbox's replay and the walk's reads all arriving as frames, the walk
  hearing its budget. A different account's call, and a file's call, arrive over HTTP.

- **Start-up is unchanged within this machine's noise.** Reload to first tree row, with 100 ms added to
  every HTTP request and every socket round trip, as an A/B pair on one stack: 1043–1778 ms before and
  1065–1842 ms after. The listing that used to follow the refresh now follows the socket's welcome,
  which the browser opens at the same moment. Riding behind the hello is what keeps that from costing
  a round trip.
- **A tab now needs its socket to read containers.** Before, a refused or dropped socket cost only the
  live updates; now it also holds the sidebar for up to ten seconds, and then shows "Cannot reach the
  server". The account's socket cap (32, `ws/gateway.ts`) is therefore something a person can meet.
- **Reloads re-read bodies the browser's HTTP cache used to answer with a `304`.** The tab's tag
  cache lives in memory. A reload's container reads came to about 4.4 KB over the compressed socket on
  the development account.
- **The walk is paced by acknowledgement now, not by a connection of its own.** One window per socket
  is 256 KiB per round trip, which on a 100 ms link is about 2.5 MB/s for a first copy — slower than a
  TCP connection could go, and a background copy is the thing that should give way.
- **Not built:**
  - Snapshots still travel as base64 inside JSON, a third larger than the bytes; the socket's binary
    frames could carry them as they are.
  - `sync/restore.ts` stays on HTTP: it seeds a different, new server.
  - The per-account budget is per instance.
  - Cancellation does not stop work already started.
- **Found once, not reproduced:** in one of ten probe runs, opening the mail account did not show the
  tree within 60 s. Nine further runs and the server log showed no stuck or failed operation. The probe
  now prints the unanswered calls and a screenshot if it happens again.

## History

- 2026-09-07 — Four container writes (`containerCreate`, `containerUpdate`, `containerMove`,
  `containerDelete`) travel as frames, with `fetch` behind them in a browser.
- 2026-11-19 — Every container operation a person makes travels as a frame, reads included, with no
  `fetch` behind it in a browser; one handler per operation for both transports; entity tags, pieces
  and a render scope on the socket; the desktop and Android core send the origin's and the outbox's
  container calls on the app's socket. Was "Four container writes travel as frames on the socket, and
  an error frame means nothing ran".
- 2026-11-19 — The desktop copy's walk reads on the socket too: six batched reads join the list, one
  answer window per socket replaces one per answer, and answers carry the account's `rate`.
- 2026-11-24 — The desktop and Android core fetch a container call while the socket is not welcomed,
  instead of failing it. Back from the background the Android app's socket was down or refused while
  HTTP worked, and a tapped notification's container, not yet in the copy, was "no longer available".
- 2026-12-15 — Text frames measured before parsing, render scope as on HTTP, answers and presence bounded (security review 2026-12-14).
