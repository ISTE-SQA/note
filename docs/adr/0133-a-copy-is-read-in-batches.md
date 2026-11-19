# 0133 — A copy is read in batches

- **Status:** superseded by [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-07
- **Overtaken by:** [ADR 0137](0137-containers-are-pushed.md) and
  [ADR 0138](0138-container-operations-are-frames-on-the-socket.md) (2026-09-07) — see the addendum below

## Context

Choosing "Everything" for the offline copy set a walk going (ADR 0041) that visited every container
this account can read and asked, for each one:

1. `GET /api/containers/:id/children?limit=200` — the listing, which is also how the walk discovers
   the next level;
2. `GET /api/containers/:id/text` — the §5 projection (ADR 0036), answered by the type's **plugin
   service** for every type whose layout the platform does not own;
3. `GET /api/containers/:id/blobs` — almost always the empty list;
4. `GET /api/containers/:id/crdt?kind=content`, and `kind=tree` for a container with children.

Four requests per container, and it had already been six: a listing carries whole container rows, so
the walk keeps them under their own URLs rather than fetching each one again.

On the development instance — **58,595 live containers** — that is about **235,000 requests** for one
pass. The walk paces itself against the server's own `x-ratelimit-*` headers and leaves a tenth of the
budget for the person using the app, so it never _overwhelms_ an instance; at the default
`API_READ_RATE_LIMIT=30000` a minute it simply runs for about nine minutes at four hundred requests a
second. That is what a first copy looked like from the server's side, and it was reported as exactly
what it is: substantial load, from one desktop app, from one checkbox.

The first pass is where this bites and it cannot be avoided by being cleverer about staleness. ADR
0125 already stopped the walk running except on a first launch, and ADR 0124's document filter already
skips a snapshot the peer holds — on a repeat pass. On a **first** copy the peer holds nothing, so
every filter passes everything, and the first copy is the one somebody is watching a progress bar for.

## Decision

**Four batched read routes, one per resource, capped at `CONTENTS_LIMIT` (100).**

| route                                           | answers                                                       |
| ----------------------------------------------- | ------------------------------------------------------------- |
| `GET /api/containers/children?parents=…&limit=` | a page of children per parent, each with its own `nextCursor` |
| `GET /api/containers/texts?ids=`                | the §5 projection per container                               |
| `GET /api/containers/blobs?ids=`                | the blob listing per container                                |
| `GET /api/containers/crdt?ids=&kind=`           | snapshots, **as many as fit in a byte budget**                |

They join `/api/containers/batch` and `/api/containers/contents`, which already existed for the same
reason one step down: those serve a _screen_ that needs many containers at once (ADR 0059), and these
serve a _copy_.

Four rules hold across all of them.

**An id the caller may not read is absent, never refused.** The same rule `children` follows: the
answer must not disclose that an id exists. Each route makes the same per-container permission check
the single route makes — batching is not a door around the ACL, and the integration tests assert a
stranger gets `200 {items: []}` rather than a 403 that would confirm the ids.

**A batched answer is field-for-field what the single route answers**, plus an `id` saying which
container each item is. This is not a nicety: the walk writes each item into the copy under the
**single route's URL**, because the copy is keyed by the URL the shell asks with (ADR 0041, 0108) and
the shell has never heard of a batch. A difference between the two shapes would be a copy that quietly
disagrees with the server it came from.

**The CRDT batch has a byte budget and says what it skipped.** Snapshots are the bulk of what a copy
weighs, and a hundred of them in one JSON body is how a batch route becomes the enormous response it
was meant to prevent. So it answers what fits in `CRDT_BATCH_BYTES` (8 MB) and returns the rest in
`remaining`, which is a suffix of what was asked for. Most batches are a hundred empty or tiny
documents in a few kilobytes; a folder of long documents degrades smoothly towards one-per-request.
`remaining` is **not** a refusal, and a caller that ignored it would copy part of a workspace while
reporting that it had copied all of it. The budget is checked _before_ each read after the first, so a
single enormous document is always answered rather than becoming an id that can never be asked for.

**All four are `server` in `store/offline.ts`.** Nothing ever reads a batch URL back out of the copy —
what the walk keeps is the per-container URLs — so classifying them `copy` would be precisely the
fault that table exists to catch: a route declared copyable that nothing writes, which is an
unconditional 503 wearing the words "not copied yet".

## Consequences

**Measured, on 121 containers in the walk's own suite: 17 requests, against about 485 before.** For
the development instance's 58,595 containers a pass goes from ~235,000 requests to a little over two
thousand.

**What this saves is round trips, not database work.** The server does the same per-container work
inside each loop and makes the same per-container permission check. What goes away is the request, the
authentication, the rate-limit token and the round trip around each one — which over a tunnel or a
VPN, which is how a desktop app usually reaches its instance, is nearly all of the elapsed time. It is
not a way to read faster than the ACL allows, and it does not make a slow instance fast.

**The text batch is a hundred plugin-service calls in one request.** Batching the wire does not batch
those. They are made sequentially rather than with `Promise.all` for exactly that reason: a hundred
concurrent calls out of one request is a burst inflicted on a service with no say in it.

**Blob bytes do not batch and did not change.** A blob body is the thing itself, fetched under the URL
`lib/blobs.ts` builds. The parallelism that used to come from visiting twelve containers at once moved
into the byte fetches, so a folder full of files is no slower than it was.

**Resumption survives.** Freshness is decided per container _before_ the batch is assembled, so a pass
that stopped half way still skips what the copy holds and asks only for what it needs — the property
ADR 0041's `fetch` gave a single body, hoisted one level up.

**Discovery still always goes to the server.** A listing read out of the copy makes the walk blind to
anything created elsewhere since, so the frontier stops moving and the pass reports `done` with a full
bar. The copy remains the _fallback_ when a batch does not land, per parent, exactly as it was for a
single listing.

## Alternatives considered

**Carry it on the WebSocket, pushed by the server.** Asked, and declined for the second time — the
first was 2026-09-05, about the shell's ordinary reads. The socket is a pub/sub and event stream: its
message union has no request/response correlation at all, so a read path on it means inventing
correlation ids, cancellation, backpressure and status codes that HTTP already has. Worse for this
case specifically, there is **one ordered stream**, and in the desktop app it is terminated by the
gateway in the main process (ADR 0042) and carries every document's CRDT deltas. Putting a bulk
transfer of the whole workspace in front of those would make typing stutter for the length of the
copy — the walk's HTTP requests are on other connections and cost the live socket nothing today.

### Addendum, the same day

The first alternative was taken after all, and it is worth recording _why the answer changed within
hours_ rather than quietly reversing it. Two of its premises did.

- "The message union has no request/response correlation at all, so a read path on it means inventing
  correlation ids, cancellation, backpressure and status codes." True, and the cost was mispriced
  because it was being charged to reads. Reads are not on the socket even now: they are answered from
  the client's own store (ADR 0135), so the push carries **rows nobody asked for** and needs no
  correlation of any kind. Correlation was built later, for writes (ADR 0138), where a write is small
  and the id has an obvious owner.
- "There is one ordered stream, and putting a bulk transfer in front of the CRDT deltas would make
  typing stutter." The real objection, and it was answered with a number rather than an argument:
  the push waits for the peer to acknowledge each frame (ADR 0137), so what can sit in front of a
  keystroke is one batch. `grep bufferedAmount packages/` returned nothing at all when this ADR was
  written, which is the honest reason the risk looked unbounded — and the first answer to it, a
  `bufferedAmount` ceiling, turned out on measurement to bound nothing at all, so this objection
  deserved rather more credit than the first rebuttal gave it.

The batch routes this ADR added are not wasted: they remain what a plugin view asks when it needs the
same four things for a page of hits, and they are what a copy filled over HTTP still uses.

**Stream the whole walk as NDJSON from one route.** Genuinely attractive: one request, resumable by
cursor, the server pushing progressively with backpressure from TCP and no big body buffered anywhere.
It is the better answer if the batch sizes here ever stop being enough. It was not taken now because
the batch routes are four small, testable additions in the shape the catalogue already has, and this
one is a new kind of route with its own resume semantics — the change is worth making on evidence
rather than in the same step that removes two orders of magnitude.

**One `GET /api/containers/walk` answering everything the walk wants per container.** Rejected: it
couples a platform route to one client's traversal, cannot be reused by anything else, and would have
to be classified and versioned as a unit. Per-resource routes compose, and three of these four are
plausibly useful to a plugin view that needs the same thing for a page of hits.
