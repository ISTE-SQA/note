# Security review — the socket protocol, 2026-09-08

A review of what changed on the wire since the whole-repo audit of 7 September
(`security-audit-2026-09-07.md`, taken at `10d185b8`). That audit found "WebSocket authorization"
sound, and it was — for a socket that carried subscribes, CRDT updates and presence. Everything
below arrived after it, in the sixty commits between `fcf31242` and `aae8489a`:

- **Containers pushed** over the socket (ADR 0137, `7f572c88`), answered from an ACL-scoped first copy
  (ADR 0136, 0139; `8d0037f5`, `0be26dd5`) and from the change feed, and re-pushed by every instance
  off the bus (`e6db1128`).
- **Writes** over the socket (ADR 0138, `98adb82c`, `d00203a7`): four operations, dispatched to the
  container service.
- **A page of permissions as a climb** rather than a recursive CTE (`0325ee3d`).
- **Files** over the socket (ADR 0140, `6862a255`): listings pushed behind the rows, bytes asked for
  and streamed back as binary frames, and a container's revision bumped when a file is attached.
- The **tree-settle guard** for the collateral of a delete (`6496ccbc`), which was still in the
  working tree while this was being written.

Every finding was traced through the code path named. The two that matter most were also
**reproduced against the running code** by an integration test written for the purpose, run once,
and deleted; what it asserted is quoted where it applies. Nothing in the tree was changed.

**Headline.** One high: a render token — the one credential in the system that is handed to a page
executing plugin code — is narrowed to a single container on HTTP and on `subscribe`, and not on any
of the three frames added since. Through them it reads the whole account, every file in it, and can
rename, move or trash anything the requesting user owns. Three mediums, one of which is the file
push making an older desktop gap reach much further than it used to. The ACL core, the climb, the
blob reachability rule, the bus, and the settle guard are sound.

## What was fixed, the same day

All four were taken, and are marked below where they appear; each has a regression test, and the
reasoning lives beside the code rather than here.

The correction under M1 matters more than the finding did. This review first called it latent for
want of a sharing UI, and there has been one since 4 September — a dialog with a Remove button on
it — so it was the live one all along, and what was out of date was the note it was carried across
from rather than the product.

| Fixed                                                 | Left open, and why                                             |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| H1, the scope guard on the three frames               | M3's per-user socket cap                                       |
| M1, the revoked grant a copy in flight kept answering | L1, with whatever revisits the settle guard                    |
| M2, the policy a copied file is replayed with         | L2, small, and beside the H1 guard when somebody is next there |
| M3, one catch-up and one file stream per connection   | L3 and L4, which are the sharing milestone's                   |

## High

### H1. A render token is not narrowed on `containersSince`, `blobFetch` or `request`

**Fixed 2026-09-08.** `refuseIfScoped` in `ws/gateway.ts`, on all three frames, with the
`container-push.integration.test.ts` case that also proves an export's own `subscribe` still lands.

ADR 0006's render token is an ordinary access token with a `cid` claim
(`packages/server/src/auth/tokens.ts:101-110`). It is minted by the export service and put in the
query string of a page that a headless browser loads (`packages/server/src/exports/service.ts:95-106`),
and that page mounts the container's plugin — so the token sits where any plugin bundle can read it,
inside the one process that runs untrusted code. That is why it is narrowed twice:

- On HTTP, `enforceScope` (`packages/server/src/auth/plugin.ts:180`) refuses anything but `GET`, and
  any `GET` that names a container other than the scoped one.
- On the socket, `SyncHub.subscribe` refuses any container but the scoped one
  (`packages/server/src/ws/sync.ts:211`) and `SyncHub.update` refuses every write
  (`packages/server/src/ws/sync.ts:319`), with a comment that says exactly why: "the one credential in
  the system that executes untrusted plugin code would be the one credential that can edit a document
  with it."

The three frames added since the audit read `connection.principal.userId` and nothing else:

