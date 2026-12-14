# Security review — what changed since the last review, 2026-12-14

A review of the tree at `d31c6a1ea`. The last review (`security-review-2026-09-17.md`) and its fixes
ended at `76407d4bd`, 1,089 commits ago (ADRs 0195 to 0234, a new Android app, a Helm chart in place
of OpenTofu, GitHub Actions in place of GitLab CI, and the November split of every large file). Ten
areas were traced separately and in parallel: the sync socket and request transport; containers, the
ACL and search; file bytes, exports and the HTTP stack; auth, push and the plugin platform; the agent
and workflows; the desktop app; the Android app; the RocketChat and mail plugins; the other plugins
with the client shell; and deployment, CI and dependencies. Each was de-duplicated against the four
earlier reports, so nothing below restates a recorded item unless it changed or its reach is wider
than the record says.

**Nothing was changed.** This is a review only: no code, no configuration, no fix. Every High and
every Medium was re-read in the code after it was reported and is marked CONFIRMED where the whole
path was read, PLAUSIBLE where a step was not. Almost nothing was run: no test, no browser, no
Electron window, no device, nothing against the dev stack. Three standalone scripts were run (a JSON
parse cost, a tree-document cycle, a scope predicate); they are named where they matter.

**Headline.** No critical. **Five highs**, nineteen mediums.

- Two highs are new code: an outsider with no account can stall the server through the compressed
  socket (H1), and on the phone one tapped link hands the app's launch secret to another app (H2).
- Two highs are sharing holes in the mirrors that predate September and are in no earlier report: a
  grantee on one shared RocketChat room reaches the owner's other rooms (H3), and every mirror keeps
  its upstream address in `config`, which an `edit` grantee may rewrite (H4). Code added since
  (drafts, app blocks, forms) reads more from that `config`.
- The fifth is the standing "a triggered run acts as the owner" decision of ADR 0112, restated
  because its reach is wider than the record: `edit` on any folder is enough (H5).

Against the three invariants: (1) no account without admin approval **holds**; nothing found. (2)
nothing readable without sign-in **holds for content**; H1 is availability, and M8 shows notification
text on a signed-out phone. (3) users see only their own content is where the findings are: H3, H4,
H5, M1, M2 and M4 are each a way for a grantee or another account to read, move or destroy what was
not shared with them.

The surfaces that looked most dangerous on paper held: signed plugin bundles (ADR 0233) against a
compromised plugin backend, the office sandbox (0225), push sealing (0211), the folder filter's SQL
(0224), create-with-document (0223), part collection (0201/0202), the UIKit whitelist (0230) as a
renderer, and every renderer of untrusted text. No guard was lost in the November splits, and every
fix of the 17 September review is still in place on the door it closed.

## What was fixed, the next night

Every High and every Medium has a fix on `main` (unpushed) except where the table says otherwise, plus
seventeen Lows. Each fix has a regression test unless noted, and most were seen failing first. The
decisions are in the ADRs (`c2a8dfda1`).

