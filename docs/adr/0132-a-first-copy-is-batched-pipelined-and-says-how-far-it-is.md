# 0132 — A first copy is batched, pipelined, and says what it is doing and how far it has got

- **Status:** accepted
- **Date:** 2026-09-06
- **Revised:** 2026-09-10
- **Absorbs:** 0133, 0144, 0145, 0146
- **Related:** [0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md), [0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md), [0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md), [0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md), [0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md), [0036](0036-a-containers-text-is-its-plugins-answer.md)

## Context

A first copy under "Everything" ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md)) is the one pass that cannot be made cheap by
knowing what is already held: on a first copy the peer holds nothing, so every filter passes
everything, and it is the pass somebody is watching a progress bar for.

As first built it asked four URLs per container — children, text, blobs, CRDT — which was about
235,000 requests for the development instance's 58,595 containers. Once those were batched it ran at
**112 containers a second**, reported as "this is only about 100/s — in the end I need performance to
be able to sync hundreds of thousands of containers". And the panel said `1204 of 9677`, then
`10111 of 10111` standing still while the copy was still working: every number it had counted what had
already happened, and the facts about which plugin, which phase and which build were in the process
that had them and dropped on the way out.

## Options

- **Carry the copy's reads on the socket as request/response.** Rejected: reads do not need
  correlation, because the rows are _pushed_ ([0103](0103-a-copy-is-filled-once-by-the-acl-and-kept-level-by-pushes.md) §7); correlation exists for writes only
  ([0138](0138-four-container-writes-are-frames-and-an-error-means-nothing-ran.md)).
- **One `GET /api/containers/walk` answering everything per container.** Rejected: it couples a
  platform route to one client's traversal. Per-resource routes compose, and plugin views use them.
- **Stream the whole walk as NDJSON.** The better answer if batches ever stop being enough; not taken
  because the batch routes were four small additions in the catalogue's existing shape. Make that
  change on evidence.

## Decision

### 1. A copy is read in batches

**Four batched read routes, one per resource, capped at `CONTENTS_LIMIT` (100):**

| route                                           | answers                                          |
| ----------------------------------------------- | ------------------------------------------------ |
| `GET /api/containers/children?parents=…&limit=` | a page of children per parent, each `nextCursor` |
| `GET /api/containers/texts?ids=`                | the §5 projection per container                  |
| `GET /api/containers/blobs?ids=`                | the blob listing per container                   |
| `GET /api/containers/crdt?ids=&kind=`           | snapshots, as many as fit in a byte budget       |

They sit beside `/api/containers/batch` and `/api/containers/contents` ([0059](0059-ctrl-f-asks-the-open-container-a-list-of-questions.md)). Four rules
hold across all of them:

- **An id the caller may not read is absent, never refused** — a stranger gets `200 {items: []}`, not a
  403 that would confirm the ids exist.
- **A batched item is field-for-field the single route's answer, plus `id`.** A difference would be a
  copy that quietly disagrees with the server it came from.
- **The CRDT batch answers what fits in `CRDT_BATCH_BYTES` (8 MB) and names the rest in
  `remaining`.** `remaining` is not a refusal; a caller ignoring it copies part of a workspace and
  reports all of it. The budget is checked before each read after the first, so a single huge document
  is always answered.
- **All four are `server` in `store/offline.ts`.** Nothing reads a batch URL back out of the copy.

Blob bytes do not batch; a blob body is the thing itself.

### 2. A batched read batches its lookups

**A route that takes many ids does its lookups once for all of them**, then the per-container work:

- the guard once — `AclService.resolveMany` for a user, `resolveActorMany` for either kind of actor.
  An id absent from the map is one the caller may not read;
- the rows once — `ContainerService.rows`;
- whatever the answer's cache key is made of once — `CrdtService.logPositions`, because
  `TextProjectionService` memoises under `containerId:updatedAt:logPosition` and two of three lookups
  existed to build that key (so a warm cache saved nothing);
- then `TextProjectionService.projectMany`, **eight at a time** — a bounded answer to the burst a
  hundred concurrent plugin-service calls would inflict. The snapshot route stays sequential, because
  its byte budget decides how far down the list to go and a concurrent read cannot be un-spent.

The loop of single-container calls had been 40% of a first copy's wall clock; it was never the plugin
services (an in-process `document` and a real RPC both cost ~3.3 ms). Texts for a hundred documents
went from 318 ms to 93 ms cold and 8 ms warm.

### 3. A first copy is a pipeline

`Backfill.copyEverything` (`store/backfill.ts`):

