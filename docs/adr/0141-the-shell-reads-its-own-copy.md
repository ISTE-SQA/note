# 0141 — The shell reads its own copy

- **Status:** superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26; before that superseded for the shell by [ADR 0170](0170-the-shell-loads-the-tree-on-demand-again.md)
- **Date:** 2026-09-08
- **Follows:** [ADR 0135](0135-a-container-read-is-a-query.md),
  [ADR 0136](0136-a-first-copy-is-asked-of-the-acl.md), [ADR 0137](0137-containers-are-pushed.md),
  [ADR 0138](0138-container-operations-are-frames-on-the-socket.md)
- **Supersedes in part:** ADR 0137's lazy application — a pushed row is no longer dropped for
  belonging to a level nobody has expanded

## Context

Three ADRs took container reads off HTTP and one of them says so in the present tense.
`ws/requests.ts` opens with it:

> Reads stopped being requests when the client grew a store of its own (ADR 0135, 0137), which left
> the shell holding two transports for one conversation.

**That is true of one client.** The desktop main process grew the store: it sends `containersSince`,
fills a real `container` table, and answers `/api/containers/:id`, `/children`, `/batch` and `/roots`
from rows (ADR 0135, classified `model` in `store/offline.ts`). The browser grew nothing. It receives
the same push frames and then **throws most of them away** — `applyPushed` drops any row whose parent
is not expanded — so `containersById` is a cache of what has been looked at, not a model.

So the shell still asks. Four of the forty container routes in the catalogue are on the socket, and
all four are writes:

```
socketWriteOps = [containerCreate, containerUpdate, containerMove, containerDelete]
```

Every read the shell performs is a `fetch`: `containerRoots` for the top level, `containerChildren`
for every expand, `container` for anything reached by id, `containerBatch` for anything that might
not be there. What that costs, in the order the faults were found:

- **The start page asks about sixteen containers on every mount.** Its shortlist is ids
  (`state/recents.ts`), so a container opened last week and not since is one this window has never
  listed. Sixteen `GET`s, and the ones that have been deleted or unshared are sixteen 404s in the
  console — for which the shortlist is never pruned, so they repeat for the life of the browser
  profile. This is what prompted the change.
- **A read that legitimately finds nothing is an error status.** `AclService.require` answers "gone"
  and "not yours" identically and with a 404, deliberately, so that guessing ids tells nobody which
  guesses were real. The consequence is that ordinary states of a product with sharing in it — a link
  to something not shared with you, an embed of a page you cannot read — arrive as red lines a person
  can see and cannot act on. `findContainer` exists to route around that through the batch door, and
  it is a workaround for a read path that should not have been a request.
- **A reconnect is a burst at the worst moment.** `refreshAll` batches every orphan the window holds
  and sends it the instant the socket comes back, in front of the frames the server is about to
  replay.
- **A level is paged, and the pages are the client's problem.** `PAGE = 500`, cursors per parent,
  `hasMoreChildren`, and a forced reload that replays every page a level had.

None of that is true on the desktop, which has had the answer since ADR 0135. The shell is the client
that did not get it.

## Decision

**The shell asks for the same first copy the desktop asks for, and container reads become lookups.**

One frame on connect, from the browser this time:

- client → `sync/containersSince { since }`;
- server → `sync/containers { rows, removed, documents, watermark, complete }`, repeatedly.

Nothing on the wire changes. The frames, the ACL-scoped scan behind `since: 0` (ADR 0136), the feed
behind a watermark (ADR 0124), the backpressure (ADR 0137) and the server's choice between the two
are all already there and already carry a second caller. What changes is that the browser is now one
of them.

### The store becomes complete, so the reads have nowhere to go

`applyPushed` stops filtering. A row this account may read is held, whether or not anything is drawn
from it, because that is what makes the map a model rather than a cache — and with the whole readable
set in hand:

| was                                                           | becomes                                             |
| ------------------------------------------------------------- | --------------------------------------------------- |
| `loadRoots` → `GET /api/containers/roots`                     | the held rows with no parent                        |
| `loadChildren` → `GET /api/containers/:id/children`           | the held rows whose `parentId` is that id           |
| `ensureContainer` → `GET /api/containers/:id`                 | `containersById.get(id)`                            |
| `findContainer` → `GET /api/containers/batch`                 | `containersById.get(id)`                            |
| `refreshAll` on reconnect                                     | the catch-up, which is the same question asked once |
| `ContainerListing` → `GET /api/containers/:id/children`       | the same filter, order and keyset, over the map     |
| `ctx.containers.children` and `.many`, handed to every plugin | the same, in the route's own shape                  |

The tree's ordering is `compareSiblings` from `@note/container-model`, which is what the server sorts
by and what the push already places rows with. A **listing** is the harder half, because it is ordered
by whatever the reader chose and may be filtered by what they typed: `listChildrenPage` applies the
rules `ContainerService.children` applies in SQL — the fractional index by default, a title read
through a link so that a category of links is not ordered by the empty string each of them stores, a
filter whose `%` is a character somebody typed rather than a wildcard, and a keyset whose tie-break is
the id in whichever direction the order runs.

Its one inexactness is worth stating rather than discovering. Postgres orders text under the
database's collation; this orders it under the browser's. They agree on ASCII and can differ on
accents and case. That is acceptable **because nothing pages across the two any more** — the copy is
the only source, so an order need only be stable and sensible, not identical to a server's — and it
does not apply to the default, whose column is collation `C` and therefore byte-for-byte reproducible.

The ACL step has no counterpart on this side and needs none: the copy is what this account may read,
so a child the server would have filtered out is a child that never arrived. `matchedWithinReach`,
which drops a link from a search when its target is out of reach, falls out for the same reason — such
a link has no displayed title here, and an empty title matches no query anybody typed.

**A container that is not in the map does not exist for this reader**, and that is now a statement the
client can make rather than a guess. It is the same statement the server would have made, arrived at
without a request and therefore without a status code: absence, not 404. The three call sites that
went the long way round through the batch route to avoid an error status no longer have anything to
avoid.

### Lazy loading was a consequence of paging, and goes with it

`expanded` stays — it is what the person opened, and it belongs to the sidebar. `loadedChildren`,
`nextChildCursor`, `childPages`, `hasMoreChildren`, `loadMoreChildren` and `PAGE` go: they exist to
track which parts of a level have been fetched, and there are no parts any more. A level is a filter
over a map, and it is complete the moment the copy is.

`complete` is kept and gates exactly one claim: **that a level shown as empty is empty**, rather than
not copied yet. Until it arrives the tree draws what it holds — rows land in id order, which is
roughly creation order, so ancestors mostly precede descendants — with the top level pending.

### The export shell is the one reader that still asks

A render token is scoped to one container, and `refuseIfScoped` refuses `containersSince` outright
rather than narrowing it: the frame is the readable set by construction, so there is no smaller
version of it to hand to code that holds a credential on purpose. That is right and it stays.

So `ExportView` keeps an HTTP read for its one container, and it is now the **only** place in the
shell where reading a container is a request — one call site, `ensureContainer`, reached only when
`welcome` carried a scope. It is worth being plain about the shape that leaves
behind: the store has two modes, and which one applies is decided by the principal, not by a
preference. A scoped connection never asks for a copy and never receives one; it holds the single row
it fetched.

### The routes stay; the shell stops using them

`GET /api/containers/*` is not removed and must not be. It is what plugin services call with a scoped
service token, what the desktop's backfill walk fetches, and what the export shell reads. Deleting the
shell's use of a route is not deleting the route, and the catalogue is unchanged by this ADR.

### What this does not cover

**Documents are not rows.** `containerContent`, `containerContents`, `containerText`, `containerTexts`
and `containerCrdt` read a container's _body_, which reaches a client over the sync channel as a CRDT
and out of the local peer with no server (ADR 0042). They are a different subject with a different
transport and are left exactly where they are.

**Computations the server owns stay the server's.** Sharing, ACL, trash, purge, search, mirror,
export, embed checks and secrets are all reads whose answer is not a row this account holds — most of
them are about other people — and none of them belongs in a copy. They are HTTP, they are not hot, and
ADR 0138's argument against widening the socket's door applies to them unchanged: _an allowlist, not
a bridge_.