| Finding       | Fix                                                                          | Left open                                                            |
| ------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| H1, M18       | `d9b354624`, `53a876a36`, `74f8087b0`                                        | the desktop and Android `ws` reach users only with a release         |
| H2            | `9e8dda1cc`; desktop half `9497d07ea`                                        | **the Kotlin is uncompiled** (see below)                             |
| H3            | `1bf75e867`, `756a13913`                                                     | a category shared alone can no longer "check for changes"            |
| H4            | `3177cc601`; drafts' forms `2129bba4d`; mail drafts M4                       |                                                                      |
| H5, M12       | `90d4d2353` (migration 0016)                                                 | the UI does not say whom a workflow runs as                          |
| M1            | `8b61c45f1`; handlers `630538e91`                                            |                                                                      |
| M2, L18       | `f50ba737c`, `630538e91`, `dd2ebdb1c`                                        |                                                                      |
| M3            | `373fd9e98`, `9da9c7d9b`                                                     | a few walks in `containers/service/**` rely on the timeout           |
| M4, M5, L22   | `7ddfa84cf`, `9fde16ed6`, `ecd08168b`                                        | a grantee can still discard the owner's drafts upstream              |
| M6, M7        | `3177cc601` (M6's hunks landed there), `ba5450e9b`, `df7b84080`, `d9b354624` | valid 1 MiB frames are parsed before the per-account budget          |
| M8, L8        | `9da7d3b8b` (migration 0017), `445bcef9e`; workflows `90d4d2353`             | the push key is not rotated (ADR 0211)                               |
| M9, L18–L20   | `052bff078`, `ff3927d20`, `d99252b72`, `31816cd21`, `0ca54eb07`              | L19's per-file safety flag (would need a per-reference flag)         |
| M10, M11      | `df256b664`, `dfd0c84ca`, `7880b227a`, `8fd54e139`                           | "Nothing" keeps the rows and search index, now said in settings      |
| M13, M14, L21 | `eb68cbce5`, `681afbf83` (migration 0018)                                    | the chat view does not show a message's author; no `max_tokens`      |
| M15           | `792b423c1`, `2129bba4d`                                                     | plugin `confirm` calls (imports, invitations) refused in workflows   |
| M16           | `8ce1803ab`, `cc18ca73f`                                                     | **GitHub settings**, which only the owner can make                   |
| M17, M19      | `e1d234fdf`, `26fd30198`                                                     | NetworkPolicies stay off by default; attestation needs a public repo |
| L3, L47, L48  | `5c315e8ed`, `03fa886c7`, `cc18ca73f`                                        |                                                                      |
| L31, L34, L39 | `bd5f3ddb0`, `4cd11118a`, `9497d07ea`                                        |                                                                      |
| L40–L42       | `504cd008e`, `dbc238463`, `e924d7aa9`                                        | uncompiled, as H2                                                    |

Three things need saying plainly.

**The Android half is unbuilt.** H2, M8's phone half and L40 to L42 change Kotlin that has not been
compiled: the only way to compile it here is a nine-minute Docker build that needs the dev stack stopped.
It needs that build and a check on a device before an APK goes out.

**M16 is mostly settings.** The release job now refuses a tag that is not on `main`, but a tag runs its own
commit's workflow file, so that stops a mistake and not an attack. What stops an attack is a tag ruleset on
`v*`, required reviewers on the `release` environment (which alone should hold `PLUGIN_SIGNING_KEY`),
read-only default workflow permissions, and protection on `main` requiring `check` — on whichever
repository receives the tags.

**Three behaviours changed for people.** A socket text frame over 1 MiB is refused as HTTP refused it, so
creating a container with a larger document over the socket now fails; a RocketChat form saved in a draft
before the fix must be opened again; and a workflow can no longer run a plugin action that would have asked
in a chat.

## High

### H1. Anyone, before signing in, can stall the server with 8 KiB socket frames — CONFIRMED

`packages/server/src/http/server.ts:87-104`, `packages/server/src/ws/gateway.ts:277-289, 410-422`.
Compression on the socket is new in `5b61294c5` (2026-09-23, ADR 0216); the 8 MiB frame cap and "a
bad frame keeps the socket" are older.

The upgrade to `/api/ws` needs no credential, because the token travels in the first frame. `ws`
caps an inflated frame at 8 MiB and has no ratio cap. A text frame is `JSON.parse`d whole before the
hello is looked at; one that is valid JSON and not a known message is answered `bad_frame` and the
socket stays open until the 20 s handshake timer. Reconnecting is limited only by the read budget on
the upgrade GET.

Measured standalone, twice (the reviewer's run and mine): an 8 MiB frame of `[{},{},…]` is 8.0 KiB
deflated and costs about 0.5 to 1.2 s of blocked event loop and about +170 MiB of heap to parse.

Scenario: an outsider opens the socket and sends one such frame a second. That is 8 KiB/s to hold
the single event loop that carries every request, socket and document; a few sockets make it total.
ADR 0216 does not consider inbound cost. Not run against the real gateway.

Fix: check the raw length before parsing — a few KiB until a hello has succeeded, about HTTP's 1 MiB
for text frames afterwards (binary updates keep 8 MiB); close on a pre-hello frame that is not a
hello, and after a small number of bad frames.

### H2. On the phone, one tapped link hands the launch secret to another app — CONFIRMED in code

`packages/android/app/src/main/java/org/note/android/MainActivity.kt:408-420, 433-441`,
`LocalDownload.kt:138-139`, `packages/desktop/src/origin.ts:395-414`,
`packages/android/app/src/main/res/xml/network_security.xml`. New in `5f813d503` (2026-09-22, ADR
0211); the header leg in `6ce2eabbc`.

`shouldOverrideUrlLoading` lets the WebView load anything whose host is `127.0.0.1`, with no port
check. The launch secret is a cookie on host `127.0.0.1`, and cookies are not scoped by port, so a
navigation to another loopback port carries it (same-site, so `SameSite=Strict` does not stop it).
The download listener has the same host-only test and then sends the secret as `x-note-desktop` to
that URL. Cleartext to `127.0.0.1` is allowed on every port.

Scenario: an unprivileged app on the phone listens on a loopback port and gets a link in front of
the person inside Note — a mail whose anchor reads "View invoice" is enough; nothing filters
loopback links. One tap delivers the secret. With it the app calls the local origin's
`/api/auth/refresh` and has a real access token, the whole local copy, `/__native/invoke` and the
socket. If it answers with HTML instead, its page is the app's top frame, with the bridge.

What rests on platform behaviour recalled and not run on a device: that the WebView sends a host
cookie across ports, and that a `window.open` with multiple windows off arrives in
`shouldOverrideUrlLoading` for the top frame.

The desktop has the same prefix test (`packages/desktop/src/window.ts:194-199`,
`url.startsWith("http://127.0.0.1:")`), which also admits `http://127.0.0.1:1@evil.example/`. No
path was found by which untrusted content navigates the desktop's main frame, so that half is L39.

Fix: in both places allow only `http`, host `127.0.0.1` **and the origin's own port**, main frame;
hand everything else to the system. Never attach the secret to a URL that is not exactly the origin.

### H3. A grantee on one shared RocketChat room reaches the owner's other rooms — CONFIRMED

`packages/plugins/rocketchat/service/main.ts:337-385, 395-410`, `service/mirror/rooms.ts:79-90`,
`service/mirror.ts:833-877`, `packages/server/src/containers/upstream.ts:77-110`. From `e7f0fec81`
(2026-08-25, ADR 0062), carried unchanged through the split; in no earlier report.

`roomsToSearch` narrows to one room only when the container is a `rocketchat-channel`. For a
message, draft or person container it returns the twelve most recent rooms of `listRooms()`, which
is the **owner's** listing on the owner's credential. Mail's `accountFor` refuses other types;
RocketChat has no such refusal. Mirror-on-demand then takes `roomId` and `messageId` from the
payload and never compares the fetched message's room with either.

Scenarios, with one room shared:

- `edit`: `container.search` is reachable through the plain plugin RPC route as an undeclared action
  (see M1), whatever the instance's upstream-search switch says. The grantee searches the owner's
  other rooms, direct messages included, then sends `container.mirror` with the shared room's own id
  and a hit's message id; the message and its file are stored under the shared room.
- `view`: only where the instance switch is on (default off): `POST /api/containers/<a message in
that room>/search` returns title, snippet, author and room for matches in the other rooms.

MediaWiki has the same shape: from one shared page, `container.search` runs over the whole wiki with
the site owner's credential (`packages/plugins/mediawiki/service/main.ts:224-247`), and `refresh`,
`page` and `stopFetching` at `view` act on the site above the page.

Fix: refuse `container.search` on anything but the account, a group or a room, as mail does; in
`storeOne` require the room to be the envelope's container and the fetched message's room to equal
it; for the wiki, check the caller's permission on the **site** for search, mirror, refresh and stop.

### H4. The mirrors keep their upstream address in `config`, and an `edit` grantee may rewrite it — CONFIRMED by reading, not run

`packages/server/src/containers/service/credentials.ts:58-63`, `containers/service.ts:462-474`. The
rule is as old as sharing (ADR 0112) and unrecorded. New readers of that `config` since September:
`518c29129` and `b33513548` (draft `upstream`), `7163eb6fa` (ADR 0230 `blocks`), `638b2ccef` (ADR
0231 `form`).

`assertMayConfigure` makes `config` owner-only only for a type that declares secrets, which is the
two account types. Everything else is written at `edit`; `derived` blocks a delete and nothing more.
The services then read their upstream locator from that `config` and act on the owner's credential.

- **RocketChat.** `roomOf` reads `channelId` and `kind` from the room container
  (`rocketchat/service/mirror/rooms.ts:36-54`), and `reimport`, `history`, `send`, `read` and
  `createDiscussion` use it. A grantee with `edit` on one shared room patches `channelId` to another
  room of the owner's and calls `reimport`: the other room's history is written into the container
  they read. `send` posts into the other room as the owner. `react`, `interact` and `edit` read
  `messageId` and the stored blocks the same way, so ADR 0230's "the app it tells is the one the
  stored block names, never one the browser supplied" does not hold against an `edit` grantee.
- **Mail.** Upstream mailboxes are matched to folder containers by `config.path`, last child wins
  (`mail/service/mirror.ts:211-242`). A grantee with `edit` on one shared folder sets
  `path: "INBOX"` and drops `lastUid`; where the real inbox's container is older, the forged one
  wins, recent mail is created again under the shared folder, and new mail lands there. The
  containers reviewer reached the same point independently from the platform side.
- **MediaWiki.** `titleOf` reads `config.wikiTitle`; a grantee with `edit` on one page patches it to
  another title without a `pageId` and calls `page`, and the service fetches that page with the
  owner's credential into the row the grantee reads (`mediawiki/service/mirror.ts:140-143,
583-643`). The tail of `storePage` was not read.

Fix: one platform rule rather than three service patches — a manifest flag that makes the `config`
of mirror-made types writable by the service and the owner only, or a service-only state field
beside `config`. Until then each service should resolve room, mailbox and page from something a
grantee cannot write, and refuse a container that disagrees with the upstream listing.

### H5. `edit` on any folder is enough to run a graph as the folder's owner — standing decision, wider than recorded — CONFIRMED

`packages/server/src/workflows/subscriptions.ts:73-103`, `containers/service.ts:414`,
`workflows/runner/nodes.ts:131-165`, `workflows/routes.ts:106, 147`. From `b45585a43` (August).

ADR 0112 records, under "Open, deliberately": _a triggered run acts as the owner while `enabled`
lives in a graph any `edit` grantee may write_. That reads as a shared workflow. The code needs
none. A created container takes its parent's owner, so a grantee with `edit` on any folder creates a
workflow there, draws it and sets `enabled` over the sync socket, and gives it a schedule or a
`container.changed` trigger on something they can edit. `sync` subscribes it with
`userId: container.ownerId`. The ADR 0112 fix (a manual run acts as the presser) is bypassed by any
trigger.

The owner's run can read everything the owner can (`search_containers`, `list_children` with no id,
`read_container`, `read_document`), and its outputs are stored on the run and returned by
`GET /api/workflows/:id/runs` at `view`. It can create, edit, move and delete anywhere the owner
can, a `confirm` step running unasked in a graph; write the owner's memory; pull from the owner's
connected accounts; and, since November, run an app's slash command as the owner (M15). Classes
marked `never` (send, post, react, share, secrets) stay out of reach. After a revoke the workflow
stays, enabled and the owner's.

This is the largest gap against invariant 3 in the tree, and the one a future session is most likely
to mistake for a decision about shared workflows only.

Fix: record who set `enabled` and run a triggered graph as that person, or let only the owner
enable; gate run outputs on the run's own user.

## Medium

Cross-user reads and writes.

### M1. Any user can call a service's `container.toText` directly, without a ticket — CONFIRMED

`packages/server/src/http/operations.ts:841-888`, `packages/protocol/src/plugins.ts:1034-1038`,
`packages/plugin-sdk-server/src/projection.ts:91-101`, `packages/plugins/calendar/service/main.ts:100-113`,
`packages/plugins/literature/service/main.ts:78-93`, `packages/server/src/containers/routes.ts:76-86`,
`containers/text.ts:340-343`. The route shape predates September; in no earlier report. It is the 17
September M1 through a door that fix did not close.

`pluginRpcCreate` forwards any action name with a caller-chosen payload; an undeclared action costs
`edit` on the named container. The platform-reserved names (`container.toText`, `container.export`,
`container.search`, `container.mirror`) are not refused. Called this way the calendar and literature
handlers have no ticket, so their read of `config.notesId` / `config.commentId` goes out as the
service, passes `requireService` and is projected at the **target owner's** authority.

Scenario: a signed-in user sets `notesId` on their own event to a target id and posts
`{containerId: <own>, action: "container.toText"}` to `/api/plugins/dev.note.calendar/rpc`. Reach:
any user's calendar event, calendar or period, any document under an event, any literature source,
its comment and the extracted text of its PDF. The id is needed; ids travel in `/c/<id>` links,
earlier shares and ICS `UID`s.

The same gap lets `container.search` be called at `edit` past the instance's upstream-search switch,
which is what makes H3 reachable without it.

Fix: refuse `container.*` action names in `pluginRpcCreate`; have the two handlers refuse a composed
read when no ticket is present instead of falling back to service authority.

### M2. A composed text projection is indexed and cached at the owner's authority — CONFIRMED by reading (index half); cache timing not run

`packages/server/src/containers/text.ts:327-332, 445-470`, `packages/server/src/search/service.ts:280-289`.
The 7 September L3 said "unverified that any installed plugin composes". Two do, from an id an
`edit` grantee chooses. Two reviewers found this independently.

The indexer projects as the container's owner, so a service's ticket read of `notesId` / `commentId`
passes as the owner and the composite becomes the container's search body. The cache key is
`id:updatedAt:version` with no reader in it, and a `fresh` indexer walk still writes it, for 60 s.

Scenario: the owner shares a directory or calendar with B at `edit`. B creates a literature source
there (it is the owner's) with `commentId` set to a private document of the owner's, or patches
`notesId` on a shared event. The index now holds that document's text under a row B may read, and B
reads it in search snippets for as long as the row stands; `GET …/text` within 60 s returns it
whole. B can repeat it, so it follows later edits.

Fix: never write the cache from an owner-authority walk and key `source: "plugin"` answers on the
reader; have the indexer index a container's own text without composing; resolve `notesId` and
`commentId` only among the container's own children, as the export already does.

### M3. A crafted tree update writes a cycle into `parent_id`, and the ACL walk then never ends — CONFIRMED (code read; the cycle reproduced in memory)

`packages/server/src/containers/tree.ts:498-530, 694-707`, `packages/container-model/src/tree-document.ts`,
`packages/server/src/containers/acl.ts:70-96`, `packages/server/src/ws/sync.ts:360-397`. Predates
September (ADR 0003/0112); the twin rule that lets a peer's node answer is `306bae751` (2026-10-08).
In no earlier report.

`reconcile` skips a placement whose parent is null and `refuses` asks about region, trash and
containment, never a cycle. `acl.resolve` is `with recursive … union all` with no depth bound, and
there is no `statement_timeout`.

Scenario: any signed-in user, in their own tree, sends one tree update — a second root-level node
naming folder A with a child naming folder B, where A sits under B. A's placement is skipped, B's is
applied, and the columns hold `A.parent = B`, `B.parent = A` (the script
`tree-cycle.mjs` reproduces exactly this against the built `ContainerTree`). Every `acl.resolve` on
A, B or anything beneath is then an unbounded query holding a pool connection; a few requests
exhaust the pool for everybody. The rows cannot be deleted through the API, because `remove`
resolves first, so recovery is by hand in SQL. An `edit` grantee can do it to the owner's folders.
Not run against Postgres.

Two smaller consequences of the same trust: `deletedAt` is taken from the peer, so a back-dated
stamp has the retention sweep purge a subtree within the hour with no `deleted_by`; and an
unparseable stamp throws out of `reconcile` on every settle.

Fix: refuse a placement whose new parent has the container among its ancestors, as
`assertNotInOwnSubtree` does for REST; bound `resolve` as `resolveMany` is bounded; set a
`statement_timeout`; stamp deletes with the server's clock.

### M4. Deleting a mail draft expunges from whichever mailbox the draft's config names — CONFIRMED

`packages/plugins/mail/service/main.ts:116-127`, `service/mirror/drafts-mailbox.ts:33-40, 376-421`,
`service/imap.ts:571-582`; second door `service/courier.ts:248, 306`. New in `518c29129`
(2026-09-15, ADR 0164), widened by `b33513548`. The 17 September M2 fix guarded `trash` and
`emptyFolder` only.

`removeDraft(path, messageId)` is `SEARCH HEADER Message-ID` then `messageDelete` in `path`, both
values from the draft's own `config`. Nothing checks that the path is the drafts mailbox, who
deleted the container, or that they own the account, and no acting user is logged.

Scenario: a grantee with `edit` on a shared mailbox or one folder creates a `mail-draft` there with
`{messageId: <copied from any mirrored mail>, upstream: {path: "INBOX"}}` and deletes it. The
owner's mail is removed from the IMAP server for good. Writing `sending: {state: "sent"}` on the
draft has the courier do the same within a minute. ADR 0196 says a grantee "cannot remove any of it
from the owner's server".

Fix: take the path from the server's own `\Drafts` listing, never from the draft; delete only uids
the service itself appended; put the "sent" branch behind the seal.

### M5. Mail `refresh`, `importHistory` and `stopImport` take the parent as the account without checking its type — CONFIRMED to the pass starting; the last hop PLAUSIBLE

`packages/plugins/mail/service/main.ts:219-258`, `service/mirror/connection.ts:8-15`. Predates
September; in no earlier report.

A grantee with `edit` on a shared folder writes `host`, `port` and `username` into the folder's
`config` and calls `refresh` on a thread inside it. The folder is read as an account, the service
connects to the grantee's IMAP server and mirrors what it serves into the owner's tree, and each
mail fires `mail.received` as the owner, so the owner's workflows run on content the grantee wrote.
No credential leaves. `drafts.ensureFolder` was not read.

Fix: resolve the account with `ancestorOfType(…, "mail-account")`, as `saveDraft` does.

### M6. A render token reads up to 1,000 of the account's rows over the socket — CONFIRMED

`packages/server/src/ws/requests.ts:304-316`, `packages/server/src/http/operations.ts:432-436`,
`packages/server/src/containers/changes.ts:477-571`; HTTP's rule at `auth/plugin.ts:182-228`. New in
`9efd2bd3a` and `87e96c4b1` (2026-11-19, ADR 0138). The 8 September H1 partly reopened.

`withinScope` pools the ids in `params` and `query` and passes when there is at least one and all
equal the scoped id. HTTP refuses any path with no id in it. `containerFirstCopy` names nothing in
its path and takes an `after` cursor that is a container id.

Scenario: code in the export page sends `{op: "containerFirstCopy", query: {after: <scoped id>,
limit: "1000"}}` and receives up to 1,000 of the account's containers created after the exported
one: title, type, config, parent, owner, dates. One page, no document text, no writes.

Fix: require the scoped id in `params`, with an explicit list of id-less operations a render may ask
(none today), and never count a cursor as naming.

### M7. Three bounds a signed-in client can walk past on the socket — the missing caps CONFIRMED, the effects not run

- **Answers waiting for the window are unbounded** (`ws/requests.ts:224-243, 366-434`, from
  `87e96c4b1`). The 64-in-flight cap counts running operations; a finished answer holds its body
  while it waits, and the 32 MiB ceiling reads `bufferedAmount`, which this queue keeps small. About
  a hundred large batched reads on a slow link is the pod's 2 GiB. The 17 September M4 class, above
  the ceiling that fix added.
- **Presence state is unbounded and unthrottled** (`packages/protocol/src/sync.ts:83-92`,
  `ws/sync.ts:465-512`). Retention is from August; compression made it cheap: an 8 MiB state costs
  8 KiB to send. A `view` grantee on a shared document can loop it at every co-reader.
- **`config` has no size of its own, and the socket carries bodies eight times HTTP's limit**
  (`http/server.ts:39, 89`, `packages/protocol/src/containers.ts:328, 388`). Rows with megabytes of
  `config` are assembled whole into every first copy, catch-up page and listing that includes them.

Fix: hold the in-flight slot until the answer is sent, or cap queued bytes per socket; bound `state`
to a few KiB and rate-limit `awareness`; cap serialised `config` in the service.

### M8. A push registration outlives the session it was made on — CONFIRMED

`packages/server/src/push/service.ts:77-121, 181-209`, `packages/server/src/auth/service.ts`,
`packages/android/app/src/main/java/org/note/android/Push.kt:62-106`, `Keys.kt:69-84`. New in
`e82475170` (2026-09-22, ADR 0211). Found by the auth and the Android reviewer independently.

A `push_device` row is keyed on user and FCM token, with no session family. Sign-out, a device
revoke, a password change and an account disable never touch it, `deliver` never looks at
`disabledAt`, and `DELETE /api/push/devices/:id` has no caller in any client. The phone never clears
its push key.

Scenario: a phone is lost and its session revoked, or its owner signs out and hands it on. The
server keeps sealing every notification for it, and the phone decrypts and shows title and up to
1,200 characters of body — mail and chat text where a workflow's notify step carries it.

Fix: store the family on the row and delete it wherever a family is revoked; skip disabled accounts;
on sign-out have the app delete the device and the key. Rotating the account's push key on a revoke
is the stronger form.

### M9. A slow second upload destroys another account's verified file — CONFIRMED by reading, not run

`packages/server/src/blobs/uploads.ts:164-175, 258-284`. From `48b1e6e66` (August); ADR 0227
lengthens the window, because an app's pending row may now wait hours for its outbox.

Every attempt for a digest streams to the one canonical key, and on a digest mismatch that key is
deleted unconditionally; only the row delete is conditional on `pending`. Someone who knows a file
another person will upload (one they mailed them, which the mirror ingests by itself) takes a ticket
for its digest, holds a PUT of same-length garbage one byte short, and finishes it after the honest
upload is verified. The result is a `ready` row over no object. Rests on last-writer-wins for
concurrent PUTs to one key, which was not tested on rustfs.

Fix: write each attempt to its own temporary key and promote it only after the digest matches.

The desktop copy.

### M10. Two ways a withdrawn share stays in a desktop copy — CONFIRMED by reading

Since ADR 0219 (`5343941e6`, 2026-09-26) the copy is the whole answer to a read even while
connected, so what is stale in it is the live read path, not only the offline one.

- **A reconnect inside the sweep's five-minute throttle drops the sweep instead of deferring it**
  (`packages/desktop/src/store/access-sweep.ts:161-176`). A share withdrawn during a 30-second
  network blip two minutes after a sweep is not noticed until a later welcome, which on a stable
  connection can be days.
- **"Nothing" mode still fills and serves the row and search database, and is the one mode the sweep
  skips** (`core/background.ts:176`, `sync/gateway.ts:697-712`, `core/offline-settings.ts:132-157`).
  The settings text says "none of it stays here".

Beside them: a `withdraw` whose follow-up read fails is never retried while the socket stays up
(L34), and `forgetContainer` does not reach URL-keyed multi-container answers or a large file still
being packed (L34).

Fix: schedule a throttled sweep for when the interval elapses; in "Nothing" either keep nothing or
sweep as every other mode does.

### M11. After sign-out the copy stays attached, and any `note-offline.` bearer reads it — CONFIRMED

`packages/desktop/src/origin/held-session.ts:105-137`, `origin/forward.ts:238-250`,
`origin/from-copy.ts:96-150`, `core/copy.ts:57-70`. From `5343941e6` (ADR 0219) on ADR 0175.

`carriesThisSession` accepts any token with the offline prefix, unverified, and `Session.signOut()`
has no caller: the copy closes only when a different account signs in. So after a sign-out, a remote
session revoke or an account disable, a request from the window carrying `Bearer note-offline.x`
reads search, rows, text, documents and files from that account's copy, and queues writes that are
delivered as the account at its next sign-in. The 14-day limit is enforced only on the refresh
answer.

The launch secret is still needed, so this is someone at the machine (F12 opens DevTools in a
packaged build) or a script still loaded in the window. The copy staying on disk at sign-out and
"any page script can obtain the offline session" are both on record; what is new is that the token
is forgeable and not obtained, that it works with no session, and that the copy stays open.

Fix: remember or MAC the offline tokens this process minted; detach the copy when the refresh cookie
is cleared.

The agent.

### M12. A copy of an enabled workflow is itself enabled — CONFIRMED by reading, not run

`packages/server/src/containers/service.ts:671-694`, `http/core-services.ts:79-86`,
`workflows/subscriptions.ts:81-97`, `agent/operations/write.ts:448-470`. August code; in no earlier
report. The comment at `containers/registry.ts:340-343` says the copy arrives with empty
subscriptions, and `docs/agent/operations.md` says no operation turns a workflow on.

The copy imports the source's whole snapshot, `enabled` included, and the settle subscribes it. A
person who duplicates a shared, enabled workflow gets a live one, running the other person's graph
as themselves, with no indication. `copy_container` is class `write`, so the assistant can do it
unasked in auto mode.

Fix: clear `enabled` when a workflow's document is copied; class a workflow copy `confirm`.

### M13. In a shared chat, another person's messages reach the model as the prompter's own — CONFIRMED for the data path

`packages/server/src/agent/chats.ts`, `agent/prompt.ts:249`, `agent/approvals.ts:232-238`. Pre-
September (ADR 0035); in no earlier report.

A turn runs with the authority of whoever sent the frame, and each tool checks as that user; that
part is sound. But a stored message has no author, every one becomes `role: "user"`, the chat's mode
is settable at `edit`, and "stop asking" grants are keyed by chat and tool, not by person. B writes
an instruction into a chat and shares it with A; A's next turn reads A's mail on B's instruction,
and the result is in the transcript B reads. Model compliance is assumed, not tested.

Fix: attribute a message the prompter did not write; key grants and the own set by (chat, user);
resolve the mode from the prompting user.

### M14. Injected text can make the assistant write private content where others read it — CONFIRMED for classes and paths

`packages/server/src/agent/prompt.ts:102-121`, `agent/operations/write.ts:223`,
`agent/operations/documents.ts:234`, `agent/runtime/tool-calls.ts:90`. The 7 September Info line
"design-bounded: no outbound tool" does not hold once sharing is in use.

Up to twenty shared-root titles of 1,000 characters each go into the system message of every turn,
with no click. `edit_container` and `edit_document` are `write` and run unasked in auto mode,
whoever owns the target. So B titles a document with an instruction and grants A `edit`, and A's
assistant in auto mode can append A's content to B's document. The same sink serves any hostile text
the assistant reads. Where upstream search is on, `search_upstream` also sends a model-chosen query
to a wiki B operates.

What holds: remote images do not load, there is no link preview, and a draft cannot send itself.
ADR 0204's undo covers a write into a document the person has open and nothing else.

Fix: keep other people's titles out of the system message or mark them as data; raise a `write` to
`confirm` when the target is someone else's or carries grants.

### M15. ADR 0231 opened a push that is `confirm`, not `never`, and a workflow runs it with nobody asked — CONFIRMED to `runCommand`

`packages/plugins/rocketchat/manifest.ts:388-432`, `rocketchat/service/forms/agent.ts:132-153,
215-285`, `packages/server/src/workflows/runner/nodes.ts:150-161`,
`packages/server/test/manifests.test.ts:135-152`. New in `638b2ccef` and `66d15318e` (2026-11-07).

ADR 0231 decided that the assistant may run an app's slash command and press its controls, "asked
for in the chat". Beyond that decision: a workflow `operate` node refuses only `never`, so the
question is never asked there; any command with an `appId` is accepted, and one that acts at once
instead of opening a form is a post; the `formSteps` question does not show the command it will run;
the gate test's hand-written push list omits these two and six related action names; and CLAUDE.md
§4.5, `operations.md` and the system prompt still say no push exists in any mode.

Fix: refuse these capabilities outside a chat turn, show the command in the question, add the names
to the test's list, and correct the three texts.

Deployment.

### M16. A `v*` tag push is the whole release authority — PLAUSIBLE (GitHub's settings could not be read)

`.github/workflows/release.yml:22-59`. `3aae4d7ba`, key added in `086e33172`. The successor of the
17 September L23.

The workflow that runs is the one in the tagged commit, with `packages: write` and the `release`
environment's `PLUGIN_SIGNING_KEY`. A tag can point at a commit on no branch, so no review and no
`check.yml` run is involved; "the tests ran on the push to `main` the tag came from" is assumed by a
comment and enforced by nothing. Whoever can push such a tag can publish images and the chart, move
`:latest`, or print the key. `docs/STATUS.md` says the environment and its rule have never been seen
to run. Note also that this checkout's `origin` is a personal-account repository, not the
`iste-sqa/note` the chart and CLAUDE.md name; the settings matter on whichever receives tags.

Fix, outside the repository: a tag ruleset on `v*` and required reviewers on the environment. In it:
have the job refuse a commit that is not an ancestor of `origin/main`.

### M17. The chart deploys mutable tags, and nothing published is signed or attested — CONFIRMED

`charts/note/templates/_helpers.tpl:60-71`, `charts/note/values.yaml:17-20`,
`scripts/release-images.sh:125, 141-145`. `e301eb623`. Tofu pinned digests at plan time; the chart
makes them opt-in. A re-pushed `server:v1.0.55` is picked up when a pod lands on a node without the
image, with no `helm upgrade`. `:latest` moves on every tag, test tags included.

Fix: have the release write the sixteen digests into the packaged chart's values; add provenance.

### M18. `ws` 8.22.1 ships in the server and desktop with a high advisory — version CONFIRMED, exploitability not exercised

`packages/server/package.json`, `packages/desktop/package.json`, lockfile `node_modules/ws`.
`npm audit` reports GHSA-37g9-w4hg-h9qr, memory exhaustion through automatic pong replies, fixed in
8.23.0. The advisory is `npm audit`'s word and was not verified here. The socket needs no account to
ping, so it sits beside H1. 8.23.x is past the two-day cooldown; the desktop and Android halves need
a release.

### M19. Network separation is still credentials-only — the 7 September M8 and M7, re-established against the chart — CONFIRMED

`charts/note/templates/networkpolicy.yaml`, `charts/note/values.yaml:408-409`. `135b3e546`.

`networkPolicy.enabled` defaults to false. Enabled, it is ingress only and admits every pod in the
namespace to every other, so a compromised plugin-service pod can still open Postgres, Redis and
RustFS; non-negotiable 1 is enforced only by not handing out credentials. Egress is open in both
modes, the wiki and chat host allowlists default to any host, and mail has none, so the reach of a
user-supplied IMAP or wiki host is the whole cluster network. `TRUSTED_PROXIES` and the render
allowlist are the whole pod CIDR.

Fix: per-component policies (data stores accept the server, backup and renderer only; plugin
services accept the server only), an egress policy for the service pods, and the policy on by
default.

## Low

Server: identity and the plugin platform.

- **L1. A rotated-away refresh token is honoured while its successor is unused.**
  `auth/service.ts:156-158, 778-810`, new in `6e0ab00df` (2026-11-27). A stale cookie mints access
  tokens again and again until the owner's next refresh, which for a closed laptop is up to 30 days;
  before, the same presentation revoked the family. Detection still happens at the owner's next
  refresh. Answer again only within a short window, and log it at warn. CONFIRMED.
- **L2. `plugins:sync` accepts any build the publisher ever signed.** `plugins/signature.ts:138-144`,
  `cli/sync-plugins.ts:148-181`, ADR 0233. The "not older than the build held" rule lives only in
  the sweep, so a compromised plugin backend can serve an older signed bundle and the next deploy's
  Job adopts it. With `PLUGIN_PUBLISHER_KEY` unset the CLI re-pins to whatever key the origin
  presents (the chart always sets it), and a signature that fails in a sweep is logged at debug.
- **L3. The plugin signing key is mounted for the whole workspace build.**
  `infra/docker/Dockerfile:107-110`. Every build-time dependency can read it, where only the signing
  step needs it. Rated Low because a compromised build dependency already owns that release; the
  key makes the compromise outlast it. Sign in a separate step with no network.
- **L4. Revoking sessions closes sockets on one instance only, and a single-device revoke closes
  none.** `http/app.ts:159-168`, `auth/service.ts:410-424`. Bounded by the access token's 15
  minutes; the chart defaults to one replica.
- **L5. A plugin service's socket is never re-checked after its hello.** `ws/gateway.ts:517-548`. A
  leaked service token keeps receiving `containerChanged` metadata after the token is rotated.
- **L6. Release `version` and `fileName` go into an object key unvalidated.**
  `releases/service.ts:37-39`. Whether rustfs normalises `..` was not established. PLAUSIBLE.
- **L7. `seed:sharing` creates an account with a published password and has no production
  refusal.** `cli/seed-sharing.ts:40-42`. Compiled into the server image; nothing in the chart runs
  it.
- **L8. A disabled account's workflows keep running, and its pushes keep going.** No `disabledAt`
  check in `workflows/`, `agent/` or `push/`.

Server: the socket.

- **L9. A render-token socket is narrowed in what it asks, not in what it is pushed.**
  `ws/containers.ts:334-495`, `ws/agent.ts`. For the life of an export it receives every changed
  row of the account and the assistant's stream, and may send `agentAbort` / `agentFinalize`.
- **L10. The catch-up bounds can be walked around as `request` operations.**
  `http/operations.ts:415-436`. `containerFirstCopy` without `after` and `containerChanges {since:
1}` run under the general read budget, not the catch-up budget.
- **L11. Several hellos in one flight leak registry entries** that count against the 32-socket cap
  until restart (`ws/gateway.ts:558-605`). Any valid token for the account, a render token included.
- **L12. A client-chosen `clientId` becomes the `origin` of its updates on other instances**
  (`ws/sync.ts:396`). With two replicas an `edit` grantee can have a co-editor's tab drop updates as
  its own, or mark edits as the victim's assistant's.
- **L13. Revoking live subscriptions is the last step of a chain that can throw**
  (`ws/sync.ts:574-589`).

Server: containers, search, blobs.

- **L14. The folder filter is a boolean oracle on an unreadable link target, through
  `nextCursor`.** `containers/service.ts:304-331`, widened by ADR 0224 to a mail's correspondents
  and preview. Decide reach in SQL.
- **L15. "Empty trash" destroys entries the caller can no longer read.** `containers/trash.ts:169-186`.
  The open 7 September M9, widened by the 17 September L4 fix: the listing now hides the entry and
  the button still purges it.
- **L16. Search's `hasMore` says whether at least 256 unreadable rows match.**
  `search/service.ts:327-337`.
- **L17. Existence and type oracles for a known id**: a caller-chosen `id` on create answers 409;
  `pluginRpcCreate` and the agent's `descriptorOf` answer about type before the ACL; a ticket
  request answers a digest's size, type and state.
- **L18. Knowing a file's SHA-256 is enough to read its extracted text.**
  `containers/text.ts:599-607`. The `file` branch takes an unverified blob reference, the one path
  where a digest is treated as possession. Reported as Medium; rated Low here because someone who
  knows a private file's digest usually has the file. The same claim makes the re-upload compare a
  byte-at-a-time oracle (`blobs/stored-object.ts:87-107`), practical for small files. CONFIRMED.
- **L19. Anyone holding the same bytes changes a file's safety flag and type for every account**,
  and each change touches every container holding it and fires their owners' workflows
  (`blobs/service.ts:373-406`). The unsafe gate therefore holds only against senders with no account.
- **L20. The render result is buffered before its guard runs** (`exports/routes.ts:103-157`), and
  **HEAD on the content route drains the whole object** (`blobs/routes.ts:114-169`, PLAUSIBLE).

Agent and workflows.

- **L21.** The "own" set takes in the Memory document and mirrored containers the assistant did not
  make. There is no bound across runs: "any workflow finished" re-fires itself for ever, and the
  pull budget's escalation to `confirm` is run anyway by an `operate` node. The model name is sent
  as given and never checked against `LLM_MODELS`; no `max_tokens`. A chat's owner cannot stop a
  grantee's turn in it.

Plugins.

- **L22. IMAP authenticates in the clear when STARTTLS is not offered**, the twin of the 17
  September M3, which covered SMTP (`mail/service/imap.ts:207-219`). Only with "IMAP over TLS" off.
- **L23. RocketChat follows redirects with the session headers**, fetches a member's `image_url`
  for any path on the chat server with the session, and downloads a quoted file by id as the
  account (`rocketchat/service/rocketchat/rest.ts:176-200`). The 17 September L20 class, fixed for
  MediaWiki only.
- **L24. Two residues in the mail reader**: SMIL `<set attributeName="href">` is not covered, and an
  SVG anchor's click is not prevented when its `href` does not parse. No script runs. PLAUSIBLE.
- **L25. A mail carrying an existing Message-ID has its attachments added to the stored mail**
  (`mail/service/mirror/filing.ts:287-298`).
- **L26. The SMTP failure text, with the peer's first line, is now written onto the draft**
  (`mail/service/courier.ts:363-392`), which turns the blind host probe of the 7 September M7 into a
  reflected one.
- **L27. A drawing can carry an Excalidraw `iframe` element whose HTML is drawn in a real frame.**
  Opaque origin and the shell CSP confine it to markup, forms and popup links. PLAUSIBLE.
- **L28. The Office renderer's pin moved to 0.89.7 without the review ADR 0225 requires**, in two
  blanket bumps.
- **L29. Phone tab pictures keep a revoked share's rendered content across reloads**
  (`client/src/state/tab-pictures.ts`); dropped on sign-out only.
- **L30. Link claims are read from every readable container**, so a mail account somebody shares can
  claim `mailto:` in the grantee's shell. PLAUSIBLE.

Desktop.

- **L31. The secretless plugin-asset route lets a local client replace the bearer the main process
  reads with.** `origin.ts:210-215`, `origin/forward.ts:158-161`, new in `4a7adc118`. Another
  process with an account on the same instance can have the walk store its rows in the victim's copy
  and the sweep forget the victim's, unsent edits included; with junk it breaks reads. No data
  reaches the attacker. On the phone any installed app can do it. Reported as Medium.
- **L32. `powershell.exe` and `busctl` are run by bare name every two minutes**
  (`network-cost.ts:63, 68`), five days after the 17 September L15 fix for the same class.
- **L33. No permission request or check handler**, so Electron grants camera, microphone and
  clipboard-read to page script unasked. Per Electron's documented default; not run.
- **L34. A `withdraw` whose follow-up read fails is not retried**, and `forgetContainer` misses
  URL-keyed multi-container answers and a large file still being packed.
- **L35. Chromium's own disk cache holds recently viewed content in plaintext beside the sealed
  copy.** PLAUSIBLE; predates September.
- **L36. No Electron fuses**, and the builds are still unsigned (the 7 September H1 remainder).
- **L37. `note:offline {mode: "nothing"}` destroys unsent work with no native confirmation.** The
  class of the left-open L18.
- **L38. The log now takes page console output**, up to 2,000 characters a line, and nothing rotates
  it.
- **L39. Navigation is gated by a string prefix** (`window.ts:194-199`), and there is no
  `will-redirect` guard. See H2. PLAUSIBLE.

Android.

- **L40. The share target reads any URI it is handed**, `file:` paths of Note's own data included,
  with no size bound (`MainActivity.kt:240-287`). One tap then uploads the staged file.
- **L41. `NoteAndroid` is in every frame of every origin**, the office sandbox included; `saveFile`
  writes to Downloads unprompted.
- **L42. Any scheme goes to `ACTION_VIEW`** with no gesture or frame check; the desktop has an
  allowlist.
- **L43. Any keystore error is read as "restored backup" and the data key is replaced for good**
  (`Keys.kt:57-65`). Data loss, not a leak.
- **L44. Bidi override characters survive in saved file names**; the desktop's L12, fixed there only.
- **L45. When the Node process dies the page keeps sending its bearer to a port anyone may bind.**
  PLAUSIBLE.
- **L46. Build**: the keystore and its passwords land in a cached image layer; a release can be
  debug-signed silently outside the Docker wrapper; the Gradle distribution, its dependencies and
  the SDK tools are fetched without a pinned hash.

Deployment and pipeline.

- **L47. Redis runs as root in the cluster**, because the `command:` replaces the entrypoint that
  drops privileges; RustFS has no restrictions either. `docs/STATUS.md` records "no securityContext"
  but not root.
- **L48. Actions are pinned by mutable tag** in the job that holds the key, and `check.yml` has no
  `permissions:` block.
- **L49. Generated secrets are stable only under real Helm.** Under `helm template` or Argo CD every
  render makes a new `AUTH_SECRET`, which logs everybody out and makes sealed credentials unreadable.
- **L50. The first admin's generated password goes to a Job log.**
- **L51. Backups are plaintext, and blob copies are never removed**, so purged content stays.
- **L52. The lockfile gate skips non-registry entries**; there are none today.
- **L53. The gateway's `/api/internal` block matches the gateway's view of the path.** The token and
  address allowlist behind it hold. PLAUSIBLE.
- **L54. In development the eight plugin services listen on every interface.**

## Info: decisions, recorded so they stay decisions

- A snapshot handed to a `view` reader carries the document's whole history (ADR 0110), so text an
  owner deleted before sharing travels with it. Not decoded to confirm.
- An unsubmitted form's typed values and every unsent draft are containers in the room, readable at
  `view`, as text drafts have been since ADR 0025.
- Unsigned plugins update unchecked (ADR 0233); the chart pins every first-party one.
- A first APK install rests on TLS and the session; an update rests on Android refusing a different
  signer. Nothing pins a certificate in the app (ADR 0212).
- The push key is not rotated when a device is removed (ADR 0211).
- The Android keystore key is not bound to user authentication, because pushes are opened while the
  phone is locked.
- ADR 0195 hands the id of a container a reader has just lost to that reader.
- Still open exactly as recorded: 17 September L9, L18, L21; 7 September M9, M10 and L5; 8 September
  L2 and L4. L23 is superseded by M16. The earlier "no install scripts" claim was not accurate then
  or now: eight lockfile entries have one, none new.

## Dependencies

`npm audit`: 21 advisories, 1 critical, 3 high, 17 moderate (15 with 2 high in September).

| Package       | Severity | Where it runs                                               | Fixed release           |
| ------------- | -------- | ----------------------------------------------------------- | ----------------------- |
| `cross-spawn` | critical | build only (electron-builder, cross-env); Windows injection | yes, `npm audit fix`    |
| `ws` 8.22.1   | high     | **production**: server, desktop, Android payload (M18)      | 8.23.x, `npm audit fix` |
| `tar`         | high     | build only (desktop packaging)                              | yes                     |
| `nanoid`      | high     | bundled in the excalidraw plugin; judged not reachable      | no fixed excalidraw     |
| 17 moderates  | moderate | electron-builder chain (11), esbuild under drizzle-kit (4)  | mixed                   |

Gone since September: `lodash-es` and `@vitest/mocker`. Electron is 45.2.3, pinned exactly; whether
that is still the newest patched 45.x was not checked. Base images are supported Debian releases but
referenced by tag, not digest.

## Earlier fixes re-checked

All of these hold after the splits: 17 September M1 (calendar export, on the door it closed — see
M1), M2 (owner-only expunge on `trash` and `emptyFolder` — see M4 for the draft path), M3 (SMTP —
see L22 for IMAP), M4 (nonce pong and the 32 MiB ceiling), M5, L6 and L7 (compaction), M6 (offline
writes queued), M7 / ADR 0195 (the live `unreadable` path — see M10 for the offline half), L1
(passkey re-authentication), L2 and L3 (steer), L4 (trash listing), L5, L8 (catch-up budget — see
L10), L10 (random tickets bound to the plugin), L11 to L17 (desktop downloads, plaintext server,
`clock.ts`, server change, file modes), L19, L20 and L22. From the earlier reports: the 8 September
H1 holds for `containersSince` and `blobFetch` and is narrowed, not refused, for `request` (M6); the
7 September attachment-by-id, passkey-challenge and PAT fixes hold.

Regressed as a class, not as a line: the bare executable name (L32) and the bidi strip (L44) came
back in new files.

## Checked and sound

**Invariant 1.** No self-registration, no password reset route, no device pairing or long-lived
device token; the phone signs in through the same login and refresh cookie. Invitations are
admin-only, single-use and stored hashed. Login, passkey login, refresh and PAT verification each
check `disabledAt`. The public routes are login, refresh, logout, invite redeem, passkey support,
health, plugin assets and the socket upgrade.

**Tokens.** HS256 pinned, issuer checked, four distinct audiences; secrets are looked up by hash or
compared in constant time; no token is in a log line.

**Signed bundles.** Ed25519 over a statement binding the plugin id, the manifest's hash and a hash
per file. A signed plugin is served from the verified copy and nowhere else; no flag or development
switch skips verification; cross-plugin replay is refused; the shell's only dynamic import of server
data is under `/api/plugins/<id>/assets`. `probe` and `disposable` are not in release images.

**Push.** A registration is an FCM token, with no URL to make the server fetch. Google receives four
opaque strings. AES-256-GCM with a random nonce and the key id as associated data. A forged push
raises one fixed sentence.

**Socket.** Every one of the 32 operations is the table entry HTTP registers, with the same schemas
and the actor from the socket's user. Recipients of a push are decided per reader at send time; no
stored row subscription survives a revoke; document subscriptions are revalidated on `aclChanged`
and `moved`. No compression context is shared between connections. The "answered once" ETag is a
hash of the caller's own answer.

**Containers and search.** Every route calls a service that takes the actor; every batch keeps a
verdict per id. Only the owner shares; an `edit` grantee cannot re-share; children take the parent's
owner. Folder filter fields are bound parameters and there are no counts or facets. Part collection
acts only inside the page's own subtree and goes to the trash. Every search candidate passes
`filterReadable` at query time; every `sql.raw` wraps a constant.

**File bytes.** Ticket and PUT both need `edit` on the named container; download, metadata and
range go through `reachable()` per request. Everything outside the inline allowlist is an attachment,
and every blob response carries `CSP: sandbox` and `nosniff`; no way was found to serve an upload as
active content on the app origin. The office frame is `sandbox="allow-scripts"` only, with no
network, fed over a `MessagePort`. There is no server-side media parser. The HTTP hook order is the
September one; the shell CSP gained `frame-src 'self'` and `media-src 'self' blob:` and nothing
looser.

**Agent.** Every operation checks as the acting user. Mail send, chat post, react, edit, mark read,
`interact`, `runCommand`, `formAction` and `submitForm` are not reachable by any agent tool. There
is no generic plugin-RPC operation. There is no HTTP, send-mail or raw-RPC workflow node, and no
step config holds a credential. `write_workflow` always leaves a workflow off.

**Mirrors as renderers.** No `v-html` or `innerHTML` of content anywhere. UIKit is a closed
vocabulary with `http(s)` links only. The mail frame runs no script, has `default-src 'none'`, and
"load images" is a server-side fetch inlined as `data:`. A sealed send cannot be forged from a
draft's config. A socket frame is filed only under its own server.

**Desktop.** `contextIsolation`, `sandbox`, no `nodeIntegration`; no `note:` protocol handler and
argv ignored; the VPN is gone entirely; no bridge handler takes a renderer-named path, spawns or
returns the session; upload bytes never come from a path; the updater dials the configured server
only; every main-process connection goes through the TLS verifier; the database key crosses to its
thread as a `KeyObject`.

**Android.** Only `MainActivity` is exported; no provider, no deep-link filter,
`allowBackup="false"`; every `PendingIntent` is immutable; cleartext only to loopback, no user CAs,
no `onReceivedSslError`; Kotlin and Node talk over anonymous pipes and the data key goes on stdin;
the Node runtime is hash-pinned and runs from the read-only library directory; the debug receiver is
absent from release.

**Deployment.** No private key in the tree or its history. The lockfile has integrity on every
entry and registry sources only. Runtime image stages are non-root and the signing key is a secret
mount, not a layer. No `pull_request_target`, no event text in a `run:`. Chart secrets refuse the
published development values; plugin tokens are files, one per Deployment; RBAC is two accounts with
named resources and no wildcard; only `/api` and `/` are routed; every compose port is on loopback.

## Not verified

Nothing was run on a device, in Electron, in a browser or against Postgres, RocketChat, IMAP or a
cluster. In particular: H1 against the real gateway; H2's WebView cookie and navigation behaviour;
M3's query against Postgres; M9 against rustfs; the timing of M2's cache; model compliance with
injected text (M13, M14); whether GitHub restricts `v*` tags (M16); the chart rendered by Helm,
which is not installed here; whether a fronting gateway buffers request bodies; undici keeping
headers across a redirect; Chromium's handling of SMIL-set `href`; the diff between `@silurus/ooxml`
0.88.0 and 0.89.7; what Loro does with a hostile 8 MiB update; DNS rebinding against the desktop
origin and against `assertPublicUrl`; the merged Android manifest.

## What is left to do

In the order that closes the most:

1. **H1 and M18** together: a length check before the parse, close on a bad pre-hello frame, `ws`
   8.23. Small, and the only finding an outsider can use.
2. **H3, H4, M1, M4, M5** are one decision: a mirror's locator must not be a grantee's to write, and
   a service must not act on an id the platform did not check. The platform rule (reserved action
   names refused; `config` of mirror-made types owner-and-service only) closes most of it at once.
3. **H5** needs the decision ADR 0112 deferred: who a triggered run acts as. M12 and M15 follow it.
4. **H2** before the next APK, with L40 to L42; **M8** needs the server and the app both.
5. **M2 and M3** are each a few lines in the server; M3 also wants a `statement_timeout`.
6. **M16** is settings on GitHub, and should be checked on the repository that actually receives
   tags.
7. The desktop items (M10, M11, L31 to L39) reach people only with a desktop release, which is
   already pending for other reasons.
8. CLAUDE.md §4.5 and `docs/agent/operations.md` say no push exists and no operation turns a
   workflow on. Neither is true today (M12, M15); correct the text or the code.