- `case "containersSince"` (`packages/server/src/ws/gateway.ts:402`) →
  `ContainerPush.catchUp` (`packages/server/src/ws/containers.ts:86`) → `ChangeFeed.firstCopy` /
  `since`, scoped to the user. With `blobs: true` it also announces every file listing the user can
  read.
- `case "blobFetch"` (`packages/server/src/ws/gateway.ts:415`) → `BlobPush.serve`
  (`packages/server/src/ws/blobs.ts:135`) → `BlobService.openContent`, which checks the ACL for the
  user and the reference for the pair, and nothing about scope.
- `case "request"` (`packages/server/src/ws/gateway.ts:383`) → `SocketRequests.run`
  (`packages/server/src/ws/requests.ts:95`), which checks the in-flight limit, the rate limit, expiry
  and the body schema, and then calls `ContainerService.create/update/move/remove` as the user.

So the HTTP rule "GET only, one container" and the socket rule "subscribe to one container, never
write" are both bypassed by a socket the export page already opens. The impact is the audit's
"read the requester's entire corpus" scenario, plus writes: a plugin bundle loaded into the render
can create, retitle, re-parent and trash every container the requesting user owns, and read every
file, through a connection it does not even have to open — the shell has one.

**Reproduced.** With a render token scoped to one directory: `GET /api/containers/all` answered 403
and `PATCH /api/containers/<other>` answered 403, as designed; the same token over the socket
received a `containers` batch containing the other directory, and a `containerUpdate` request against
it was answered `{"type":"response","status":200}` with the rename persisted.

**Fix.** One check, in the gateway, before any of the three cases: a connection whose principal has
`scope` gets a `syncError`/`error` frame and nothing else. `containersSince` cannot be meaningfully
scoped (it is the whole readable set by construction), `request` is a write, and `blobFetch` could be
allowed for `containerId === scope.containerId` only — but the export renderer never asks for any of
them, so refusing all three is the change that matches the HTTP allowlist and needs no test of
its own edges. `SyncHub.subscribe` is the model. Add the three cases to the scope test the hub already
has, and re-run the copy after `reauth` swaps in a scoped token (`gateway.ts` detaches subscriptions
on a scope change; it does not stop a `catchUp` that is already streaming).

## Medium

### M1. The first copy's cached readable set outlives a revoked grant, and defaults the row's permission to `view`

**Fixed 2026-09-08.** `firstCopy` filters on the resolved levels rather than defaulting, and
`ContainerPush.announce` drops every held copy set on an `aclChanged`. Two tests in
`changes.integration.test.ts` — the revoked subtree is not sent, and the copy still pages past the
hole that leaves — plus the wiring in `container-push.test.ts`.

`0be26dd5` derives the readable set once per copy and caches it per user for five minutes
(`packages/server/src/containers/changes.ts:110`, `readableSet` at `:465`). Every later page reads
its ids from that cache (`:473`), selects the rows by id, and resolves the reader's level per page
with `resolveMany`. The level lookup is then applied as

```ts
toDto(rowToContainer(row), levels.get(row.id) ?? "view", ...)   // changes.ts:439
```

A row that `resolveMany` no longer returns — because the grant that put it in the set was revoked
after page one — is not filtered out. It is sent, with `permission: "view"` invented for it. The
container's title, config, type, parent and timestamps go to a reader who no longer has any
permission on it, for the rest of the copy or up to five minutes, whichever is shorter. The same
method answers `GET /api/containers/all` (`packages/server/src/containers/routes.ts:143`), so the
HTTP walk is affected identically.

**Reproduced.** Share a folder to a second account, read page one at `limit=1`, delete the grant,
confirm `ContainerService.get` now refuses the second account, page on: the shared folder and its
child both arrive, both with `permission: "view"`.

