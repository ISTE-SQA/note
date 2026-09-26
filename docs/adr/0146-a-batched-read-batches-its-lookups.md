# 0146 — A batched read batches its lookups

- **Status:** superseded by [0132](0132-a-first-copy-is-batched-pipelined-and-says-how-far-it-is.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-10
- **Follows:** [ADR 0133](0133-a-copy-is-read-in-batches.md),
  [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md),
  [ADR 0139](0139-a-read-costs-what-you-can-see.md),
  [ADR 0145](0145-a-first-copy-is-a-pipeline.md)

## Context

ADR 0133 turned four requests per container into four requests per hundred, and it was measured as a
saving of two hundred thousand requests on a copy. It saved the round trips from the machine copying
and **left the work on this side exactly as it was**: both batched read routes were a `for` loop
calling the single-container path once per id.

That did not show up until ADR 0145 made everything around it fast. Then it was 40% of the wall clock
of a desktop first copy, and the cause was the same in both routes — the lookups every container's
answer needs _before_ the work begins:

|                             | per container, in series                                            |
| --------------------------- | ------------------------------------------------------------------- |
| `GET /api/containers/texts` | an ACL walk to the root, the container's row, the CRDT log position |
| `GET /api/containers/crdt`  | an ACL walk to the root, the container's row                        |

Measured on the development instance: **2.91 queries and 3.3ms per container** for the text route,
**2.47 and 2.4ms** for the snapshot route.

Two things about the text route make the point sharper than a round-trip count would.

**A warm cache saved nothing.** `TextProjectionService` memoises a projection under
`containerId:updatedAt:logPosition` — and two of the three lookups exist to build that key. Twenty
identical requests for the same hundred documents cost 329ms each, the same as the first one cold.

**It was not the plugin services.** The loop was deliberate, and the reason given was a real one: "a
hundred concurrent plugin-service calls out of one request is a burst this route would be inflicting
on a service that has no say in it". But a `document`, whose text never leaves the process, cost
3.2ms, and a `rocketchat-message`, which is a genuine service RPC, cost 3.4ms. The burst was never
what the loop was buying.

The evidence that the serialisation was the whole cost: the same hundred containers, asked for as one
request, took 318ms; asked for as ten concurrent requests of ten, 45ms.

## Decision

**A route that takes many ids does its lookups once for all of them.** Concretely:

- The guard is asked once — `AclService.resolveMany` for a user (a level-at-a-time frontier walk,
  ADR 0139) and `resolveActorMany` for either kind of actor. This is the same verdict `require`
  gives, from the one place that rule lives; an id absent from the map is one the caller may not
  read, which is what every one of these routes already did with a refusal.
- The rows are read once — `ContainerService.rows`.
- Anything else the answer's _key_ is made of is read once: `CrdtService.logPositions` for the two
  layouts whose projection cache is keyed exactly.
- Only then, the per-container work: `TextProjectionService.projectMany` derives eight at a time, and
  the snapshot route stays one at a time because its byte budget decides how far down the list to go
  and a concurrent read cannot be un-spent.

Eight, not a hundred: the original concern about a burst was answered rather than dismissed.

## Consequences

A first copy of the development instance's 10,111-container account, five consecutive copies after a
server restart (the first is cold in every cache there is):

|                             | cold      | then |      |      |          |
| --------------------------- | --------- | ---- | ---- | ---- | -------- |
| a loop of `project()`       | 513/s     | 540  | 752  | 695  | 677      |
| texts batched               | 623/s     | 868  | 1036 | 1101 | 1073     |
| texts and snapshots batched | **823/s** | 1182 | 1175 | 1225 | **1268** |

The routes themselves, for a hundred documents: texts 318ms → 93ms cold, **8ms** warm; snapshots
213ms → 219ms cold, **7.6ms** warm.

**The bound on a batch is now a bound on the first copy's memory, not on its speed.** A hundred ids
is a hundred rows held for the length of one request, which is what it always was.

**A refusal is still silence.** Both routes answer for what the caller may read and say nothing about
the rest — the same shape ADR 0133's tests pin, and the tests that pin it fail if the row map is
bypassed with an unguarded read.

**Where the time goes now**, on the same copy: the snapshot exports and — for the first time — the
_client's_ own half. The desktop copy spends about half its wall clock inside synchronous SQLite
writes and AES sealing, which was invisible while it overlapped with waiting for the server.
