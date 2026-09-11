# Security review — what changed since the audit, 2026-09-11

A review of the 132 commits between the last fix the 7 September audit took (`f264dd41`,
`security-audit-2026-09-07.md`) and `f1d016d7` — the server and protocol, the desktop app and its
packaging, and the browser shell with every first-party plugin. The 8 September protocol review
(`security-review-2026-09-08-protocol.md`) sits inside this range; its H1 and M1–M3 were checked as
closed and are not restated. Every finding below was traced through the code path named, and each
one is marked with whether that trace confirmed it or left it plausible. Nothing rests on a comment
alone.

**Headline.** No high. One medium: nothing capped how many sockets one account could hold open, and
every budget on that transport is per socket. Eight lows, of which five are fixed below and three
are recorded as decisions with the reason. The frames added since the last review — `request`,
`containersSince`, `blobFetch`, `reauth` — check the caller's identity and ACL the way their HTTP
equivalents do, and a render token is refused by all of them. The batched routes did not drop a
per-item guard. Nothing renders untrusted HTML, writes a credential to storage, or builds a URL,
query or regex from user content. The desktop's key at rest, its IPC surface, its setup page and its
CSP on replayed bytes are sound. One dependency advisory, fixed.

## What was fixed, the same day

| Fixed                                                    | Left open, and why                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| M1 — a per-account socket cap                            | L2 — embed edges against the cached readable set: a 5-minute window |
| L1 — the batch text route answered a service with a 500  | L3 — a share toggle evicts every in-flight copy's set: bounded      |
| L4 — a snapshot could name a file outside itself         | L6 — a revoked subtree stays in the browser's copy until reload     |
| L5 — the dev server served any `.wasm` on the disk       | L9 — SQLite free pages keep the previous instance's ciphertext      |
| L7 — a malformed id on the offline routes answered `502` |                                                                     |
| L8 — a build baked in a plaintext origin the app refuses |                                                                     |
| D1 — `js-yaml` 4.3.1 under `electron-updater`            |                                                                     |

## Medium

### M1. Every socket budget is per connection, and nothing bounded the connections — CONFIRMED, fixed

`packages/server/src/ws/gateway.ts`, `ws/requests.ts:44`, `ws/containers.ts:85`, `ws/blobs.ts:88`.

The write window (600 a minute), the one catch-up in flight, the eight queued fetch frames — all
per `Connection`. `ConnectionRegistry` counted sockets per user and refused none. The upgrade is a
GET with no bearer, so `@fastify/rate-limit` keyed it `ip:read` at 30,000 a minute (`http/app.ts`).

**Scenario.** A member opens 200 sockets with one access token and sends `containersSince
{since: 0}` on each: 200 concurrent `readableIds` descents, 200 blob streams, and 200 × 600 writes
a minute against one Postgres pool — where HTTP bounds the same credential to 600. `requests.ts`
documents a factor of two between the two transports; the real factor was the socket count.

**Fix.** The hello branch refuses the thirty-third socket for an account with a new close code,
`4004 tooManyConnections`, and both clients already reconnect with backoff on any close. Per
account rather than per address on purpose: `config.ts` says why an address-keyed limit is one
forged header from unlimited and one proxy from shared. Scoped render tokens count under the
account that issued them. `socket-requests.integration.test.ts` opens thirty-two, sees the next
refused, the first still answering, and a closed one making room. The budgets stay per connection;
they are now bounded at ×32, which is the statement the cap makes.

## Low

### L1. `GET /api/containers/texts` crashed for a service token — CONFIRMED, fixed

`packages/server/src/containers/routes.ts`. The batch read `request.principal!.userId` for every
caller; `requireUserOrService` sets only `request.service` for a service, so the handler threw and
Fastify answered `internal`. Nothing ran, so nothing was exposed; the route was catalogued
`userOrService` and was not. It now does what the single route does: `requireService` per id and
`projectForOwnService`, with a refused id left out of the answer rather than failing the batch.
`accounts.integration.test.ts` asks for the service's own message and the user's root together
and gets the message alone.

### L2. Embed edges are filtered against the copy's cached readable set, not the page's verdict — CONFIRMED, open