**This is live, and this review said otherwise the first time.** It was written as "latent until a
sharing UI ships", carried across from a note made on 2 September that was true then and had stopped
being true by 4 September: `9bb8d39e` and `a4ec38b1` shipped `ShareDialog.vue`, it is mounted in
`ShellView.vue`, and it has a per-person Remove button (`share-remove-<id>`) whose Save is
`PUT /api/containers/:id/acl` with that person left out. Revoking is two clicks, `e2e/sharing.spec.ts`
drives them, and the finding is therefore what somebody sees today: the dialog says the share is
gone, and a copy already in flight keeps sending that person rows for the rest of it, up to five
minutes. The lesson for the next review is the ordinary one — a claim about what the product does not
have yet is a claim to check against the product, not against a note about it.

**Fixed by filtering rather than defaulting**, which is what closes the disclosure: a level map that
does not name a row is the permission check saying no, and `since()` had always read it that way. A
page can then come back shorter than `limit`, or empty, which costs nothing — the cursor is a
position in an id-ordered set rather than a count, `ContainerPush.pushEverything` already answers an
empty page with an empty frame, and the desktop walk ends only on a `null`. The second test is there
for exactly that: a reader that stopped at the gap would lose everything after a revoked share.

Held copy sets are additionally dropped on an `aclChanged`, so the rows stop being read at all rather
than read and discarded. All of them rather than the reader's, because after a revoke the person who
lost the grant is no longer named by anything — that is what was revoked — and being broad costs one
re-derivation of a set that is only held while a copy is actually running. A `moved` deliberately
does not drop them: the filter covers it, and moving rows is something people do all day.

### M2. The desktop replays a copied file with none of the headers the HTTP route sets, and the file push now copies every file

**Fixed 2026-09-08.** `blobPolicy` in `desktop/src/origin.ts` reattaches the two headers on the blob
routes and on nothing else, with the pair of tests in `desktop/test/offline.test.ts` — an SVG that
comes back sandboxed, and a plugin module that must not.

`GET /api/blobs/:id/content` serves an allowlisted inline type with
`content-security-policy: sandbox; default-src 'none'`, `x-content-type-options: nosniff` and a
`content-disposition` (`packages/server/src/blobs/routes.ts:137-146`). The allowlist includes
`image/svg+xml` (`packages/server/src/blobs/service.ts:976`), and the comment beside it says the
`sandbox` policy is what makes that safe: an SVG in an `<img>` never runs script, an SVG _navigated
to_ does.

The desktop's local copy keeps `{status, contentType, body}` and nothing else
(`packages/desktop/src/store/store.ts:156`) and replays it as exactly that
(`LocalOrigin.answerFromStore`, `packages/desktop/src/origin.ts:1260`): `content-type` plus two
diagnostic headers. No `sandbox`, no `nosniff`, no disposition. The socket path stores through the
same `keep` (`packages/desktop/src/store/blob-copy.ts`), and a binary frame carries only
`contentType` (`packages/protocol/src/frames.ts`), so it could not carry the policy even if the store
kept one.

The launch secret is a cookie once the window has loaded (`packages/desktop/src/origin.ts:442`,
`SameSite=Strict`), so an in-app navigation to a copied SVG carries it and the page renders on the
loopback origin — the origin that has the preload's bridge, which is the one H1 of the last audit
half-closed. What changed this week is reach: the HTTP walk copied files on a rate-limited schedule
into a bounded store; the push copies **every file the account can read**, including every
attachment the mail mirror has ever fetched from an external sender, on the first connection.

It still takes a click to navigate to the file rather than draw it, and the mail plugin already
gates previews on `safety`. Medium, not high — but it is the difference between "a hostile SVG in a
shared folder" and "a hostile SVG in any mail you were sent".

**Fix.** `answerFromStore` should add the same three headers for any `/api/blobs/` path (the
`sandbox` policy and `nosniff` unconditionally; `content-disposition: attachment` for anything not in
the inline allowlist — the server sent `application/octet-stream` for those, so the type alone is the
signal). That is the desktop's own header set to fix, not the protocol's.

### M3. `containersSince` and `blobFetch` have no in-flight bound

