# 0103 — The "Everything" walk copies this instance and does not pull from anyone else's

- **Status:** accepted
- **Date:** 2026-08-30
- **Implements:** [ADR 0041](0041-the-local-copy.md) — the local copy is a sealed cache of what the
  server answered, and "Everything" is a walk that asks for the same URLs the client would
- **Touches:** [ADR 0035](0035-what-the-agent-may-do.md) — what the assistant may reach for, and the
  budgets behind it

## Context

ADR 0041 decided the shape of the local copy and said what "Everything" means: **a walk that asks for
the same URLs the client would, not a special export.** The setting shipped with three values, the
store was built to receive the walk, `store.ts` referred to a `Backfill` class by name and kept a
`meta` table described as "the backfill's watermark".

There was no such class. Choosing "Everything" turned eviction off and did nothing else, so the copy
still filled only from responses that happened to pass through the proxy. Reported on 2026-08-30 by
somebody who chose it and watched nothing happen; measured as 100 rows and 12,093,215 bytes,
unchanged over a minute of sitting still. The label promised "Every container this account can read,
with no limit — so the server being down does not stop you", and none of it was true.

That is the easy half. The hard half is what a walk is allowed to ask for, and it only becomes visible
once you have one.

## The decision

**The walk copies what this instance already holds, and never causes it to hold more.**

Per container: its row, its children (every page), its §5 text projection, the blobs it references,
and its CRDT snapshot. Plus the plugin registry. Every one of those is answered by the platform out of
its own database and object store.

### What it must never touch, and why

Several container types are **mirrors of systems outside Note**, filled lazily: a MediaWiki site holds
the pages somebody has actually read, a RocketChat room the messages somebody has actually scrolled
to, and the rest is upstream behind `mirror`, `refresh` and the plugins' own `search`. Those endpoints
exist and a walk could call them.

It must not. Copying an instance onto a laptop and _growing_ an instance are different operations, and
only one of them was asked for. A checkbox about disk space that quietly pulled somebody's entire wiki
into Note — with no budget, no consent and no one watching it happen — would be the clearest possible
violation of the rule ADR 0035 draws around fetching: a pull is something a person or the agent asks
for, bounded, and never a side effect of a setting about storage.

So the walk's URL list is closed and deliberately small, and the one endpoint on it that reaches a
plugin at all is the text projection — which is defined not to fetch. RocketChat's `toText` says so in
as many words: _"A projection that quietly fetched would be a background job with no budget behind a
read."_ A mirrored thing is therefore copied exactly as far as it has been mirrored and one message no
further, and `packages/desktop/test/backfill.test.ts` fails if any path the walk asks for ever matches
`mirror`, `refresh` or `search`.

### Rate: what the server says, not what this file guesses

Every answer carries `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`, so the
walk spends what is actually there rather than a constant somebody picked. It bursts — six requests
in flight, no gap beyond a 50/s floor — until the budget is down to a reserve of a tenth of the
limit, then waits out the window and goes again. A `429` is still obeyed, as the backstop for a
bucket shared with another window.

The reserve is the whole of the politeness. The limiter is keyed by address **and bearer** and this
walk carries the window's own, so it spends the same budget the person using the app spends; leaving
a slice means a copy in progress never makes the app it runs inside fail to open a container.

**`API_RATE_LIMIT` is therefore the knob**, and it is the operator's. On the 600 a minute of a
default instance the walk covers about 130 containers a minute; an instance with tens of thousands of
them and a server that is not weak should raise it, and the copy speeds up proportionally with
nothing changed here. That is the right place for the decision: only the operator knows what their
server can take.

A first draft paced itself at a flat four requests a second — about 40% of the default budget — and
was reported, correctly, as "incredibly slow": at six requests per container that is one container a
second, for a few kilobytes of JSON.

### Four requests a container, not six

A listing carries whole container rows in exactly the shape the single-container route returns, so
the walk **keeps them under their own URLs** instead of asking for each one again; and a container
the server says has no children has no tree document to fetch. On a hundred thousand containers that
is two hundred thousand requests not made.

### Resumed by restarting, not by a saved frontier

