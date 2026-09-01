# 0107 — A double may model the network, not the platform

- **Status:** superseded by [0108](0108-the-platform-has-a-declared-surface-and-two-backends.md)
- **Date:** 2026-09-01
- **Superseded:** 2026-09-01 — it named the test doubles as the defect when the defect is that the
  seam ADR 0039 already created has no declared surface, and it argued from "the browser is the
  primary deployment", which is not true: the desktop app is. The evidence here stands and is carried
  forward; the decision does not.
- **Touches:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the desktop app is a local
  origin, and the copy is keyed by the URL the shell asked with
- **Touches:** [ADR 0041](0041-the-local-copy.md) — the local copy is a sealed cache of what the
  server answered
- **Touches:** [ADR 0103](0103-the-everything-walk-copies-and-does-not-pull.md) — the walk asks for
  the same URLs a client would

## Context

Three bugs shipped from one place, and the third is what forced this record.

| Date       | The double said                   | The platform said                                       | What the user saw                                    |
| ---------- | --------------------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| 2026-08-31 | `/children` answers with no query | the shell sends `?limit=200`, plugin views `?limit=500` | a directory offline: "cannot load"                   |
| 2026-08-16 | `updatedAt` never changes         | it changes on every write                               | nothing — the test passed with the guard **removed** |
| 2026-09-01 | `GET /:id/crdt` answers `200`     | `401 Invalid service token`                             | every never-opened document, blank                   |

Each was found by a person using the product, and in each case the suite that owned the behaviour was
green — not by accident, but because the thing it was measured against had been written by the same
hand as the code, at the same time, from the same belief.

The surface this is drawn from: **117 hard-coded `/api/…` paths across eight files** in
`packages/desktop/test/`, each with a hand-written response beside it, standing in for a platform that
is a `npm run dev` away.

### Two defects, and only one of them is about testing

**The URL is a cache key, and two implementations decide it.** `LocalStore` is keyed by
`pathname + search` — that is ADR 0041's design and it is a good one, because it makes "what the copy
holds" and "what the shell will ask for" the same question. But the string is built twice: the shell
builds it in `packages/client/src/lib/api.ts` (81 request methods), and the desktop's main process
builds it again in 39 places. They are the same strings today by coincidence and by comment —
`backfill.ts` carries one promising it matches `lib/blobs.ts`. Three ways to write the same request:

```
client : ?after=a+b%2Fc&limit=200      URLSearchParams
desktop: ?after=a%20b%2Fc&limit=200    encodeURIComponent
order  : ?limit=200&after=x   against   ?after=x&limit=200
```

A row written under the wrong one of those is not an error. It is a miss: the copy holds the bytes,
the shell asks a question the copy has never heard, and the answer is "there is nothing here" — which
is exactly what "cannot load its contents" and "an empty document" both are. **No test fixes this.**
It is a missing abstraction, and the first bug in the table is what it costs.

**The doubles model the platform, and nothing checks them against it.** Worth noticing that the plugin
services do not have this problem in the same shape: `packages/plugins/mail/test/platform.ts` fakes
the **typed** `PluginServiceClient`, so it cannot get a URL wrong and a schema change breaks the
build. The desktop fakes the HTTP wire.

The tempting conclusion is that the desktop should move up a level too, and it is wrong. HTTP **is**
the contract `LocalOrigin` implements: it is a proxy, the store is keyed by the wire format, and the
product is "answer the exact request the shell sent". A double above HTTP would test something the app
does not do. The level is right. What is wrong is that the far end of the wire is invented.

## Options

1. **Leave it, and write better doubles.** What has been done three times. Each fix was correct and
   local — the fake now sends `?limit=200`, the fake now records writes, the fake now returns 401 —
   and none of them made the fourth one less likely, because the defect is that a person decides what
   the platform does.
2. **Generate the doubles from the server's route table** — method, path pattern, `preHandler`, zod
   response schema — so a fake that answers `200` to a service-only route cannot be written. Removes
   the status and shape classes and keeps the tests fast. It is also a second implementation of
   Fastify's dispatch, maintained by us, and the thing it is impersonating is already importable.
3. **Delete every double; run the whole desktop suite against a real app.** Removes the platform
   classes outright. It also puts a database behind all fourteen files of a suite in which six never
   touch HTTP at all, and it throws away the cases doubles are genuinely for — a 429 storm, a socket that hangs, a body over the
   64 MB ceiling, a refusal. Those are conditions a real server will not produce on demand, and
   `packages/desktop/test/offline.test.ts` is mostly made of them.
4. **Split by what is being claimed.** A double for the network; the real platform for the contract;
   one implementation of the URL, shared.

## Decision

**Option 4, in two parts. A test double may model the network. It may not model the platform.**

**Path construction moves into `@note/protocol` and has one implementation.** A function per route
returning the exact string — `containerChildren(id, { limit })`, `blobContent(blobId, containerId)` —
imported by `api.ts`, the walk, the courier, the plugin views and anything else that asks. The store's
key and the shell's request stop being two things that must be kept in agreement and become one thing.
This is not a style preference: ADR 0041 made the URL a cache key, and a cache key with two
implementations is a bug generator whatever the tests say.

**Contract-bearing tests run against a real app, and live in `packages/server/test/`.** `buildApp` is
already there, `desktop-image.test.ts` is already a server test guarding a desktop concern, and the
CRDT suite shows the cost: about two seconds, no browser, no dev stack. The walk and the origin get
one such test each. Everything about _rates, timeouts, sizes and refusals_ keeps its double, because
that is what a double is for.

Which gives each suite one claim to make, and the claim it is actually in a position to make:

| Suite                    | Far end               | Answers                                        |
| ------------------------ | --------------------- | ---------------------------------------------- |
| `packages/desktop/test/` | a double              | what does this code do when the network does X |
| `packages/server/test/`  | a real `buildApp`     | does the platform answer what this code asks   |
| `e2e-offline/`           | the running dev stack | can the shell read what the copy holds         |

## Consequences

- **The third bug in the table would have been caught in milliseconds**, by a test with no browser in
  it. What caught it instead was somebody choosing "Everything", waiting for it, going offline and
  opening a page.
- **A whole class stops being detectable and starts being impossible.** Nobody can key the copy under
  a URL the shell will not send, because there is no second place to write one.
- **~120 call sites move**, across `client`, `desktop` and the plugin views. Mechanical, and it can
  land incrementally — the paths the copy is keyed on first, the rest as they are touched.
- **`@note/protocol` gains something that is not a wire type.** It stays the right home: it is the
  package both sides already depend on, it has no runtime deps beyond zod, and a path is as much part
  of the protocol as the body that comes back. The alternative — a fourth shared package — is worse
  for one module.
- **The desktop unit suite gets slower where it touches the platform and stays fast everywhere else**,
  which is the trade being bought deliberately rather than paid by accident.
- **It does not fix the plugin services**, whose doubles are typed and therefore only wrong about
  behaviour — the `updatedAt` bug. That is a smaller hole and this record does not close it; the same
  rule applies and the same remedy is available (`buildApp` in a plugin's own suite) if it recurs.
- **To reverse it:** the path module is deletable in favour of local construction at any time, at the
  cost of the guarantee. The contract tests are additive and cost only their runtime.

## Not decided here

Whether `npm run check` should run the offline suite. It needs a running stack, which is why it is out
today; the contract tests above are the part of that coverage that can be brought inside the gate, and
they are enough of an answer to leave the question open.