**Fixed 2026-09-08**, apart from the per-user socket cap. One catch-up per connection with the newest
frame superseding whatever waited (`ws/containers.ts`), and one fetch frame streaming at a time with
eight allowed to queue behind it and the rest answered `blobMissing` (`ws/blobs.ts`). Tested in
`container-push.test.ts` and `blob-push.test.ts`.

Writes over the socket are bounded twice — 16 in flight, 600 a minute per connection
(`packages/server/src/ws/requests.ts:30-31`). The two read frames are dispatched with `void` and no
counter (`packages/server/src/ws/gateway.ts:413, :422`), outside the ordered chain on purpose so a
first copy does not block a keystroke. Each `containersSince {since: 0}` is a full `readableIds`
descent (the `after === undefined` branch bypasses the cache), then up to 2,000 rounds of a thousand
rows with a `resolveMany` and a `childCounts` per page, and — with `blobs: true` — a listing query
per page. Each `blobFetch` is up to 64 object-store reads streamed 256 KiB at a time. The pacing in
`pacing.ts` bounds what one push has in flight; it bounds nothing across pushes, and a client that
answers pings keeps them all going. There is no cap on sockets per user either.

An authenticated member can therefore hold as many concurrent full-account copies open as they can
send frames, on a path that has left the HTTP rate limiter behind by design (ADR 0137 cites that
limiter as what made the HTTP walk slow). Not a bypass of any permission — everything served is
theirs — but the server's memory and Postgres time are not.

**Fix.** One `catchUp` per connection at a time, and one `serve`: a `WeakSet<Connection>` in each
push (the `wantsBlobs` set is the pattern) that a second frame is refused against, or simply
coalesced — a second `containersSince` while one is running is answered by the running one. A small
per-user socket cap in `ConnectionRegistry.add` closes the fan-out.

## Low

- **L1. A tree-document restore restores more than a REST restore does.** `ContainerService.restore`
  clears `deleted_at` only on rows whose `deleted_at` equals the subject's — the collateral of _that_
  delete — so something trashed separately beforehand stays in the trash.
  `TreeService.reconcile` answers a cleared flag with `markSubtree(id, null)`
  (`packages/server/src/containers/tree.ts:335`), which clears the whole subtree and every link into
  it. A peer with `edit` on the root can therefore revive things the owner trashed on purpose, by
  restoring a folder above them. Pre-existing; the new guard narrows _when_ the branch runs, not what
  it does. Fix by giving `markSubtree(null)` the same `deleted_at = <subject's>` predicate.
- **L2. `blobFetch` and `containersSince` are not refused on an expired principal.** _Still open; the
  scope guard that went in for H1 sits in the same place and this belongs beside it._ `request` checks
  `expiresAt` (`requests.ts:107`); the read frames do not. The heartbeat closes the socket within
  thirty seconds of expiry, and a copy in flight ends with it, so the window is that long. Cheap to
  make consistent.
- **L3. Revocation never reaches an offline copy.** The feed's `removed` is instance-wide tombstones
  only (`changes.ts:346`, ADR 0125, by design); rows a reader has lost access to are simply no longer
  _sent_. A desktop that held a shared folder — now with every file in it — keeps it, readable
  offline, indefinitely. **Live for the same reason M1 is** — the dialog that revokes a share shipped
  on 4 September — and the 2 September review listed "desktop store not wiped on sign-out" beside it,
  which is this gap from the other side. The push has the
  information to close it: `aclChanged` fan-out could send `removed` ids to the users who lost the
  container, and the desktop applies `removed` already.
- **L4. `reauth` to a token of a different scope does not stop a running push.** `gateway.ts` detaches
  subscriptions when the scope changes; a `catchUp` streaming under the old principal carries on. It
  reads `connection.principal.userId` per page, and the gateway refuses a `reauth` to another user, so
  today this is only the H1 scope question again. Note it with the H1 fix.

## Checked and sound