`packages/server/src/containers/changes.ts` `firstCopy` → `referencesAmong(visible, readable)`.
The rows on a page are filtered by `resolveMany`; the `{source, target, placement}` edges are
filtered against `readable`, the set held for up to five minutes, which `aclChanged` evicts and a
`moved` deliberately does not. Move a document out of a shared folder mid-copy and the grantee's
next page drops its row and still names it as an embed target: an existence-and-placement
disclosure of an id, for the rest of the window. **Left open** because the fix is a `resolveMany`
on every page's unknown targets, which is the descent the cached set exists to avoid, for a
disclosure of an id and a slot. Recorded so it stays a decision.

### L3. Any owner can evict every in-flight first copy's readable set — CONFIRMED, open

`packages/server/src/ws/containers.ts:180` → `feed.forgetCopySets()` clears all sets on every
`aclChanged`, local or from the bus. A share toggle costs one write of the ordinary budget, so ten
a second re-descends every large account's copy per page. Bounded amplification, not exhaustion,
and the honest fix — evict only the subjects the change names — needs the grant rows at revoke
time. **Left open**; the write budget bounds it.

### L4. A snapshot could name a file outside itself, and a restore read and uploaded it — CONFIRMED, fixed

`packages/desktop/src/store/snapshot.ts`. `Snapshots.read` joined every `manifest.files` key and
every `blobs.json` row id onto the directory the person chose; `sync/restore.ts` then read the file
and POSTed its bytes to the signed-in server. A snapshot somebody sent you with
`"id": "../../.ssh/id_rsa"` was a read of that file, gated only by the digest the same snapshot
declared — a known-content file leaves, and the manifest loop is an exact-contents oracle. A manifest
entry is now resolved and must sit under the directory; a blob row's id must be a UUID, on the
write side too.

### L5. The dev server's WASM middleware served any `.wasm` on the disk — CONFIRMED, fixed

`packages/client/wasm-source-map.ts`. The handler sat ahead of Vite's static handler and never
asked `server.fs`: `/@fs/` took the path verbatim and the root-relative branch normalised `..`.
Dev only, loopback only, `.wasm` only — and still a hole the handler it shadows does not have. It
now asks `isFileServingAllowed`, requires the root-relative form to resolve under the root, and
stats for a file rather than an existence.

### L6. A revoked grantee's window keeps the revoked subtree until reload — PLAUSIBLE, open

`packages/client/src/state/sharing.ts:218`, `state/containers.ts`. On `aclChanged` the client
refreshes its share list and forgets nothing; since ADR 0141 every read is answered from the copy,
so titles, `config` and level listings of the revoked tree stay navigable in open panes. The server
detaches the subscriptions, so bodies stop, and the feed pushes no `removed` for a revoke because
the person "is no longer named by anything" (`changes.ts:617`). The old store cached too; this is
a widening. **Left open** for now — the right fix is the server's: at the detach in `sync.ts`,
send those connections a `sync/containers` frame with the subtree in `removed`, which is the same
shape a delete already takes. Client-side `forget()` of every id that left `sharedIds` is the
smaller half.

### L7. A malformed id on the offline container routes escaped to the `502` catch-all — PLAUSIBLE, fixed

`packages/desktop/src/origin.ts` `answerFromModel`. The path's fourth segment and the `ids=` list
went to the model unvalidated, which binds them to `uuid` columns; a non-UUID would throw out of a
call sitting outside the `try` that guards the store fallback, into the server's catch — a `502`
with no `x-note-offline` header, which the file's own comment says reads to the shell as the server
having answered. A malformed id is now no id, and the branch falls through like a miss. The word
routes (`roots`, `batch`) put a word in that segment and never read it; the first draft of this fix
short-circuited them, and `offline-model.test.ts` caught it.

### L8. The desktop build baked in whatever `PUBLIC_ORIGIN` was exported, with no scheme rule — CONFIRMED, fixed

`scripts/build-desktop.mjs`, `packages/desktop/scripts/package.mjs`. `--server` defaults to the
environment's `PUBLIC_ORIGIN` — deliberately, the script says why — and was checked only with
`new URL()`. An `http://` origin off loopback was accepted at build and refused by `note:configure`
at first run, so the installer opened on an address it then could not connect to. Both scripts now
apply the rule the app applies, https or loopback, and the build says when it took the address
from the environment rather than the flag.

### L9. Forget and clear delete rows and never free pages — CONFIRMED, decision

