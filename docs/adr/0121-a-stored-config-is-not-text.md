# 0121 — A stored config is not text, and a mirror that writes on every pass never stops

- **Status:** accepted
- **Date:** 2026-09-05
- **Follows:** [0069](0069-a-socket-says-which-room-to-read.md) — the socket that turned a change
  upstream into a targeted read, and with it the path by which a service hears its own writes
- **Follows:** [0110](0110-a-transcript-is-a-document-like-the-others.md) — the other rule about
  writes that look free and are not

## Context

A window with **one PDF open and nothing else** made a request a second, indefinitely:
`GET /api/containers/<id>` for the same id, forever, against an instance nobody was touching. The id
was not the PDF. It was a `rocketchat-server` container, and the PDF was a coincidence — the storm
follows the _account_, not the pane.

Underneath it, on the development instance, the RocketChat mirror was rewriting that server container
**and all six of its people about once a second**, with a config that never changed by a single byte.
Every one of those writes is a revision, a `containerChanged` frame to every subscribed window, and a
refetch in each of them. The mediawiki mirror was doing a slower version of the same thing.

Both mirrors already knew not to. Each had a guard, each had a comment saying why — "a pass that
writes on every run is a mirror that triggers itself forever, the loop the wiki mirror was caught in"
— and each guard was spelled:

```ts
JSON.stringify(left) === JSON.stringify(right);
```

**A container's config is a Postgres `jsonb` column, and `jsonb` does not keep key order.** It stores
keys sorted by length and then bytewise. So `serverSettings()` builds `uploads` as `{ allow, deny }`,
the platform hands it back as `{ deny, allow }`, and the two stringify differently while saying
exactly the same thing. The guard was false on **every pass, for every config whose natural build
order was not jsonb's** — which is nearly all of them.

For the people that meant a write per person per pass. For the server container it meant more, because
`main.ts` reacts to `onContainerChanged` on a `rocketchat-server` by running a full pass, and a full
pass ends in the settings write. The write started the pass that made the write. Nothing bounded it
but how long a pass takes.

**It survived 2529 tests.** The fake platform in each mirror's suite is a `Map` of JavaScript objects
and hands a config back in the order it was given, so the comparison the real system always failed was
one the tests could never fail. There was even a test named "leaves a person alone when nothing about
them has changed" — passing, green, and about a system that did not exist.

## Decision

**1. A stored config is compared structurally, never as text.** `sameConfig` in
`@note/plugin-sdk-server` canonicalises key order at every depth and then compares. Array order is
kept, because an array's order is its content; key order is not information and no guard may depend on
it. Both mirrors' `same()` is now that function, as is the `uploads` comparison that was written out
by hand beside it.

**2. A test double for the platform stores what the platform stores.** `jsonbOrder`, exported beside
`sameConfig`, reorders keys the way the column does. Every fake platform writes configs through it, so
a guard that depends on key order fails in the suite instead of in production. The two mirrors' fakes
do this now, and any future one must.

**3. The rule the guards were reaching for, stated once.** A service that listens to a container type
it also writes must write only when something has changed — and "has changed" is a question about
meaning, not about bytes. This is not a tuning knob: the write is the trigger, so a guard that is
wrong in the "changed" direction is not a wasted request, it is an unbounded loop, and its only
visible symptom is that the product feels slow.

## Consequences

Measured on the development instance, a browser sitting on one container with a mirrored RocketChat
account in the tree, and nothing else happening:

|        | requests in 60s | container refetches |
| ------ | --------------- | ------------------- |
| before | 91              | 84                  |
| after  | 7               | 0                   |

The seven are the health poll. The same A/B at the database showed the server container and its six
people going from a write about once a second to none at all.

What is given up is real but small: two configs that differ only in key order are now equal, so a
change that is _only_ a reordering is not written. Nothing means anything by key order, and the
storage does not preserve it, so there is no such change to lose.

`JSON.stringify` equality is still right for values that never went through the database — a
fingerprint of settings assembled in memory, a comparison of two upstream payloads. It is wrong for
anything read back out of a container, and that is the line.