A pass skips what the copy already holds and is still fresh, and **answers those skips out of the
copy** rather than returning nothing — which is what keeps the walk complete after an interruption. A
pass that stopped half way left the top of the tree stored; if a skip returned nothing, the next pass
would lose the child ids in those listings and never reach the part that was never copied. Reading the
held listing costs one unseal.

The watermark the store's `meta` table was built for now has its first writer: the time a pass last
ran to the end. A pass that finished in the last six hours is not started again.

### The snapshot goes into the peer, not into the cache

`GET /api/containers/:id/crdt` is fetched and then **applied into `LocalDocuments`** rather than kept
as a response. Nothing reads that URL — documents reach the shell over the socket and, offline, out of
the peer (ADR 0042) — so a stored copy of it would be a row nothing would ever ask for.

### Amended 2026-09-01 — the walk could not fetch a single one of them

Both halves of the paragraph above were the intent and neither was the behaviour.

`GET /api/containers/:id/crdt` was `requirePluginService` (ADR 0036), on the reasoning that a browser
has the document over the sync socket and no business with somebody else's bytes. The first half of
that is true; the second half was too wide by exactly one caller. **The walk carries the window's user
bearer** — it has no credential of its own, which is why it is considered on a timer until a window
has signed in — so every snapshot request on the instance was answered `401 Invalid service token`.
`Backfill.document` swallowed a non-200 with a bare `continue`, and `Backfill.request` had already
flattened every status to `undefined` before it got there, so the pass reported itself `done` with a
full bar. The copy held every row, listing, projection and blob on the instance and **not one
document**. Reported by somebody who chose "Everything", waited for it, went offline and opened a page
they had not opened before: an empty document, which is the precise failure this setting is bought to
prevent.

Nothing was in a position to notice. The desktop suite drives a fake server and the fake answered
`200`; the server suite exercised the route with a service token, the credential that always worked.

So the route is now `requireUserOrService`, with `requireActor(…, "view")` deciding what each may
read. This gives a user nothing they did not have: `ws/sync.ts` hands the same bytes to anyone
`acl.resolve` answers for, so it is the same door with the same guard on it. Writing is untouched and
stays a service's alone. Subscribing per container over the socket was the alternative and is the
wrong shape — the walk wants each document **once**, and a subscription is a standing relationship
this process and the server would then both hold for every container on the instance.

And the second half: `warm` kept every answer, snapshots included, so the bytes went into the peer
_and_ into the response cache — base64, a third larger than the copy that is actually read, under a
URL nothing asks for. `warm(path, { keep: false })` is what the paragraph above always claimed.

The watermark is versioned as a result (`backfill.walk`). A watermark is a claim about a walk and is
only worth what that walk was fetching: every installation carrying version 1's holds a copy with no
content in it, so it is treated as no watermark at all and the next launch walks again. Otherwise
somebody who had already chosen "Everything" and already waited would install the fix and wait up to
six hours more.

A refused snapshot is now said out loud once per pass — "the server will not give this copy its
documents; containers will open empty offline" — because a walk that cannot fetch documents is
otherwise indistinguishable from one that worked.

## Consequences

- **"Everything" now costs what it says it costs.** It was free because it did nothing; it now
  downloads every blob the account can read. That is the setting working, and the settings line says
  what it is doing while it does it.
- **A pass is visible, as a quantity.** `note:offline` carries the walk's progress and the section
  polls it while it runs, because pushing it would need a bridge method and therefore a raised
  `nativeContract` — a new installer for every client — to save a poll while one panel is open. The
  panel draws it as a bar of containers finished over containers discovered, beside the outbox's own
  bar for what is still going the other way: both are quantities, and the first version of this said
  them in prose, which is the one shape a quantity cannot be read in.
- **There is no "paused" state.** A pass that ends early ends for a reason somebody can act on — no
  signed-in window yet, the setting changed, the app closing, the rate limit — and every one of them
  is now carried with the state and shown. "Paused after 134 containers", which is what the first
  version said for all four, is not a thing anybody can do anything about.
- **The copy is only as current as the last pass**, plus whatever ordinary use has refreshed. A pass
  re-fetches anything older than a day and runs at most every six hours.
- **A new endpoint worth copying is a change here**, and one worth _not_ copying is a change here too.
  The list is closed on purpose: the next person to add a route that pulls from upstream should have
  to decide, in this file, whether the walk may call it.
