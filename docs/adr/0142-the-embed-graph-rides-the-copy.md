# 0142 — The embed graph rides the copy, and prefetching is the client's call

- **Status:** superseded by [0135](0135-a-read-is-answered-once-by-whoever-holds-the-data.md), which absorbed it on 2026-09-26; before that superseded by [ADR 0170](0170-the-shell-loads-the-tree-on-demand-again.md) — the edges are no longer computed
- **Date:** 2026-09-08
- **Follows:** [ADR 0141](0141-the-shell-reads-its-own-copy.md), [ADR 0137](0137-containers-are-pushed.md)
- **Supersedes in part:** ADR 0141's "what this does not do yet", which named this as the next decision

## Context

ADR 0141 took container _rows_ off the request path. A container's **body** stayed on it, and so did
the thing that makes a page feel slow: an embed cannot be asked for until the document that embeds it
has been fetched, parsed and rendered, because until then nobody knows it is there.

Measured on the development instance, opening a document with two embeds:

```
  444ms  -> subscribe (the document)
  806ms  editor present
  891ms  -> subscribe (the two embeds)      ← a second wave, after the first render
```

Two round trips where one would do, and on a real link two RTTs rather than two milliseconds. Worse,
the wave carries more than bytes: an embedded drawing needs the **excalidraw bundle**, and nothing
starts fetching it until the embed is discovered. The plugin, not the content, is usually the long
pole.

## Decision

**The server ships the embed edges with the copy. What to do about them is the client's decision.**

`container_reference` is already the platform's mirror of what embeds what, maintained by the
projection pass (§3.3), and it is small: 23 rows across 22 sources on the development instance. So
`sync/containers` gains a `references` array beside `rows`, and `GET /api/containers/all` gains the
same field.

That one addition is enough for a client to answer, before it has imported a single plugin bundle:

- **which containers this document embeds** — from the edges;
- **what type each of them is** — from the copy, which already holds every row;
- **therefore which plugins to start** — `prioritisePluginFor`, which exists;
- **and which documents to subscribe to** — the same `sync/subscribe` it would have sent later.

No new server policy, no round trip, and nothing that requires plugin code to be running. The server
states a fact; the client decides what to do with it.

### Edges are a hint, and correctness never rests on them

A client still discovers embeds by rendering, exactly as it does today. The graph only ever makes
that happen _sooner_. This matters because the edges can be stale in one direction — the projection
reconciles them after a document is written, so a just-added embed may not be in the copy yet — and a
design that treated them as authoritative would draw a page missing whatever the pass had not caught
up with. The cost of a stale edge is a wasted subscribe; the cost of a missing one is nothing at all.

### An edge whose target this reader cannot read is not sent

The obvious leak, and the one the platform refuses everywhere else: answering "gone" and "not yours"
differently tells somebody probing ids which of their guesses were real (`AclService.require`). An
edge names two containers, so it is filtered against the readable set the copy is already built from,
on the target as well as the source. A reader who may see a page but not the thing it embeds learns
nothing here that the page itself would not have told them — the embed renders as the placeholder it
has always rendered as.

Links are not carried: a link is already on the row it belongs to, as `linkTo`.

### How much to prefetch is declared in the manifest, not in plugin code

A plugin says what it wants for its own container types, in its **manifest**:

```
prefetch: "none" | "all"
```

The manifest is in the registry listing, which a client reads _before_ importing any bundle — which
is the whole point. A runtime declaration would be read only after the plugin had been imported and
activated, which is precisely the moment the prefetch was supposed to get ahead of: it would help the
second document opened and never the first. Same expressive power, none of the ordering problem.

`none` is the default and is right for a type whose embeds are usually below the fold. `all` is right
for a page that shows its embeds immediately.

**There is deliberately no `first N`.** It was asked for and it cannot be answered: `placement` on
`container_reference` is `null` for every row in the product and is documented as _"opaque to the
platform; the source plugin decides what it means"_, so nothing outside the plugin knows which embed
comes first. Adding the knob without an order would mean "the first N in id order", which is a
sentence with no meaning to the person waiting. Two honest routes exist if it is wanted later:
plugins begin writing a sort key into `placement`, which makes it declarable; or it becomes a runtime
call, which necessarily comes after the bundle loads and so can only help the second render onwards.

### Content is bounded by a count, and it should be bounded by bytes

A CRDT snapshot is the expensive thing — ADR 0110 measures documents at 602 KB — so `all` on a page
embedding fifty drawings would put megabytes in front of live frames. The push's acknowledgement
pacing (ADR 0137) bounds what is in flight but does not stop it competing with somebody's typing.

This was written as "budgeted in bytes" and is implemented as a **count of twenty**, because the
budget cannot be spent without knowing what things cost: **nothing on the wire says how large a
document is before it is fetched.** The `documents` array on a push frame names the containers whose
content moved and not their size, and a subscription's snapshot arrives as one binary frame with no
announcement in front of it. So the count bounds the damage by the only number available at the
moment the decision is made.

Making it a real budget needs one addition — a size beside each entry in `documents`, or in the
`references` this ADR adds — and is worth doing the day a type other than `document` sets `all`. It
is deliberately not done here rather than approximated: a budget in bytes that guesses at the bytes
is a number that will be wrong exactly when it matters.

## What it costs, and what it is worth

**The edges are small and the query is one.** Per page of the copy: one `select` over
`container_reference` for the page's ids, filtered against a set already in memory.

**The saving is a wave, not an order of magnitude.** About 85 ms on this instance, roughly two round
trips on a real link. It is worth saying plainly because the previous round of work on this path _was_
an order of magnitude — the duplicate copy and the blocking read — and this is not. The larger win is
the irregular one: when an embedded type's plugin is not yet loaded, starting it at 440 ms instead of
at 890 ms saves whatever that bundle costs to fetch.
