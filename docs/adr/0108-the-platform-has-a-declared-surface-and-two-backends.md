# 0108 — The platform has a declared surface, and two backends implement it

- **Status:** superseded by [0107](0107-the-platform-has-a-declared-surface-and-two-backends.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-01
- **Implemented:** 2026-09-01 — stages 1–3 in `b2944e1` and `45e1d00`. Stage 4 remains deferred; the
  catalogue-matches-registrations test it was the alternative to is in
  `packages/server/test/routes.integration.test.ts`.
- **Supersedes:** [ADR 0107](0107-a-double-may-model-the-network-not-the-platform.md) — a double may
  model the network, not the platform
- **Touches:** [ADR 0039](0039-the-desktop-app-is-a-local-origin.md) — the desktop app is a local
  origin, and the shell speaks HTTP to it exactly as it speaks HTTP to a server
- **Touches:** [ADR 0041](0041-the-local-copy.md) — the local copy is a sealed cache of what the
  server answered, keyed by the URL it was asked with
- **Touches:** [ADR 0046](0046-structure-with-no-server.md) — what the app can do with no server

## Context

ADR 0107 was written yesterday and is superseded today, because it answered a smaller question than
the one that was being asked and because one of its premises was wrong.

It set out from three shipped bugs:

| Date       | The test double said              | The platform said                                       | What the user saw                                    |
| ---------- | --------------------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| 2026-08-31 | `/children` answers with no query | the shell sends `?limit=200`, plugin views `?limit=500` | a directory offline: "cannot load its contents"      |
| 2026-08-16 | `updatedAt` never changes         | it changes on every write                               | nothing — the test passed with the guard **removed** |
| 2026-09-01 | `GET /:id/crdt` answers `200`     | `401 Invalid service token`                             | every never-opened document, blank                   |

and concluded that the test doubles were the defect. They are _a_ defect. They are not this one.

### What is actually missing

ADR 0039 already put an abstraction layer between the shell and the platform, and already gave it two
backends. The layer is **HTTP**; the backends are the real server and `LocalOrigin`. That was a good
decision and this record does not disturb it.

What the layer has never had is a **declared surface**. Both backends implement "whatever, by
convention", and the convention is maintained in prose. Here is the whole of what the offline backend
does, from `answerWithoutServer` in `packages/desktop/src/origin.ts`:

1. two special cases — `/api/search` (ADR 0044's index) and `POST /api/auth/refresh`;
2. **does the store happen to hold this exact URL string?**
3. otherwise `503` with the offline header.

Nothing enumerates what it _intends_ to answer. So these three are one response, byte for byte:

- this route has no offline implementation, and should have one;
- this route has one, and this URL was never cached;
- this route can never be answered offline and never will be.

**Missing functionality is not hard to spot. It is indistinguishable from working correctly.** Every
bug in the table above is a variation on that, and so is the "cannot load its contents" a user reported
in August: the copy held the rows and the shell asked a question the copy had never heard, because the
URL is the cache key and the URL is built twice — 81 request methods in `packages/client/src/lib/api.ts`
and 39 construction sites in the desktop's main process, agreeing today by coincidence and by comment.

### The premise that was wrong

ADR 0107's first argument for leaving the seam where it is was "the shell must run as a plain browser
tab, and that is the primary deployment." **It is not.** The desktop app is the primary deployment;
the website is a supported alternative. That inverts the weight of the whole record:

- a route with no offline answer is not a degraded fallback in a secondary mode, it is **a hole in the
  main product**;
- and the argument that HTTP must stay because the browser needs it becomes an argument about a
  supported case rather than the central one.

The conclusion survives, on the two reasons that had nothing to do with which deployment is primary —
and one of them is _strengthened_ by the correction, below. But it has to be argued again rather than
inherited.

## Options

1. **Better doubles.** What was done three times. Each fix local and correct; none made the fourth
   less likely, because a person still decides what the platform does.
2. **A typed facade replacing HTTP**, with a server backend and a local backend behind it — the shape
   the request came in. Method-per-endpoint, so TypeScript forces the local backend to implement
   everything and missing functionality is a compile error.
3. **A declared surface over the transport that already exists.** One catalogue of routes; both
   backends derive from it; the offline backend's answer for each is exhaustive and therefore
   compiler-checked. Same guarantee as option 2, without moving the wire.
4. **Generate the doubles from the server's route table.** ADR 0107 considered this; it removes the
   status and shape classes and does nothing about the surface not being declared.

### Why not option 2, now that desktop is primary

Two of ADR 0107's three objections stand, and neither depends on the deployment order.

**Not everything is a method call.** `<img src>`, PDF range requests, blob content streaming, the
`/api/ws` upgrade. Those must be URLs whatever else changes, so they stay on HTTP — and a facade over
the rest leaves **two** seams where there is one today, with the awkward half being the one that is
not typed.

**The copy lives in the main process and the shell in the renderer**, and desktop being primary makes
this worse rather than better. Today HTTP crosses that boundary. A typed facade would cross it through
`preload.cjs`, which is versioned by `nativeContract` — and the rule there, learned the hard way on
2026-08-31 and written into CLAUDE.md, is that **every bridge field is optional for ever**, because the
shell is fetched from the server and cached (ADR 0039) and is therefore always newer than the
installed app that loads it. A facade of 107 methods across that boundary is 107 methods that may or
may not exist depending on which installer the person happens to be running. That is not a typed
interface; it is a compatibility matrix wearing one. And the more installs there are — which is what
"desktop is primary" means — the longer that tail gets.

HTTP is already the version-tolerant contract: an old app proxies a route it has never heard of, and
the server answers.

## Decision

**Option 3. The routes are declared once, in `@note/protocol`, and the offline backend's answer for
every one of them is exhaustive.**

A catalogue entry per route — the path, the method, the query and response schemas, and which actor
the platform will accept:

```ts
export const routes = {
  containerChildren: {
    method: "GET",
    path: (id: string) => `/api/containers/${encodeURIComponent(id)}/children`,
    query: childrenQuerySchema,
    response: containerPageSchema,
    actor: "userOrService"
  },
  containerCrdt: { method: "GET", /* … */ actor: "userOrService" }
} satisfies Record<string, Route>;
```

and — the half that carries the value — the offline backend keyed by it, **totally**:

```ts
const offline: Record<keyof typeof routes, OfflineAnswer> = {
    containerChildren: fromCopy,
    containerCrdt: fromPeer,
    search: fromIndex,
    containerCreate: queueInOutbox,
    exportStart: needsServer, // a decision, written down where it can be read
    …
};
```

**Adding a route to the platform stops the desktop package compiling until somebody says which of
those it is.** That is the whole point, and it is the property none of the alternatives have: the
question "is this implemented offline?" acquires an answer that exists whether or not anyone thought
to ask it. `needsServer` is a perfectly good answer — an honest 503 that says _this needs the server_
is a different thing from a 503 that means _nobody has looked at this yet_, and today the shell cannot
tell them apart either.

One implementation of every URL falls out of this rather than being the goal. That was ADR 0107's
decision and it is now a consequence of a larger one.

**Staged, because 107 registrations is not one commit:**

| Stage | What                                                              | Buys                                                        |
| ----- | ----------------------------------------------------------------- | ----------------------------------------------------------- |
| 1     | The catalogue with path builders; `api.ts` and the desktop import | The cache key has one implementation. Ends the class above. |
| 2     | `actor` per route                                                 | The 2026-09-01 bug becomes visible where the walk asks      |
| 3     | The exhaustive `offline` map                                      | Missing functionality becomes a build failure               |
| 4     | The server _registers_ from the catalogue                         | Deferred, possibly for ever — see below                     |

Stages 1–3 do not touch the server's Fastify registration at all, which is what keeps the cost
bounded. **Stage 4 is deliberately not decided here.** Making 107 `routes.get(...)` calls derive from
a table means fighting `withTypeProvider<ZodTypeProvider>` for a guarantee that a single test can
provide instead: assert that the catalogue and the registered routes are the same set, with the same
methods and the same guards. A description that is checked against the thing it describes is worth
nearly as much as generating one from the other, and costs a fraction.

## Consequences

- **"Not implemented offline" becomes a state the product can have on purpose.** Today it is a 503
  indistinguishable from three other things, one of which is a bug. After stage 3 it is a value in a
  map, and the shell can be told which it is.
- **107 decisions have to be made** — one per route, most of them one word. That is the cost, and it
  is also the deliverable: the first complete answer to "what does this app do with no server", which
  ADR 0046 asked and nothing has ever written down.
- **~120 call sites move** in stage 1, across `client`, `desktop` and the plugin views. Mechanical, and
  landable in pieces: the routes the copy is keyed on first.
- **`@note/protocol` gains something that is not a wire type.** It stays the right home — both sides
  already depend on it, it has no runtime deps beyond zod, and a path is as much part of a protocol as
  the body that comes back. A fourth shared package for one module would be worse.
- **The test doubles stay**, and ADR 0107's rule survives its record: a double may model the network —
  rates, timeouts, sizes, refusals — and may not model the platform. With a catalogue there is much
  less for a double to be wrong about, because the URL and the actor are no longer things it invents.
- **Contract-bearing tests against a real `buildApp`** were ADR 0107's other half and are still worth
  having, in `packages/server/test/` where `buildApp` already lives. They are how stage 4's
  catalogue-matches-registrations check would be written.
- **To reverse it:** the catalogue is deletable in favour of local construction at any time, at the
  cost of the guarantee. Nothing about the transport changes, so no deployment, cached shell or
  installed app is affected by any stage of this.