- **The climb** (`AclService.resolveMany`, `0325ee3d`) gives the same answer as `resolve` for every
  case that matters: ownership anywhere on the chain wins, the strongest grant on the chain otherwise,
  a broken chain stops, depth bounded by `maxTreeDepth`. `filterReadable` is its key set. The blob
  listing for a page (`BlobService.listForContainers`) filters by it _before_ the reference join, so a
  listing cannot name a container the reader may not see, and the test at
  `blob-push.test.ts:104` pins that.
- **Bytes are still reached through a container.** `BlobPush.serveOne` calls `openContent` with the
  pair the client named, and `reachable` requires `view` on that container **and** a verified
  `blob_reference` joining the two. Knowing a blob id buys nothing; the answer for "not readable"
  and "does not exist" is the same `blobMissing`. The content type sent is the one the HTTP route
  would have served (octet-stream for anything outside the allowlist), which is what makes M2 a
  header problem and not a type problem.
- **The pushed row carries the reader's own permission.** `ContainerPush.announce` resolves per user
  and encodes per user; `since` and `firstCopy` resolve per page. Two people are sent two rows. The
  test at `container-push.integration.test.ts:373` pins it.
- **The bus.** A `container.changed` header from another instance is re-filtered locally through
  `sendToPermitted`, the row is re-read through `ContainerService.get` for each local user, and
  `change` is narrowed against a known set before anything is pushed (`sync.ts:164`). A CRDT update
  from the bus is absorbed without a check, correctly: it was checked on the instance that accepted
  it, and Redis is now password-protected (audit M8).
- **The write allowlist.** Four operations, the route's own zod schema for each, the same service
  method the route calls with the same actor, refusals before dispatch and never after, errors
  through `answerFor` which returns the `AppError` shape or a bare "Internal server error". Nothing
  about the socket path widens what the HTTP path allowed — except the scope, which is H1.
- **Attaching a file bumps the row** (`BlobService.touch`, `blobs/service.ts:797`) inside the same
  transaction, announced after commit. It moves `updated_at`, which ADR 0140 accepts out loud. It
  does not change who can read anything.
- **The desktop's socket.** A window's frames are forwarded upstream nearly verbatim
  (`desktop/src/sync/gateway.ts:292-346`), so a renderer can send `containersSince` or `blobFetch`
  in the app's name. Both only fill the app's own copy with the app's own data, and the renderer could
  fetch the same over HTTP; `request` is refused locally with `unsupported`. Blob pieces are accepted
  only for pairs the copy asked for, reassembled in memory under a 64 MiB cap, and written only on
  `last`.
- **The settle guard** (the uncommitted diff to `tree.ts`, `:325-335`). Reads the parent from the
  region snapshot, refuses to treat a missing flag under a trashed parent as a restore, and leaves the
  delete direction alone. A genuine restore's subject has a live parent because REST restore re-homes
  first. No permission is consulted here and none was before: placement is checked by `refuses`
  (parent in region, not trashed, type allowed), which runs before this branch. The guard cannot be
  used to keep something out of the trash that a delete flag names, because that branch runs first.
  Sound; L1 stands beside it.

## Suggested order of work

1. ~~H1 — the scope check in the gateway.~~ Done.
2. ~~M1 — `filter` instead of `?? "view"` in `firstCopy`, and a copy-set drop on `aclChanged`.~~ Done.
3. ~~M2 — the policy on a copied file.~~ Done, and it needs a desktop release to reach anybody: the
   main process is the half no shell rebuild delivers (`CLAUDE.md`, releasing the desktop app).
4. ~~M3 — one push of each kind per connection.~~ Done, apart from a socket cap per user.
5. What is left is the lows: L2 beside the H1 guard, L1 with the settle guard, L3 and L4 against the
   sharing milestone — of which **L3 is the one that matters**, because it is M1's shape seen from the
   offline copy: a desktop that held a shared folder keeps it, and its files, after the share ends.