### The copy's two halves overlap

A page of a first copy is a recursive ACL scan — about 245 ms of server time for a thousand rows on
the development instance (ADR 0139) — and sending one is a socket waiting for the peer to acknowledge
each frame (ADR 0137). Neither half needs the other: the cursor for the next page is carried by the
page that just arrived. Awaited one after the other they added up, so an account with ten thousand
readable containers paid ten scans **plus** ten rounds of frames and acknowledgements.

**The next page is now read while the current one is being sent**, so a copy costs the larger of the
two rather than their sum. One page ahead and no further: two would be a second scan's worth of rows
held for a client that may be about to stop acknowledging, which is the case the pacing exists for.

## What it costs, measured

Written first as an estimate and then run against the development instance that has the data —
63,294 live containers, 10,073 readable by the account asked about, which is the instance ADR 0139
measured the scan on. A reload of the shell, socket frames timed from the browser:

|                                   |                                            |
| --------------------------------- | ------------------------------------------ |
| rows in the copy                  | 10,107, in 51 frames                       |
| on the wire                       | 5.0 MB                                     |
| copy level after                  | 1.5 s from `welcome`                       |
| JS heap, after GC, before / after | 21.5 MB / 52.4 MB — **31 MB for the copy** |
| main-thread stalls applying it    | 257 ms, in three pieces, worst 148 ms      |
| a 143-message room, first message | ~1.0 s after navigation, copy included     |

**The heap is five times the estimate this section first carried** — about 3 KB a row rather than
600 bytes, because a row in a reactive `Map` is the DTO, its proxy, and the index entries around it,
not the JSON. It is a third of a browser tab's baseline here and well under what the plugin bundles
already cost, and it is still the number to watch: it is proportional to the account and to nothing
the person is looking at.

**And "proportional to the account" includes every mirrored message.** A `rocketchat-message` is a
container, a child of its room, and the mirror's manifest says a room may be pulled _in full_ from
its context menu, deliberately. 1,185 of them are in this copy; a company RocketChat pulled in full
is the case that stresses this design and the one it has not been run against. The desktop already
downloads exactly this set, so the shape is not new — the browser having no disk to put it on is.

**The stalls were 679 ms before the level index stopped scanning the whole map** to find one parent's
children (`rebuild`, O(n) per touched parent per frame). A CPU profile of what remains is flat — no
single function above 0.6% of samples — so the rest is the ordinary cost of ten thousand reactive
writes and the sidebar redrawing as rows land, in pieces the push's own frame size decides.

**Every window pays it, where the desktop paid it once per machine.** Two tabs on the same account
are two copies. That is the price of the browser having no place to put one.

## What this does not do yet

**A container's own contents are still fetched when it is opened.** The copy carries the rows; the
CRDT documents behind them are subscribed to one at a time, as a view mounts. So opening a document
that embeds four others is still four subscriptions issued after the first one has rendered and
discovered what it points at — the shape this ADR removed for rows, still in place for bodies.

The server can already know better: `container_reference` records what embeds what, and a subscribe
frame names the container being opened. The obvious next decision is that subscribing to a container
pushes the documents and file listings of what it embeds, one level deep, without being asked —
turning a chain of round trips into one. That is a separate ADR because it touches the sync channel's
subscription model rather than the container read path, and because "one level deep" is a policy that
wants measuring rather than asserting.

## Consequences

- `state/recents.ts` needs no fetch to be drawn, and the start page's sixteen requests per mount stop
  existing rather than being fixed. What is left of that fault is a shortlist that is not keyed by
  user, which is its own small change and not this one.
- `applyPushed` is the only writer of the tree, so a row arriving because somebody else moved it and a
  row arriving because this window asked are the same code path — which ADR 0137 wanted and could not
  have while the map was a cache.
- The two clients are one shape. `store/offline.ts` classifies `container`, `containerChildren`,
  `containerRoots` and `containerBatch` as `model` because the desktop answers them from rows; the
  shell now answers them from rows too, and the classification describes both.