- **The pager is a producer, the bodies are eight consumers, and a bounded queue (sixteen chunks) sits
  between them.** A page's bodies are fetched the moment the page lands. The bound stops a pager thirty
  times faster than the bodies from holding the whole readable set in memory.
- **A chunk's four requests go out together, eight chunks in flight.** Measured on the whole copy of
  10,111 containers: 20.1 s at four, 13.3 s at eight, 12.7 s at twelve, 13.2 s at sixteen. Eight is the
  knee; past it the server is the limit, and thirty-two requests in flight is a copy the person using
  the app would feel.
- **Projection writes go in statements of 200**, retried row by row if the database refuses one. PGlite
  is Postgres over a message channel: 2,000 upserts one at a time were 327 ms, as one statement 13 ms.
  The batch is only ever an optimisation of the per-row behaviour.

Freshness is decided per container before the batch is assembled, so an interrupted pass still skips
what the copy holds. Discovery always goes to the server; a listing read out of the copy would freeze
the frontier.

### 4. A copy says what it is doing

**Every long-running thing in the desktop app reports what it is doing, and the offline panel draws
it** (`OfflineSection.vue`):

- `ShellSource.report()` — where the shell came from (`server`, `cache`, `bundled`, `development`),
  the build the server declared, whether the stamp matched, files and bytes held, whether a shell was
  refused for needing a newer app, and **counters of what was served this launch, by source** —
  "cached" is a claim about traffic, and those counters are the evidence ([0002](0002-the-desktop-app-is-electron-around-a-local-origin.md)).
- `PluginAssets` — a `phase`, the pass's own arithmetic, the plugin being fetched, and **a row per
  plugin** ([0102](0102-a-plugins-version-is-its-build-and-the-copy-fetches-all-of-it.md)); `GET /api/plugins/bundles` carries `name` for it.
- `Backfill` — a `phase` (`registry`, `changes`, `walking`, `bodies`, `shares`) and the batch it is on:
  "a few batches of up to 100 at once; the latest starts at X", since eight are in flight. `restore`
  reports the container it is pushing. Both clear those fields when the work ends.
- `Outbox.visible()` — label, method, path, state, attempts; **never the payload**, which is
  somebody's message ([0042](0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)).

The panel polls while it is open — every two seconds while something moves, every six otherwise —
because a pass can start at any moment and only polling sees it start.

### 5. A copy in progress has a denominator

**The server sends the total, because only it knows it.** `firstCopy` already materialises the
readable set, so `total` is its **unfiltered** length — a total that shrank as revoked rows were dropped
would make a bar go backwards. It rides `firstCopySchema.total` on the HTTP path and
`syncContainersSchema.total` on every first-copy frame of the push, so a receiver that resumed still
knows the size. The app reconciles both into `BackfillProgress.total`.

- **The numerator is containers finished with**, counted in the body loop, not rows paged.
- **`discovered` is only a fallback denominator**, used when it is genuinely greater than the count.
  With neither, the count is shown alone and **no bar is drawn**.
- The total is a snapshot from the start of the copy; a share granted mid-copy can take the count past
  it. The bar clamps; the count does not.

## Consequences

- A first copy of 10,111 containers went from ~90 s (112/s) to about 8 s (1,268/s warm); a hundred
  thousand is minutes, not a quarter of an hour. Extrapolated, not measured: the largest account here
  holds 16,733. The readable set is cached for five minutes, so a longer copy re-derives it.
- A pass that took ~235,000 requests takes a little over two thousand. That saves round trips and
  authentication, not database work, and does not read faster than the ACL allows.
- Where the time goes now: snapshot exports on the server, and on the client synchronous database
  writes and sealing ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)).
- **IPC fields are optional for ever.** An app older than a field sends nothing and the panel says
  _this app cannot say_ — never zero. **A field added to the IPC answer is copied in three places**:
  the main process, the shell's type, and the literal in `lib/offline.ts`. Missing the third is
  invisible to the compiler and renders as the older-app sentence.
- **Not built:** the walk taking its rows from the push instead of paging `/api/containers/all` a
  second time during a first copy, proposed in ADR 0188 ([0041](0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)). Both still page the
  readable set.

## History

- 2026-09-06 — Long-running desktop work reports phase, subject and per-plugin rows; the panel polls while open.
- 2026-09-07 — Four batched read routes with an 8 MB snapshot budget; carrying them on the socket was rejected, then pushing rows was taken instead (was ADR 0133).
- 2026-09-09 — The server reports the total and the numerator counts finished containers (was ADR 0144).
- 2026-09-09 — The first copy becomes a producer/consumer pipeline; projection writes batched (was ADR 0145).
- 2026-09-10 — Batched routes do their ACL, row and log-position lookups once; projections eight at a time (was ADR 0146).