`packages/desktop/src/store/store.ts`. SQLite `delete`s, no `vacuum`, and the sealing key survives
a server change. After moving the app to another instance, the previous instance's ciphertext sits
in free pages, decryptable by the retained key. Confidentiality is unchanged while the key is OS
protected; `pragma secure_delete` costs every write, and the copy writes two hundred rows a batch.
Recorded so it stays a decision.

## Dependencies

**D1. `js-yaml` 4.3.1 — fixed.** GHSA-2883-xcg3-v3hh, high, under `electron-updater`, which parses
the update manifest with it. 4.3.2 has been on the registry since 26 August, past the two-day
cooldown, and is what the lock holds now. `npm audit --omit=dev` is clean and `deps:audit` holds.
The 7 September remainders (`lodash-es`, `nanoid` under Excalidraw) still have no fixed release.

## Checked and sound

- **`request` frame.** Scoped principals refused with `replyTo`; service sockets never reach the
  switch; the body is validated by the same `@note/protocol` schema the route declares; dispatch
  is the container service with the user as actor; expiry re-checked per call; `answerFor` maps
  `AppError` as HTTP does and hides everything else behind a generic 500 with a server-side log.
- **`reauth`, `containersSince`, `blobFetch`.** Unchanged since the 8 September fixes; `want` and
  `items` bounded at 64; rows filtered per page by `resolveMany`; bytes through the same
  `openContent` guard as HTTP with its type narrowing and 64 MiB ceiling.
- **The batched routes** (`/texts`, `/children`, `/crdt`, `/blobs`, the snapshot and blob-listing
  batches). `resolveMany` reproduces `resolve` — ownership anywhere on the chain is admin, the
  maximum grant on the chain otherwise, a missing row is absent — and the per-item guard survived
  the batching everywhere but L1. `askedFor` dedupes and caps at 100. The wiki-shared-whole commit
  is a test and a status line; `view` on a site reaching its `Media` subtree is inheritance.
- **SQL.** Every new query on the server and in the desktop model, projection and store binds its
  values; the interpolations are enum-derived or placeholders.
- **Protocol.** No `z.any()` or passthrough; every new client field bounded; `body: z.unknown()`
  is re-validated against the route schema before anything runs.
- **Rendering.** No `v-html`, `innerHTML`, `DOMParser`, `srcdoc`, `:href`/`:src`, `new URL`,
  `window.open`, `postMessage`, `localStorage`, `new RegExp` or `eval` added anywhere in the shell
  or the plugins. The mediawiki pictures are fetched by the service, pinned to the wiki's origin by
  `assertSameOrigin`, and become file containers; the browser never fetches from the wiki.
- **Tokens.** The access token is a private field in memory; a refresh is announced over the open
  socket as `reauth`, which the server verifies and same-account checks. Plugins receive
  `ContainerApi` methods, never a token.
- **Desktop key at rest.** Random 32-byte key wrapped by `safeStorage`, `session.json` at `0o600`,
  refused when the OS keyring is absent; nonces from a refilled pool; checkpoint sealed whole and
  renamed into place; blobs written only on the last piece.
- **Desktop IPC and windows.** `contextIsolation`, `sandbox`, no `nodeIntegration` or `webviewTag`;
  `will-navigate` blocks non-loopback; `setWindowOpenHandler` denies; HTTP and the upgrade both
  need the launch secret; no IPC handler returns the bearer; `system/request` and
  `system/response` cannot cross windows; replayed blob bytes carry `CSP: sandbox` and `nosniff`.
- **Setup page.** Served locally under `default-src 'none'; script-src 'self'; form-action 'none'`;
  the baked URL is attribute-escaped; `note:configure` normalises to an origin, refuses plaintext
  off loopback, and asks natively before changing a configured server.
- **Packaging.** The Dockerfiles add one `COPY` and two non-secret build args; the artefacts stage
  is `scratch`; nothing new is downloaded, run as root, or baked in.
- **Secrets.** No credential, key or token literal in the range; no key material tracked.

## Suggested order of work

1. L6 — the server sends `removed` for a revoked subtree at the detach. It is the one finding a
   person could meet: shared something, took it back, and the other window still lists it.
2. L2 — a `resolveMany` on a page's unknown embed targets, if the disclosure is judged to matter
   more than the descent.
3. The 7 September remainders, unchanged: unsigned desktop builds above all.
